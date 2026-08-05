import { PublicKey, type Connection, type EpochInfo } from '@solana/web3.js';
import {
  ClmmConfigLayout,
  PoolInfoLayout,
  PoolUtils,
  TickUtil,
  fetchMultipleMintInfos,
  toApiV3Token,
  toFeeConfig,
  toBN,
  type ApiV3PoolInfoConcentratedItem,
  type ComputeClmmPoolInfo,
  type ReturnTypeFetchMultiplePoolTickArrays,
} from '@raydium-io/raydium-sdk-v2';
import type { QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import type { VenueAdapter, AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, type MulticallOutcome } from './quote-health.js';

/**
 * Raydium CLMM adapter — the first Solana venue, structurally the uniswap-v3
 * adapter translated to SVM:
 *
 *  - discovery enumerates SOL/USDC CLMM pools ON-CHAIN via getProgramAccounts
 *    (mintA/mintB memcmp filters, both orderings) merged with a known-pool seed
 *    list (public RPCs sometimes disable getProgramAccounts — the seed keeps
 *    discovery alive there), then picks the pool per pair by probed execution
 *    quality: a $10k round trip through the SDK's CLMM swap math, tightest
 *    round-trip spread wins (raw `liquidity` isn't comparable across tick
 *    spacings — same lesson as the EVM v3 adapters).
 *  - quotes are computed CLIENT-SIDE from refetched on-chain state (pool
 *    account + tick-array-bitmap extension + tick arrays — a handful of
 *    getMultipleAccountsInfo calls per cycle, no full SDK re-init and no
 *    Raydium hosted API) via PoolUtils.computeAmountOut. Output is
 *    fee-inclusive, like QuoterV2.
 *  - feeBps: the ammConfig's tradeFeeRate is parts-per-million of notional
 *    (FEE_RATE_DENOMINATOR = 1e6), so bps = tradeFeeRate / 100.
 */

const CLMM_PROGRAM = new PublicKey('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK');

/** Known pools per market — a discovery floor, not a cap: getProgramAccounts
 *  enumeration is merged on top (public RPCs often disable it — publicnode
 *  403s, mainnet-beta allows it), and every candidate is verified on-chain
 *  (owner, mints, liveness) before use. Verified 2026-08-05; the top SOL/USDC
 *  CLMM pools by liquidity, one per major fee tier. */
const SEED_POOLS: Record<string, readonly string[]> = {
  'SOL/USDC': [
    '3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv', // 4bps, deepest
    'CYbD9RaToYMtWKA7QZyoLahnHdWq553Vm62Lh6qWtuxq', // 2bps
    '2QdhepnKRTLjjSqPL1PtKNwqrUkoLee5Gqs8bvZhRdMv', // 5bps
    '8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj', // 1bp
    '5s7njN2X6k3trkibTKX6LJFu4PnybYhCuADP9LD2fhuP', // 20bps
  ],
};

/** PoolInfoLayout byte offsets (8 anchor discriminator + bump + configId +
 *  creator precede the mints) — for getProgramAccounts memcmp filters. */
const MINT_A_OFFSET = 8 + 1 + 32 + 32;
const MINT_B_OFFSET = MINT_A_OFFSET + 32;

/** per-side sanity band vs the pair reference — same policy as uniswap-v3. */
const PER_SIDE_BAND_BPS = 2000;
const PROBE_USD = 10_000;

const META: VenueMeta = {
  id: 'raydium-clmm-solana',
  name: 'Raydium CLMM',
  color: { light: '#5B21B6', dark: '#A78BFA' },
  kind: 'amm',
  role: 'venue',
  chain: 'solana',
  sinceUtc: '2023-01-01',
};

type ClmmRpcData = ReturnType<typeof PoolInfoLayout.decode>;
type ClmmPoolListItem = Pick<ApiV3PoolInfoConcentratedItem, 'id' | 'programId' | 'mintA' | 'mintB' | 'config' | 'price'>;
type TickCache = ReturnTypeFetchMultiplePoolTickArrays[string];

interface Leg { mint: string; dec: number; tok: string }

interface RayMarket {
  market: string;
  poolId: string;
  feeBps: number;
  base: Leg;
  quote: Leg;
  /** immutables cached at discovery so quote() can rebuild ComputeClmmPoolInfo
   *  from a fresh pool account without re-reading config/mint accounts. */
  poolListEntry: ClmmPoolListItem;
}

/** Public Solana RPCs cap getMultipleAccounts key counts well below the
 *  protocol's 100 (publicnode 403s above ~10). The SDK's account fetchers ask
 *  for up to 14 tick arrays in one call, so every fetch — ours and the SDK's —
 *  goes through a connection whose getMultipleAccountsInfo re-chunks to a
 *  universally safe size. */
const MAX_KEYS_PER_CALL = 10;

function chunkedConnection(real: Connection): Connection {
  const shim: Connection = Object.create(real);
  shim.getMultipleAccountsInfo = (async (keys: PublicKey[], cfg?: unknown) => {
    const out: Awaited<ReturnType<Connection['getMultipleAccountsInfo']>> = [];
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_CALL) {
      out.push(...await real.getMultipleAccountsInfo(keys.slice(i, i + MAX_KEYS_PER_CALL), cfg as never));
    }
    return out;
  }) as Connection['getMultipleAccountsInfo'];
  return shim;
}

