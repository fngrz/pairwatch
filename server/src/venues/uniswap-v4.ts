import { encodeAbiParameters, encodeFunctionData, getAddress, parseAbi } from 'viem';
import type { ChainId, QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, legFailure } from './quote-health.js';

/**
 * Uniswap v4 adapter, parameterized by chain.
 *
 * v4 has no per-pool contracts: every pool lives inside ONE singleton
 * PoolManager and is identified by a PoolKey struct
 * `(currency0, currency1, fee, tickSpacing, hooks)` with currency0 < currency1
 * (address sort order) and native ETH as currency address(0). Consequences:
 *
 *  - HOOKLESS POOLS ONLY (hooks = address(0)). A hooked pool can price
 *    arbitrarily — dynamic fees, custom curves, access gates — so its quote is
 *    not comparable to the reference the way a vanilla CLMM's is.
 *  - discovery needs no factory reads or event-log scans: for each registered
 *    pair we probe the standard fee/tickSpacing combos through the V4Quoter
 *    with a $10k round trip; the quoter reverts (or returns 0) for a pool that
 *    doesn't exist or can't fill, which IS the existence check. The combo with
 *    the tightest round-trip spread wins the pair (same scoring as
 *    uniswap-v3.ts). Re-discovery re-picks as liquidity migrates (merge-safe:
 *    the markets list is only replaced after a probe pass completes).
 *  - ETH pairs get TWO candidate keys per combo: WETH-keyed and native-keyed
 *    (currency0 = address(0)) — on v4 the canonical ETH pools usually hold
 *    native ETH — and the spread score picks whichever actually has the depth.
 *  - quotes come from V4Quoter.quoteExactInputSingle via eth_call (nonpayable
 *    but made for offchain callers, like v3's QuoterV2). Output is
 *    fee-inclusive; `feeBps` carries the winning combo's fee tier.
 */

interface UniV4Deployment {
  /** the singleton PoolManager — the venue's identity/entry contract. Never
   *  called directly here: the quoter carries the PoolKey to it. */
  poolManager: `0x${string}`;
  quoter: `0x${string}`;
  /** the Universal Router — the transaction a user sends (it pulls the input
   *  through Permit2); simulated for the gas. Checked on chain: its
   *  poolManager() is the manager above (2026-12-04). */
  universalRouter: `0x${string}`;
  /** which ExactInputSingleParams the router was built with: later v4-periphery
   *  releases added a `minHopPriceX36` word before the hook data. */
  swapParams: 'v1' | 'minHopPrice';
}

/** Canonical Uniswap v4 deployments (developers.uniswap.org → deployments).
 *  Robinhood Chain uses NON-canonical addresses (fresh deploy, July 2026). */
const DEPLOYMENTS: Partial<Record<ChainId, UniV4Deployment>> = {
  arbitrum: { poolManager: '0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32', quoter: '0x3972C00f7ed4885e145823eb7C655375d275A1C5', universalRouter: getAddress('0xa51afafe0263b40edaef0df8781ea9aa03e381a3'), swapParams: 'v1' },
  robinhood: { poolManager: '0x8366a39CC670B4001A1121B8F6A443A643e40951', quoter: '0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94', universalRouter: getAddress('0x8876789976decbfcbbbe364623c63652db8c0904'), swapParams: 'v1' },
};

/** standard v4 fee/tickSpacing combos (fee in pips) — mirrors the v3 tiers. */
const COMBOS = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10000, tickSpacing: 200 },
] as const;

const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as const;

/** per-side sanity band vs the pair reference — a "quote" thousands of bps out
 *  (drained pool / dust liquidity) is not a comparable execution. */
const PER_SIDE_BAND_BPS = 2000;

const universalRouterAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const POOL_KEY = { type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] } as const;
/** a deadline that never passes, the same size in calldata as a real one. */
const FAR_DEADLINE = 0xffffffffn;

/** calldata of a single-pool exact-input swap through the Universal Router:
 *  command V4_SWAP (0x10) carrying the actions SWAP_EXACT_IN_SINGLE (0x06),
 *  SETTLE_ALL (0x0c) and TAKE_ALL (0x0f) — pay the input, take the output to
 *  the caller. */
