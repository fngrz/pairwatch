import { PublicKey, type Connection } from '@solana/web3.js';
import { BN } from '@coral-xyz/anchor';
import {
  WhirlpoolContext,
  buildWhirlpoolClient,
  swapQuoteWithParams,
  PDAUtil,
  PoolUtil,
  SwapUtils,
  TokenExtensionUtil,
  ORCA_WHIRLPOOL_PROGRAM_ID,
  ORCA_WHIRLPOOLS_CONFIG,
  IGNORE_CACHE,
  NO_ORACLE_DATA,
  type Whirlpool,
  type WhirlpoolClient,
  type WhirlpoolData,
  type TickArray,
  type TokenExtensionContextForPool,
} from '@orca-so/whirlpools-sdk';
import { Percentage, ReadOnlyWallet } from '@orca-so/common-sdk';
import type { QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import type { VenueAdapter, AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, type MulticallOutcome } from './quote-health.js';

/**
 * Orca Whirlpool adapter — the first Solana venue. Same quote semantics as the
 * EVM CLMMs (uniswap-v3.ts is the template): buy = exact-in the quote leg,
 * sell = exact-in the base leg, both anchored to `ctx.pricer.pairMid`.
 *
 *  - discovery derives the whirlpool PDA for every standard tick spacing per
 *    registered pair (mints ordered the program's way), keeps the initialized
 *    pools with live liquidity, and picks per pair by probed EXECUTION QUALITY
 *    (a $10k round trip, tightest spread wins) — Whirlpool `liquidity` is not
 *    comparable across tick spacings, same lesson as the v3 tiers.
 *  - quotes run the SDK's swap math (`swapQuoteWithParams`) over freshly
 *    fetched pool + tick-array state — the exact simulation the program runs,
 *    fee-inclusive, no transaction. Per market that is ~3 small RPC reads
 *    (pool refresh + one tick-array window per direction); the client, pool
 *    handles and token-extension context are cached from discover().
 *  - `feeRate` is in hundredths of a bp (1e-6 units): 400 → 4 bps. feeBps =
 *    feeRate / 100.
 *  - a leg the pool cannot serve (liquidity exhausts inside the fetched
 *    tick-array window, zero output) emits no side — rows go one-sided/absent,
 *    never fabricated.
 */

/** standard Whirlpool tick spacings probed per pair (the config's fee tiers:
 *  1→1bp, 2→2bp, 4→4bp(hi-fee variants), 8→5bp, 16→16bp, 64→30bp, 128→100bp). */
const TICK_SPACINGS = [1, 2, 4, 8, 16, 64, 128] as const;

/** per-side sanity band vs the pair reference — same rationale as uniswap-v3. */
const PER_SIDE_BAND_BPS = 2000;

/** quote math needs no slippage guard — we only read estimatedAmountOut. */
const ZERO_SLIPPAGE = Percentage.fromFraction(0, 100);

/** hard ceiling per market per quote round — "may throw but must not hang":
 *  web3.js fetches carry no default deadline, so we impose one. */
const MARKET_QUOTE_TIMEOUT_MS = 10_000;

interface OrcaLeg { mint: PublicKey; dec: number; tok: string }

interface OrcaMarket {
  market: string;
  address: PublicKey;
  pool: Whirlpool;                        // cached handle (refreshData per round)
  feeBps: number;
  base: OrcaLeg;
  quote: OrcaLeg;
  /** whether tokenA of the pool is the BASE leg (decides swap direction). */
  aIsBase: boolean;
  /** classic SPL mints never change extensions — built once at discovery. */
  tokenExtensionCtx: TokenExtensionContextForPool;
  /** adaptive-fee pools need live oracle state per quote; null tick-spacing pools don't. */
  adaptiveFee: boolean;
}

/** SDK plumbing bound to ONE Connection — rebuilt if the core fails over to a
 *  different endpoint (ctx.solana is then a new Connection instance). */
interface OrcaSdk {
  conn: Connection;
  client: WhirlpoolClient;
  ctx: WhirlpoolContext;
}

function solanaConnection(ctx: AdapterContext): Connection {
  if (!ctx.solana) throw new Error('orca: Solana adapter run without a Connection (core wiring bug)');
  return ctx.solana;
}

/** token leg for a pair-symbol side on Solana (undefined = no mint there). */
function legFor(displaySym: string): OrcaLeg | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments.solana;
  return dep ? { mint: new PublicKey(dep.address), dec: dep.decimals, tok: key } : undefined;
}