function solConnection(ctx: AdapterContext): Connection {
  if (!ctx.solana) throw new Error('Solana adapter run without a Connection (core wiring bug)');
  return chunkedConnection(ctx.solana);
}

/** token leg for a pair-symbol side on Solana (undefined = not deployed). */
function legFor(displaySym: string): Leg | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments.solana;
  return dep ? { mint: dep.address, dec: dep.decimals, tok: key } : undefined;
}

/** getMultipleAccountsInfo across the RPC's 100-account-per-call cap. */
async function getAccounts(connection: Connection, ids: readonly PublicKey[]) {
  const out: Awaited<ReturnType<Connection['getMultipleAccountsInfo']>> = [];
  for (let i = 0; i < ids.length; i += 100) {
    out.push(...await connection.getMultipleAccountsInfo(ids.slice(i, i + 100)));
  }
  return out;
}

/** One exact-in swap leg through the SDK's CLMM math (fee-inclusive, transfer
 *  fees applied for token-2022 mints). Returns the OUT amount in raw units. */
function computeLeg(
  pool: ComputeClmmPoolInfo,
  ticks: TickCache,
  inputMint: string,
  amountInRaw: string,
  epochInfo: EpochInfo,
  blockTimestamp: number,
): { outRaw: number; allTrade: boolean } {
  const res = PoolUtils.computeAmountOut({
    poolInfo: pool,
    tickarrayBitmapExtension: pool.exBitmapInfo,
    tickArrayCache: ticks,
    baseMint: new PublicKey(inputMint), // "base" = the INPUT mint in SDK terms
    epochInfo,
    amountIn: toBN(amountInRaw),
    slippage: 0,
    catchLiquidityInsufficient: true,
    blockTimestamp,
  });
  const out = res.amountOut.amount.sub(res.amountOut.fee ?? toBN(0));
  return { outRaw: Number(out.toString()), allTrade: res.allTrade };
}