export function universalRouterSwap(
  layout: 'v1' | 'minHopPrice', key: { currency0: `0x${string}`; currency1: `0x${string}`; fee: number; tickSpacing: number; hooks: `0x${string}` },
  zeroForOne: boolean, amountIn: bigint, minOut: bigint,
): `0x${string}` {
  const swap = layout === 'v1'
    ? encodeAbiParameters([{ type: 'tuple', components: [POOL_KEY, { type: 'bool' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'bytes' }] }], [[key, zeroForOne, amountIn, minOut, '0x']])
    : encodeAbiParameters([{ type: 'tuple', components: [POOL_KEY, { type: 'bool' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'bytes' }] }], [[key, zeroForOne, amountIn, minOut, 0n, '0x']]);
  const cin = zeroForOne ? key.currency0 : key.currency1, cout = zeroForOne ? key.currency1 : key.currency0;
  const pair = [{ type: 'address' }, { type: 'uint256' }] as const;
  const v4 = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], ['0x060c0f', [swap, encodeAbiParameters(pair, [cin, amountIn]), encodeAbiParameters(pair, [cout, minOut])]]);
  return encodeFunctionData({ abi: universalRouterAbi, functionName: 'execute', args: ['0x10', [v4], FAR_DEADLINE] });
}

const quoterAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)',
]);

/** venue color per chain — fuchsia/magenta family: same brand neighborhood as
 *  the uniswap-v3 pinks but a visibly different shade, so v3/v4 lines on one
 *  chart stay tellable-apart in both themes. */
const COLORS: Partial<Record<ChainId, { light: string; dark: string }>> = {
  arbitrum: { light: '#A21CAF', dark: '#E879F9' },
  robinhood: { light: '#86198F', dark: '#D946EF' },
};

/** v4 deploy day per chain (display anchor only in execution-only scope). */
const SINCE: Partial<Record<ChainId, string>> = {
  arbitrum: '2025-01-31',
  robinhood: '2026-07-01',
};

interface PoolKeyT {
  currency0: `0x${string}`;
  currency1: `0x${string}`;
  fee: number;
  tickSpacing: number;
  hooks: `0x${string}`;
}

interface UniV4Market {
  market: string;
  key: PoolKeyT;
  feeBps: number;        // fee in bps (500 pips → 5)
  /** whether the BASE leg is currency0 (decides zeroForOne per side). */
  baseIs0: boolean;
  base: { addr: `0x${string}`; dec: number; tok: string };
  quote: { addr: `0x${string}`; dec: number; tok: string };
}

/** token leg for a pair-symbol side on a chain (undefined = not deployed there). */
function legFor(displaySym: string, chain: ChainId): { addr: `0x${string}`; dec: number; tok: string } | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments[chain];
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

/** PoolKey for a base/quote leg pair — currencies sorted ascending, hookless. */
function poolKeyFor(base: `0x${string}`, quote: `0x${string}`, fee: number, tickSpacing: number): { key: PoolKeyT; baseIs0: boolean } {
  const baseIs0 = BigInt(base) < BigInt(quote);
  return {
    key: {
      currency0: baseIs0 ? base : quote,
      currency1: baseIs0 ? quote : base,
      fee, tickSpacing, hooks: ZERO_ADDR,
    },
    baseIs0,
  };
}