function toBN(human: number, dec: number): BN {
  return new BN(BigInt(Math.round(human * 10 ** dec)).toString());
}

function fromBN(amount: BN, dec: number): number {
  return Number(amount.toString()) / 10 ** dec;
}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  try { return await Promise.race([p, deadline]); } finally { clearTimeout(timer!); }
}

/** a failure whose `.reason` survives quote-health's revert-reason digging
 *  (that helper is EVM-shaped; Solana errors carry the message here instead). */
function failure(err: unknown): MulticallOutcome {
  const msg = err instanceof Error ? err.message : String(err ?? 'call failed');
  return { status: 'failure', error: Object.assign(new Error(msg), { reason: msg }) };
}

/** exact-in swap math over already-fetched state (fee-inclusive, pure CPU). */
function exactIn(
  m: Pick<OrcaMarket, 'tokenExtensionCtx'>,
  data: WhirlpoolData,
  aToB: boolean,
  tickArrays: TickArray[],
  amountIn: BN,
  oracleData: Parameters<typeof swapQuoteWithParams>[0]['oracleData'],
): BN {
  const q = swapQuoteWithParams({
    whirlpoolData: data,
    tokenAmount: amountIn,
    otherAmountThreshold: SwapUtils.getDefaultOtherAmountThreshold(true),
    sqrtPriceLimit: SwapUtils.getDefaultSqrtPriceLimit(aToB),
    aToB,
    amountSpecifiedIsInput: true,
    tickArrays,
    oracleData,
    tokenExtensionCtx: m.tokenExtensionCtx,
  }, ZERO_SLIPPAGE);
  return q.estimatedAmountOut;
}