export function createRaydiumAdapter(): VenueAdapter {
  const reportOutage = createQuoteOutageReporter(META.name);
  /** market symbol → picked pool; discovery MERGES into this, never shrinks. */
  const markets = new Map<string, RayMarket>();
  /** only used for token-2022 transfer-fee schedules (WSOL/USDC have none);
   *  refreshed each discover(), so staleness is bounded by rediscoverMs. */
  let epochInfo: EpochInfo | undefined;

  /** fresh ComputeClmmPoolInfo + tick arrays for a set of pools whose
   *  immutables (poolListEntry) are already known — the per-quote refetch:
   *  pool accounts + exBitmap + tick arrays, ~3 batched RPC calls total. */
  async function computeInfos(
    connection: Connection,
    entries: readonly { poolId: string; poolListEntry: ClmmPoolListItem }[],
    rpcDataMap: Record<string, ClmmRpcData>,
  ): Promise<{ pools: Record<string, ComputeClmmPoolInfo>; ticks: ReturnTypeFetchMultiplePoolTickArrays }> {
    const poolList = entries.map((e) => {
      const rpc = rpcDataMap[e.poolId];
      return {
        ...e.poolListEntry,
        price: TickUtil.sqrtPriceX64ToPrice(rpc.sqrtPriceX64, rpc.mintDecimalsA, rpc.mintDecimalsB).toNumber(),
      };
    });
    const pools = await PoolUtils.fetchComputeMultipleClmmInfo({ connection, rpcDataMap, poolList });
    // a pool without its tick-array-bitmap-extension account can't be walked —
    // drop it rather than let one broken candidate throw for the whole batch.
    const walkable = Object.values(pools).filter((p) => p.exBitmapInfo !== undefined);
    const ticks = walkable.length
      ? await PoolUtils.fetchMultiplePoolTickArrays({ connection, poolKeys: walkable })
      : {};
    return { pools, ticks };
  }

  return {
    chain: 'solana',
    venues: () => [META],

    async discover(ctx: AdapterContext) {
      const connection = solConnection(ctx);
      type PairLegs = { market: string; base: Leg; quote: Leg };
      const pairLegs: PairLegs[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym), quote = legFor(qSym);
        if (base && quote) pairLegs.push({ market: pair.symbol, base, quote });
      }
      if (!pairLegs.length) return;

      // 1. candidate pool ids: on-chain enumeration (both mint orderings —
      //    CLMM sorts mintA < mintB by pubkey bytes) ∪ seeds ∪ current pick.
      let gpaDegraded = false;
      const candIdsByMarket = new Map<string, Set<string>>();
      for (const pl of pairLegs) {
        const ids = new Set<string>(SEED_POOLS[pl.market] ?? []);
        const prev = markets.get(pl.market);
        if (prev) ids.add(prev.poolId);
        for (const [a, b] of [[pl.base.mint, pl.quote.mint], [pl.quote.mint, pl.base.mint]] as const) {
          try {
            // time-boxed: an RPC with GPA disabled can HANG rather than error,
            // and discovery must degrade to the seed list in seconds, not stall
            // boot for minutes (observed 93s on publicnode).
            const accs = await Promise.race([
              connection.getProgramAccounts(CLMM_PROGRAM, {
                commitment: 'confirmed',
                dataSlice: { offset: 0, length: 0 }, // pubkeys only; state is refetched+decoded below
                filters: [
                  { dataSize: PoolInfoLayout.span },
                  { memcmp: { offset: MINT_A_OFFSET, bytes: a } },
                  { memcmp: { offset: MINT_B_OFFSET, bytes: b } },
                ],
              }),
              new Promise<never>((_, rej) => setTimeout(() => rej(new Error('gpa timeout')), 8_000)),
            ]);
            for (const acc of accs) ids.add(acc.pubkey.toBase58());
          } catch {
            gpaDegraded = true; // seeds + previous picks still cover the pair
          }
        }
        candIdsByMarket.set(pl.market, ids);
      }
      if (gpaDegraded) {
        ctx.note('venue.discovery.degraded', 'Raydium CLMM: getProgramAccounts unavailable on this RPC — pool enumeration limited to known/seeded pools');
      }

      // 2. verify every candidate on-chain: owner, mints, decodability.
      type Cand = { pl: PairLegs; poolId: string; rpc: ClmmRpcData; liquidity: bigint };
      const allIds = [...new Set([...candIdsByMarket.values()].flatMap((s) => [...s]))];
      if (!allIds.length) return;
      const accInfos = await getAccounts(connection, allIds.map((id) => new PublicKey(id)));
      const rpcDataMap: Record<string, ClmmRpcData> = {};
      const cands: Cand[] = [];
      allIds.forEach((poolId, i) => {
        const info = accInfos[i];
        if (!info || !info.owner.equals(CLMM_PROGRAM)) return;
        let rpc: ClmmRpcData;
        try { rpc = PoolInfoLayout.decode(info.data); } catch { return; }
        const [mA, mB] = [rpc.mintA.toBase58(), rpc.mintB.toBase58()];
        const pl = pairLegs.find((p) =>
          (p.base.mint === mA && p.quote.mint === mB) || (p.base.mint === mB && p.quote.mint === mA));
        if (!pl || !candIdsByMarket.get(pl.market)?.has(poolId)) return;
        rpcDataMap[poolId] = rpc;
        cands.push({ pl, poolId, rpc, liquidity: BigInt(rpc.liquidity.toString()) });
      });
      if (!cands.length) {
        ctx.note('venue.discovery', 'Raydium CLMM: no pools found for any registered pair');
        return;
      }

      // 3. immutables: ammConfig (fee, tick spacing) + mint program/fee info.
      const configIds = [...new Set(cands.map((c) => c.rpc.configId.toBase58()))];
      const cfgAccs = await getAccounts(connection, configIds.map((id) => new PublicKey(id)));
      const configs: Record<string, ReturnType<typeof ClmmConfigLayout.decode>> = {};
      configIds.forEach((id, i) => { if (cfgAccs[i]) configs[id] = ClmmConfigLayout.decode(cfgAccs[i]!.data); });
      const mintSet = [...new Set(pairLegs.flatMap((p) => [p.base.mint, p.quote.mint]))];
      const mintInfos = await fetchMultipleMintInfos({ connection, mints: mintSet.map((m) => new PublicKey(m)) });
      epochInfo = await connection.getEpochInfo();

      const entries: { poolId: string; poolListEntry: ClmmPoolListItem; cand: Cand }[] = [];
      for (const c of cands) {
        const cfgId = c.rpc.configId.toBase58();
        const cfg = configs[cfgId];
        const [mA, mB] = [c.rpc.mintA.toBase58(), c.rpc.mintB.toBase58()];
        if (!cfg || !mintInfos[mA] || !mintInfos[mB]) continue;
        const apiMint = (addr: string, dec: number) => toApiV3Token({
          address: addr,
          decimals: dec,
          programId: mintInfos[addr].programId.toBase58(),
          extensions: { feeConfig: mintInfos[addr].feeConfig ? toFeeConfig(mintInfos[addr].feeConfig) : undefined },
        });
        entries.push({
          poolId: c.poolId,
          cand: c,
          poolListEntry: {
            id: c.poolId,
            programId: CLMM_PROGRAM.toBase58(),
            mintA: apiMint(mA, c.rpc.mintDecimalsA),
            mintB: apiMint(mB, c.rpc.mintDecimalsB),
            price: 0, // recomputed from the fresh sqrtPrice on every use
            config: { ...cfg, id: cfgId, description: '', defaultRange: 0, defaultRangePoint: [] },
          },
        });
      }
      if (!entries.length) return;

      // 4. pick per market by probed execution quality at $10k, like the EVM
      //    v3 adapters; pools whose probes fail rank behind every probed one,
      //    ordered by raw in-range liquidity.
      const { pools, ticks } = await computeInfos(connection, entries, rpcDataMap);
      const blockTimestamp = Math.floor(Date.now() / 1000);
      const best = new Map<string, { entry: typeof entries[number]; score: number }>();
      for (const entry of entries) {
        const { cand } = entry;
        const pool = pools[entry.poolId];
        const tickCache = ticks[entry.poolId];
        let score = 1e9 - Number(cand.liquidity / (10n ** 6n)); // unprobed fallback: deepest L first
        if (pool && tickCache) {
          try {
            const quoteIn = ctx.pricer.tokenForUsd(cand.pl.quote.tok, PROBE_USD);
            const baseIn = ctx.pricer.tokenForUsd(cand.pl.base.tok, PROBE_USD);
            if (quoteIn > 0 && baseIn > 0) {
              const buy = computeLeg(pool, tickCache, cand.pl.quote.mint, String(Math.round(quoteIn * 10 ** cand.pl.quote.dec)), epochInfo, blockTimestamp);
              const sell = computeLeg(pool, tickCache, cand.pl.base.mint, String(Math.round(baseIn * 10 ** cand.pl.base.dec)), epochInfo, blockTimestamp);
              const askPx = quoteIn / (buy.outRaw / 10 ** cand.pl.base.dec);
              const bidPx = (sell.outRaw / 10 ** cand.pl.quote.dec) / baseIn;
              if (buy.allTrade && sell.allTrade && bidPx > 0 && Number.isFinite(askPx / bidPx)) score = askPx / bidPx;
            }
          } catch { /* unprobeable pool keeps the liquidity-ranked fallback score */ }
        }
        const cur = best.get(cand.pl.market);
        if (!cur || score < cur.score) best.set(cand.pl.market, { entry, score });
      }

      // 5. merge: replace only markets whose discovery succeeded end-to-end.
      for (const [market, { entry }] of best) {
        const cfg = configs[entry.cand.rpc.configId.toBase58()];
        markets.set(market, {
          market,
          poolId: entry.poolId,
          feeBps: cfg.tradeFeeRate / 100, // ppm (of FEE_RATE_DENOMINATOR 1e6) → bps
          base: entry.cand.pl.base,
          quote: entry.cand.pl.quote,
          poolListEntry: entry.poolListEntry,
        });
      }
      ctx.note('venue.discovery', `Raydium CLMM: ${markets.size} pool(s) (best-execution pool per pair)`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const connection = solConnection(ctx);
      const live = [...markets.values()].filter((m) => ctx.pricer.pairMid(m.market) > 0);
      if (!live.length) return [];
      if (!epochInfo) epochInfo = await connection.getEpochInfo();

      // refetch ONLY mutable state: pool accounts, exBitmap, tick arrays.
      const poolAccs = await getAccounts(connection, live.map((m) => new PublicKey(m.poolId)));
      const rpcDataMap: Record<string, ClmmRpcData> = {};
      live.forEach((m, i) => {
        const info = poolAccs[i];
        if (info) { try { rpcDataMap[m.poolId] = PoolInfoLayout.decode(info.data); } catch { /* skipped below */ } }
      });
      const present = live.filter((m) => rpcDataMap[m.poolId]);
      if (!present.length) return [];
      const { pools, ticks } = await computeInfos(connection, present, rpcDataMap);

      const ts = Date.now();
      const blockTimestamp = Math.floor(ts / 1000);
      const rowByKey = new Map<string, QuoteRow>();
      const outcomes: MulticallOutcome[] = [];
      for (const m of present) {
        const pool = pools[m.poolId];
        const tickCache = ticks[m.poolId];
        if (!pool || !tickCache) continue;
        const mid = ctx.pricer.pairMid(m.market);
        for (const size of sizesUsd) {
          // BUY base: exact-in the quote leg; SELL base: exact-in the base leg.
          const quoteIn = ctx.pricer.tokenForUsd(m.quote.tok, size);
          const baseIn = ctx.pricer.tokenForUsd(m.base.tok, size);
          if (quoteIn <= 0 || baseIn <= 0) continue;
          for (const side of ['buy', 'sell'] as const) {
            let px: number;
            try {
              const [inLeg, outLeg] = side === 'buy' ? [m.quote, m.base] : [m.base, m.quote];
              const inHuman = side === 'buy' ? quoteIn : baseIn;
              const leg = computeLeg(pool, tickCache, inLeg.mint, String(Math.round(inHuman * 10 ** inLeg.dec)), epochInfo, blockTimestamp);
              // a partial fill's realized px isn't the notional's px — treat
              // the side as not executable at this size (stays one-sided).
              if (!leg.allTrade || leg.outRaw <= 0) { outcomes.push({ status: 'failure', error: { reason: 'liquidity insufficient' } }); continue; }
              const outHuman = leg.outRaw / 10 ** outLeg.dec;
              px = side === 'buy' ? inHuman / outHuman : outHuman / inHuman; // quote per base, fee-inclusive
              outcomes.push({ status: 'success' });
            } catch (err) {
              outcomes.push({ status: 'failure', error: { reason: err instanceof Error ? err.message : String(err) } });
              continue; // this side stays one-sided/absent
            }
            const bps = (px / mid - 1) * 1e4;
            if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) continue; // not a comparable execution
            const key = `${m.market}|${size}`;
            let row = rowByKey.get(key);
            if (!row) {
              row = { venueId: META.id, market: m.market, sizeUsd: size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: m.feeBps, ts };
              rowByKey.set(key, row);
            }
            if (side === 'buy') { row.askBps = bps; row.askPx = px; }
            else { row.bidBps = bps; row.bidPx = px; }
          }
        }
      }
      if (reportOutage(ctx, outcomes)) return [];

      const rows = [...rowByKey.values()];
      for (const row of rows) {
        if (row.bidPx > 0 && row.askPx > 0) row.spreadBps = row.askBps - row.bidBps;
        else row.oneSided = true; // one leg failed the band/sim — show the real side only
      }
      return rows.filter((r) => r.bidPx > 0 || r.askPx > 0);
    },
  };
}