export function createUniswapV4Adapter(chain: ChainId): VenueAdapter {
  const dep = DEPLOYMENTS[chain];
  if (!dep) throw new Error(`uniswap-v4: no deployment configured for chain '${chain}'`);
  const meta: VenueMeta = {
    id: `uniswap-v4-${chain}`,
    name: 'Uniswap v4',
    color: COLORS[chain]!,
    kind: 'amm',
    role: 'venue',
    chain,
    sinceUtc: SINCE[chain],
  };
  const reportOutage = createQuoteOutageReporter(`${meta.name} (${chain})`);
  let markets: UniV4Market[] = [];

  return {
    chain,
    venues: () => [meta],

    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      type Leg = NonNullable<ReturnType<typeof legFor>>;
      type Cand = { market: string; fee: number; key: PoolKeyT; baseIs0: boolean; base: Leg; quote: Leg };
      const cands: Cand[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym, chain), quote = legFor(qSym, chain);
        if (!base || !quote) continue; // pair not deployed on this chain
        for (const { fee, tickSpacing } of COMBOS) {
          const erc20 = poolKeyFor(base.addr, quote.addr, fee, tickSpacing);
          cands.push({ market: pair.symbol, fee, key: erc20.key, baseIs0: erc20.baseIs0, base, quote });
          // ETH pairs: the canonical v4 pool often holds NATIVE ETH — probe a
          // currency0 = address(0) key too and let the spread score pick.
          // Native sorts first by construction; still priced as the ETH asset.
          if (pair.symbol.startsWith('ETH/')) {
            const native: Leg = { addr: ZERO_ADDR, dec: 18, tok: base.tok };
            cands.push({
              market: pair.symbol, fee,
              key: { currency0: ZERO_ADDR, currency1: quote.addr, fee, tickSpacing, hooks: ZERO_ADDR },
              baseIs0: true, base: native, quote,
            });
          }
        }
      }
      if (!cands.length) { markets = []; return; }
      // Existence + quality in one pass: a $10k round trip through the quoter.
      // The quoter reverts for a nonexistent pool, so a candidate that answers
      // both directions IS a live pool; the tightest spread wins the pair.
      const PROBE_USD = 10_000;
      const probeCalls = cands.flatMap((c, ci) => {
        const quoteIn = ctx.pricer.tokenForUsd(c.quote.tok, PROBE_USD);
        const baseIn = ctx.pricer.tokenForUsd(c.base.tok, PROBE_USD);
        if (quoteIn <= 0 || baseIn <= 0) return [];
        return [
          // BUY base: exact-in the quote leg → input is currency0 iff quote is currency0.
          { address: dep.quoter, abi: quoterAbi, functionName: 'quoteExactInputSingle' as const, args: [{ poolKey: c.key, zeroForOne: !c.baseIs0, exactAmount: BigInt(Math.round(quoteIn * 10 ** c.quote.dec)), hookData: '0x' as const }] as const, _ci: ci, _side: 'buy' as const, _in: quoteIn },
          // SELL base: exact-in the base leg.
          { address: dep.quoter, abi: quoterAbi, functionName: 'quoteExactInputSingle' as const, args: [{ poolKey: c.key, zeroForOne: c.baseIs0, exactAmount: BigInt(Math.round(baseIn * 10 ** c.base.dec)), hookData: '0x' as const }] as const, _ci: ci, _side: 'sell' as const, _in: baseIn },
        ];
      });
      if (!probeCalls.length) { markets = []; ctx.note('venue.discovery', `Uniswap v4 (${chain}): pricer cold — discovery deferred`); return; }
      const probeRes = await client.multicall({ contracts: probeCalls.map(({ _ci, _side, _in, ...c }) => c) as any, allowFailure: true, batchSize: 4096 });
      const spreadByCand = new Map<number, { ask?: number; bid?: number }>();
      probeCalls.forEach((call, i) => {
        const r = probeRes[i];
        if (r?.status !== 'success') return; // reverted ⇒ pool absent / can't serve this side
        const [amountOut] = r.result as readonly [bigint, bigint];
        if (amountOut === 0n) return;
        const c = cands[call._ci];
        const s = spreadByCand.get(call._ci) ?? {};
        if (call._side === 'buy') s.ask = call._in / (Number(amountOut) / 10 ** c.base.dec);
        else s.bid = (Number(amountOut) / 10 ** c.quote.dec) / call._in;
        spreadByCand.set(call._ci, s);
      });
      const best = new Map<string, { cand: Cand; score: number }>();
      for (const [ci, s] of spreadByCand) {
        if (!s.ask || !s.bid || s.bid <= 0) continue; // one-sided probe ⇒ not a servable pool
        const score = s.ask / s.bid; // round-trip spread; lower = better
        const cand = cands[ci];
        const cur = best.get(cand.market);
        if (!cur || score < cur.score) best.set(cand.market, { cand, score });
      }
      const next = [...best.values()].map(({ cand }) => ({
        market: cand.market, key: cand.key, feeBps: cand.fee / 100,
        baseIs0: cand.baseIs0, base: cand.base, quote: cand.quote,
      }));
      // merge-safe: only replace when the probe pass ran end-to-end (it did if
      // we got here); a transient multicall failure throws before this line.
      markets = next;
      ctx.note('venue.discovery', `Uniswap v4 (${chain}): ${markets.length} hookless pool(s) (tightest-spread combo per pair)`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type Leg = { m: UniV4Market; size: number; side: 'buy' | 'sell'; inHuman: number; amountIn: bigint };
      const legs: Leg[] = [];
      const calls: any[] = [];
      for (const m of markets) {
        if (ctx.pricer.pairMid(m.market) <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          // BUY base: exact-in the quote leg; SELL base: exact-in the base leg.
          // zeroForOne = "input is currency0", so it flips with the key's sort.
          const quoteIn = ctx.pricer.tokenForUsd(m.quote.tok, size);
          const baseIn = ctx.pricer.tokenForUsd(m.base.tok, size);
          if (quoteIn <= 0 || baseIn <= 0) continue;
          legs.push({ m, size, side: 'buy', inHuman: quoteIn, amountIn: BigInt(Math.round(quoteIn * 10 ** m.quote.dec)) });
          calls.push({ address: dep.quoter, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ poolKey: m.key, zeroForOne: !m.baseIs0, exactAmount: BigInt(Math.round(quoteIn * 10 ** m.quote.dec)), hookData: '0x' }] });
          legs.push({ m, size, side: 'sell', inHuman: baseIn, amountIn: BigInt(Math.round(baseIn * 10 ** m.base.dec)) });
          calls.push({ address: dep.quoter, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ poolKey: m.key, zeroForOne: m.baseIs0, exactAmount: BigInt(Math.round(baseIn * 10 ** m.base.dec)), hookData: '0x' }] });
        }
      }
      if (!calls.length) return [];
      // quoter sims are gas-heavy — keep each aggregate comfortably under call caps
      const qRes = await client.multicall({ contracts: calls, allowFailure: true, batchSize: 4096 });
      // an all-failed round still walks the legs below, so each records its revert
      reportOutage(ctx, qRes);

      const rowByKey = new Map<string, QuoteRow>();
      const ts = Date.now();
      for (let i = 0; i < legs.length; i++) {
        const l = legs[i];
        const r = qRes[i];
        if (r.status !== 'success') { // pool can't serve this leg — stays one-sided/absent
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'reverted', reason: legFailure(r.error) });
          continue;
        }
        const [amountOut, gasEstimate] = r.result as readonly [bigint, bigint];
        if (amountOut === 0n) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'no_quote', reason: 'quoter returned zero output' });
          continue;
        }
        const mid = ctx.pricer.pairMid(l.m.market);
        // realized pair-terms price for the leg (quoter output is fee-inclusive)
        const px = l.side === 'buy'
          ? l.inHuman / (Number(amountOut) / 10 ** l.m.base.dec)   // quote in / base out
          : (Number(amountOut) / 10 ** l.m.quote.dec) / l.inHuman; // quote out / base in
        const bps = (px / mid - 1) * 1e4;
        if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) { // not a comparable execution
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'out_of_band', px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
          continue;
        }
        const key = `${l.m.market}|${l.size}`;
        let row = rowByKey.get(key);
        if (!row) {
          row = { venueId: meta.id, market: l.m.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: l.m.feeBps, ts };
          rowByKey.set(key, row);
        }
        if (l.side === 'buy') { row.askBps = bps; row.askPx = px; row.gasAsk = Number(gasEstimate); }
        else { row.bidBps = bps; row.bidPx = px; row.gasBid = Number(gasEstimate); }
        // zeroForOne = "input is currency0"; a native-keyed pool's input currency
        // is address(0), which the simulation pays in ETH rather than WETH.
        const zeroForOne = l.side === 'buy' ? !l.m.baseIs0 : l.m.baseIs0;
        const tokenIn = zeroForOne ? l.m.key.currency0 : l.m.key.currency1;
        const tokenOut = zeroForOne ? l.m.key.currency1 : l.m.key.currency0;
        ctx.swap?.({
          market: l.m.market, sizeUsd: l.size, side: l.side, quotedOut: amountOut,
          // the user's transaction: the Universal Router's V4_SWAP with a 0.5% slippage floor
          leg: {
            kind: 'tx', tokenIn, tokenOut, amountIn: l.amountIn, to: dep.universalRouter, pull: 'permit2',
            data: universalRouterSwap(dep.swapParams, l.m.key, zeroForOne, l.amountIn, (amountOut * 995n) / 1000n),
          },
          fallback: { kind: 'v4', manager: dep.poolManager, key: l.m.key, zeroForOne, amountIn: l.amountIn, tokenIn },
        });
      }
      const rows = [...rowByKey.values()];
      for (const row of rows) {
        const hasBid = row.bidPx > 0, hasAsk = row.askPx > 0;
        if (hasBid && hasAsk) row.spreadBps = row.askBps - row.bidBps;
        else row.oneSided = true; // one leg failed the band/quoter — show the real side only
      }
      return rows.filter((r) => r.bidPx > 0 || r.askPx > 0);
    },
  };
}