export function createOrcaAdapter(): VenueAdapter {
  const meta: VenueMeta = {
    id: 'orca-solana',
    name: 'Orca',
    color: { light: '#0F766E', dark: '#2DD4BF' },
    kind: 'amm',
    role: 'venue',
    chain: 'solana',
    sinceUtc: '2022-03-01',
  };
  const reportOutage = createQuoteOutageReporter('Orca (solana)');
  let markets: OrcaMarket[] = [];
  let sdk: OrcaSdk | null = null;

  /** (re)bind the SDK to the ctx's current Connection. */
  function sdkFor(conn: Connection): OrcaSdk {
    if (sdk && sdk.conn === conn) return sdk;
    // default programId = the canonical whirLbMi… mainnet program
    const whirlCtx = WhirlpoolContext.from(conn, new ReadOnlyWallet());
    sdk = { conn, ctx: whirlCtx, client: buildWhirlpoolClient(whirlCtx) };
    // pool handles hold the old context's fetcher — rebind on next discover;
    // until then they still work (a Connection object, just the retired one),
    // so quoting degrades instead of breaking mid-failover.
    return sdk;
  }

  return {
    chain: 'solana',
    venues: () => [meta],

    async discover(ctx: AdapterContext) {
      const s = sdkFor(solanaConnection(ctx));
      const fetcher = s.ctx.fetcher;

      type Cand = { market: string; base: OrcaLeg; quote: OrcaLeg; address: PublicKey };
      const cands: Cand[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym), quote = legFor(qSym);
        if (!base || !quote) continue; // pair has no Solana deployment
        const [mintA, mintB] = PoolUtil.orderMints(base.mint, quote.mint);
        for (const ts of TICK_SPACINGS) {
          const pda = PDAUtil.getWhirlpool(
            ORCA_WHIRLPOOL_PROGRAM_ID, ORCA_WHIRLPOOLS_CONFIG,
            new PublicKey(mintA.toString()), new PublicKey(mintB.toString()), ts,
          );
          cands.push({ market: pair.symbol, base, quote, address: pda.publicKey });
        }
      }
      if (!cands.length) { markets = []; return; }

      const poolMap = await fetcher.getPools(cands.map((c) => c.address), IGNORE_CACHE);
      const live: Array<{ cand: Cand; data: WhirlpoolData }> = [];
      for (const cand of cands) {
        const data = poolMap.get(cand.address.toBase58());
        if (data && data.liquidity.gtn(0)) live.push({ cand, data });
      }
      if (!live.length) {
        markets = [];
        ctx.note('venue.discovery', 'Orca (solana): no whirlpools for any registered pair');
        return;
      }

      // Probe each live pool with a $10k round trip and keep the tightest
      // spread per market; pools whose probes fail rank behind every probed
      // one, ordered by raw liquidity (same fallback logic as uniswap-v3).
      const PROBE_USD = 10_000;
      const best = new Map<string, { entry: typeof live[number]; score: number; tokenExtensionCtx: TokenExtensionContextForPool }>();
      for (const entry of live) {
        const { cand, data } = entry;
        const aIsBase = data.tokenMintA.equals(cand.base.mint);
        const tokenExtensionCtx = await TokenExtensionUtil.buildTokenExtensionContext(fetcher, data, IGNORE_CACHE);
        let score: number;
        try {
          const quoteIn = ctx.pricer.tokenForUsd(cand.quote.tok, PROBE_USD);
          const baseIn = ctx.pricer.tokenForUsd(cand.base.tok, PROBE_USD);
          if (quoteIn <= 0 || baseIn <= 0) throw new Error('pricer cold');
          const oracle = PoolUtil.isInitializedWithAdaptiveFee(data)
            ? await SwapUtils.getOracle(ORCA_WHIRLPOOL_PROGRAM_ID, cand.address, fetcher, IGNORE_CACHE)
            : NO_ORACLE_DATA;
          const [buyArrays, sellArrays] = await Promise.all([
            SwapUtils.getTickArrays(data.tickCurrentIndex, data.tickSpacing, !aIsBase, ORCA_WHIRLPOOL_PROGRAM_ID, cand.address, fetcher, IGNORE_CACHE),
            SwapUtils.getTickArrays(data.tickCurrentIndex, data.tickSpacing, aIsBase, ORCA_WHIRLPOOL_PROGRAM_ID, cand.address, fetcher, IGNORE_CACHE),
          ]);
          const baseOut = fromBN(exactIn({ tokenExtensionCtx }, data, !aIsBase, buyArrays, toBN(quoteIn, cand.quote.dec), oracle), cand.base.dec);
          const quoteOut = fromBN(exactIn({ tokenExtensionCtx }, data, aIsBase, sellArrays, toBN(baseIn, cand.base.dec), oracle), cand.quote.dec);
          const askPx = quoteIn / baseOut, bidPx = quoteOut / baseIn;
          if (!(askPx > 0) || !(bidPx > 0)) throw new Error('zero-output probe');
          score = askPx / bidPx; // round-trip spread, lower = better
        } catch {
          score = 1e9 - fromBN(data.liquidity, 6); // unprobed: rank by depth, behind all probed
        }
        const cur = best.get(cand.market);
        if (!cur || score < cur.score) best.set(cand.market, { entry, score, tokenExtensionCtx });
      }

      const next: OrcaMarket[] = [];
      for (const { entry, tokenExtensionCtx } of best.values()) {
        const { cand, data } = entry;
        const pool = await s.client.getPool(cand.address, IGNORE_CACHE);
        next.push({
          market: cand.market,
          address: cand.address,
          pool,
          feeBps: data.feeRate / 100, // feeRate is hundredths of a bp (1e-6 units)
          base: cand.base,
          quote: cand.quote,
          aIsBase: data.tokenMintA.equals(cand.base.mint),
          tokenExtensionCtx,
          adaptiveFee: PoolUtil.isInitializedWithAdaptiveFee(data),
        });
      }
      // merge-safe: only replace once discovery succeeded end-to-end — any
      // transient RPC failure above throws before this line.
      markets = next;
      ctx.note('venue.discovery', `Orca (solana): ${markets.length} whirlpool(s) (best-execution tick spacing per pair)`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      solanaConnection(ctx); // fail loud on core wiring bugs even before markets exist
      if (!markets.length || !sdk) return [];
      const fetcher = sdk.ctx.fetcher;

      const rows: QuoteRow[] = [];
      const outcomes: MulticallOutcome[] = [];
      const ts = Date.now();

      await Promise.all(markets.map(async (m) => {
        const mid = ctx.pricer.pairMid(m.market);
        if (mid <= 0) return; // reference not warm — no comparable row
        type Leg = { size: number; side: 'buy' | 'sell'; inHuman: number };
        const legs: Leg[] = [];
        for (const size of sizesUsd) {
          const quoteIn = ctx.pricer.tokenForUsd(m.quote.tok, size);
          const baseIn = ctx.pricer.tokenForUsd(m.base.tok, size);
          if (quoteIn <= 0 || baseIn <= 0) continue;
          legs.push({ size, side: 'buy', inHuman: quoteIn });
          legs.push({ size, side: 'sell', inHuman: baseIn });
        }
        if (!legs.length) return;

        // one refresh per market: pool state + a tick-array window per
        // direction (+ oracle when the fee is adaptive) — a handful of reads.
        let data: WhirlpoolData, buyArrays: TickArray[], sellArrays: TickArray[];
        let oracle: Parameters<typeof swapQuoteWithParams>[0]['oracleData'] = NO_ORACLE_DATA;
        try {
          [data, buyArrays, sellArrays, oracle] = await withTimeout((async () => {
            const d = await m.pool.refreshData();
            const [buy, sell, orc] = await Promise.all([
              SwapUtils.getTickArrays(d.tickCurrentIndex, d.tickSpacing, !m.aIsBase, ORCA_WHIRLPOOL_PROGRAM_ID, m.address, fetcher, IGNORE_CACHE),
              SwapUtils.getTickArrays(d.tickCurrentIndex, d.tickSpacing, m.aIsBase, ORCA_WHIRLPOOL_PROGRAM_ID, m.address, fetcher, IGNORE_CACHE),
              m.adaptiveFee ? SwapUtils.getOracle(ORCA_WHIRLPOOL_PROGRAM_ID, m.address, fetcher, IGNORE_CACHE) : Promise.resolve(NO_ORACLE_DATA),
            ]);
            return [d, buy, sell, orc] as const;
          })(), MARKET_QUOTE_TIMEOUT_MS, `orca ${m.market} refresh`);
        } catch (err) {
          for (let i = 0; i < legs.length; i++) outcomes.push(failure(err));
          return;
        }

        const rowByKey = new Map<number, QuoteRow>();
        for (const l of legs) {
          let px: number;
          try {
            const aToB = l.side === 'buy' ? !m.aIsBase : m.aIsBase;
            const arrays = l.side === 'buy' ? buyArrays : sellArrays;
            const inDec = l.side === 'buy' ? m.quote.dec : m.base.dec;
            const outDec = l.side === 'buy' ? m.base.dec : m.quote.dec;
            const out = fromBN(exactIn(m, data, aToB, arrays, toBN(l.inHuman, inDec), oracle), outDec);
            if (out <= 0) throw new Error('zero output');
            // realized pair-terms price (swap math output is fee-inclusive)
            px = l.side === 'buy' ? l.inHuman / out : out / l.inHuman;
          } catch (err) {
            outcomes.push(failure(err)); // pool can't serve this leg — stays one-sided/absent
            continue;
          }
          outcomes.push({ status: 'success' });
          const bps = (px / mid - 1) * 1e4;
          if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) continue; // not a comparable execution
          let row = rowByKey.get(l.size);
          if (!row) {
            row = { venueId: meta.id, market: m.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: m.feeBps, ts };
            rowByKey.set(l.size, row);
          }
          if (l.side === 'buy') { row.askBps = bps; row.askPx = px; }
          else { row.bidBps = bps; row.bidPx = px; }
        }
        rows.push(...rowByKey.values());
      }));

      if (reportOutage(ctx, outcomes)) return [];
      for (const row of rows) {
        const hasBid = row.bidPx > 0, hasAsk = row.askPx > 0;
        if (hasBid && hasAsk) row.spreadBps = row.askBps - row.bidBps;
        else row.oneSided = true; // one leg failed the band/math — show the real side only
      }
      return rows.filter((r) => r.bidPx > 0 || r.askPx > 0);
    },
  };
}
