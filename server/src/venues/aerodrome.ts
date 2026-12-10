import { encodeFunctionData, getAddress, parseAbi } from 'viem';
import type { QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, legFailure } from './quote-health.js';
import { SWAP_EXECUTOR } from '../chain/swap-executor.js';

/**
 * Aerodrome Slipstream adapter (Base) — the third v3-style CLMM, cut from the
 * uniswap-v3.ts template with one structural twist: Slipstream pools are keyed
 * by TICK SPACING, not fee tier.
 *
 *  - discovery probes the standard tick spacings per registered pair via
 *    CLFactory.getPool + pool.liquidity(), then picks the spacing by probed
 *    execution quality ($10k round trip, tightest spread wins; unprobed pools
 *    fall back behind probed ones by depth). Re-discovery re-picks as
 *    liquidity migrates (merge-safe).
 *  - quotes come from the Slipstream QuoterV2 fork's quoteExactInputSingle —
 *    same shape as Uniswap's, except the params struct carries `tickSpacing`
 *    (int24) where Uniswap has `fee` (uint24).
 *  - the swap fee is NOT implied by the pool key: Slipstream fees are set per
 *    pool by a fee module. Discovery reads `fee()` (pips) off each selected
 *    pool so QuoteRow.feeBps reports what the pool actually charges now.
 *  - a pair with no pool (or one quoting outside the sanity band at a size)
 *    simply emits no row.
 */

/** Aerodrome Slipstream deployment on Base (github.com/aerodrome-finance/slipstream). */
const FACTORY = '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A' as const;
const QUOTER = '0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0' as const;
/** the Slipstream SwapRouter — the transaction a user sends; simulated for the
 *  gas. Checked on chain: its factory() is FACTORY (2026-12-04). */
const ROUTER = '0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5' as const;
/** a deadline that never passes, the same size in calldata as a real one. */
const FAR_DEADLINE = 0xffffffffn;

/** standard Slipstream tick spacings (the pool key, analogous to v3 fee tiers). */
const TICK_SPACINGS = [1, 50, 100, 200, 2000] as const;

/** per-side sanity band vs the pair reference — a "quote" thousands of bps out
 *  (drained pool / dust liquidity) is not a comparable execution. */
const PER_SIDE_BAND_BPS = 2000;

const factoryAbi = parseAbi([
  'function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address)',
]);
const poolAbi = parseAbi([
  'function liquidity() view returns (uint128)',
  'function fee() view returns (uint24)',
]);
const routerAbi = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; int24 tickSpacing; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
]);
const quoterAbi = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; int24 tickSpacing; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

interface AeroMarket {
  market: string;
  tickSpacing: number;   // the pool key
  pool: `0x${string}`;   // the pool itself — the swap simulation trades against it directly
  feeBps: number;        // pool's CURRENT swap fee (fee() pips → bps)
  base: { addr: `0x${string}`; dec: number; tok: string };
  quote: { addr: `0x${string}`; dec: number; tok: string };
}

/** token leg for a pair-symbol side on Base (undefined = not deployed there). */
function legFor(displaySym: string): { addr: `0x${string}`; dec: number; tok: string } | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments.base;
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

export function createAerodromeAdapter(): VenueAdapter {
  const meta: VenueMeta = {
    id: 'aerodrome-base',
    name: 'Aerodrome',
    // blue family — distinct from Uniswap's pink/purple/amber per-chain set.
    color: { light: '#1D4ED8', dark: '#60A5FA' },
    kind: 'amm',
    role: 'venue',
    chain: 'base',
    sinceUtc: '2024-05-01', // Slipstream (CL) launch window on Base
  };
  const reportOutage = createQuoteOutageReporter(meta.name);
  let markets: AeroMarket[] = [];

  return {
    chain: 'base',
    venues: () => [meta],

    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      type Cand = { market: string; tickSpacing: number; base: NonNullable<ReturnType<typeof legFor>>; quote: NonNullable<ReturnType<typeof legFor>> };
      const cands: Cand[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym), quote = legFor(qSym);
        if (!base || !quote) continue; // pair not deployed on Base
        for (const tickSpacing of TICK_SPACINGS) cands.push({ market: pair.symbol, tickSpacing, base, quote });
      }
      if (!cands.length) { markets = []; return; }
      const poolRes = await client.multicall({
        contracts: cands.map((c) => ({
          address: FACTORY, abi: factoryAbi, functionName: 'getPool' as const,
          args: [c.base.addr, c.quote.addr, c.tickSpacing] as const,
        })),
        allowFailure: true,
      });
      // every lookup FAILED (as opposed to answering "no pool"): that is the RPC,
      // not the venue — throw so the known markets stand (discover() must merge).
      if (poolRes.length && poolRes.every((r) => r.status !== 'success')) throw new Error('pool lookup failed on every candidate (RPC unavailable)');
      const existing: Array<{ cand: Cand; pool: `0x${string}` }> = [];
      poolRes.forEach((r, i) => {
        if (r.status !== 'success') return;
        const pool = r.result as `0x${string}`;
        if (pool && pool !== '0x0000000000000000000000000000000000000000') existing.push({ cand: cands[i], pool });
      });
      if (!existing.length) { markets = []; ctx.note('venue.discovery', 'Aerodrome: no Slipstream pools for any registered pair'); return; }
      const liqRes = await client.multicall({
        contracts: existing.map((e) => ({ address: e.pool, abi: poolAbi, functionName: 'liquidity' as const })),
        allowFailure: true,
      });
      const live = existing.filter((_, i) => liqRes[i].status === 'success' && (liqRes[i].result as bigint) > 0n);
      // Pick the spacing by EXECUTION QUALITY, not raw liquidity(): L isn't
      // comparable across tick spacings, and the deepest-L pool can sit at a
      // stale/skewed price. Probe each live spacing with a mid-size round trip
      // ($10k both ways) and keep the tightest spread; a pair whose probes all
      // fail keeps the deepest-L pool as a fallback.
      const PROBE_USD = 10_000;
      const probeCalls = live.flatMap((e) => {
        const quoteIn = ctx.pricer.tokenForUsd(e.cand.quote.tok, PROBE_USD);
        const baseIn = ctx.pricer.tokenForUsd(e.cand.base.tok, PROBE_USD);
        if (quoteIn <= 0 || baseIn <= 0) return [];
        return [
          { address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle' as const, args: [{ tokenIn: e.cand.quote.addr, tokenOut: e.cand.base.addr, amountIn: BigInt(Math.round(quoteIn * 10 ** e.cand.quote.dec)), tickSpacing: e.cand.tickSpacing, sqrtPriceLimitX96: 0n }] as const, _e: e, _side: 'buy' as const, _in: quoteIn },
          { address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle' as const, args: [{ tokenIn: e.cand.base.addr, tokenOut: e.cand.quote.addr, amountIn: BigInt(Math.round(baseIn * 10 ** e.cand.base.dec)), tickSpacing: e.cand.tickSpacing, sqrtPriceLimitX96: 0n }] as const, _e: e, _side: 'sell' as const, _in: baseIn },
        ];
      });
      const probeRes = probeCalls.length
        ? await client.multicall({ contracts: probeCalls.map(({ _e, _side, _in, ...c }) => c) as any, allowFailure: true })
        : [];
      const spreadByPool = new Map<`0x${string}`, { ask?: number; bid?: number }>();
      probeCalls.forEach((c, i) => {
        const r = probeRes[i];
        if (r?.status !== 'success') return;
        const [amountOut] = r.result as readonly [bigint, bigint, number, bigint];
        if (amountOut === 0n) return;
        const s = spreadByPool.get(c._e.pool) ?? {};
        if (c._side === 'buy') s.ask = c._in / (Number(amountOut) / 10 ** c._e.cand.base.dec);
        else s.bid = (Number(amountOut) / 10 ** c._e.cand.quote.dec) / c._in;
        spreadByPool.set(c._e.pool, s);
      });
      const best = new Map<string, { cand: Cand; pool: `0x${string}`; score: number }>();
      const liqOf = new Map(live.map((e, _i) => [e.pool, 0n]));
      existing.forEach((e, i) => { if (liqRes[i].status === 'success') liqOf.set(e.pool, liqRes[i].result as bigint); });
      for (const e of live) {
        const s = spreadByPool.get(e.pool);
        // score: probed round-trip spread (lower = better); unprobed pools rank
        // behind every probed one, ordered by depth.
        const score = s?.ask && s?.bid && s.bid > 0
          ? s.ask / s.bid
          : 1e9 - Number((liqOf.get(e.pool) ?? 0n) / 10n ** 6n);
        const cur = best.get(e.cand.market);
        if (!cur || score < cur.score) best.set(e.cand.market, { cand: e.cand, pool: e.pool, score });
      }
      // Slipstream fees come from a per-pool fee module, not the pool key —
      // read fee() (pips) off each winner so feeBps reflects the live rate.
      const picked = [...best.values()];
      const feeRes = await client.multicall({
        contracts: picked.map((p) => ({ address: p.pool, abi: poolAbi, functionName: 'fee' as const })),
        allowFailure: true,
      });
      const next = picked.map(({ cand, pool }, i) => ({
        market: cand.market, tickSpacing: cand.tickSpacing, pool,
        feeBps: feeRes[i].status === 'success' ? Number(feeRes[i].result) / 100 : 0,
        base: cand.base, quote: cand.quote,
      }));
      // merge-safe: only replace when discovery succeeded end-to-end (it did if
      // we got here); a transient multicall failure throws before this line.
      markets = next;
      ctx.note('venue.discovery', `Aerodrome: ${markets.length} Slipstream pool(s) (best spacing per pair)`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type Leg = { m: AeroMarket; size: number; side: 'buy' | 'sell'; inHuman: number; amountIn: bigint };
      const legs: Leg[] = [];
      const calls: any[] = [];
      for (const m of markets) {
        if (ctx.pricer.pairMid(m.market) <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          // BUY base: exact-in the quote leg; SELL base: exact-in the base leg.
          const quoteIn = ctx.pricer.tokenForUsd(m.quote.tok, size);
          const baseIn = ctx.pricer.tokenForUsd(m.base.tok, size);
          if (quoteIn <= 0 || baseIn <= 0) continue;
          legs.push({ m, size, side: 'buy', inHuman: quoteIn, amountIn: BigInt(Math.round(quoteIn * 10 ** m.quote.dec)) });
          calls.push({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ tokenIn: m.quote.addr, tokenOut: m.base.addr, amountIn: BigInt(Math.round(quoteIn * 10 ** m.quote.dec)), tickSpacing: m.tickSpacing, sqrtPriceLimitX96: 0n }] });
          legs.push({ m, size, side: 'sell', inHuman: baseIn, amountIn: BigInt(Math.round(baseIn * 10 ** m.base.dec)) });
          calls.push({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ tokenIn: m.base.addr, tokenOut: m.quote.addr, amountIn: BigInt(Math.round(baseIn * 10 ** m.base.dec)), tickSpacing: m.tickSpacing, sqrtPriceLimitX96: 0n }] });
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
        const [amountOut, , , gasEstimate] = r.result as readonly [bigint, bigint, number, bigint];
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
        const tokenIn = l.side === 'buy' ? l.m.quote.addr : l.m.base.addr;
        const tokenOut = l.side === 'buy' ? l.m.base.addr : l.m.quote.addr;
        ctx.swap?.({
          market: l.m.market, sizeUsd: l.size, side: l.side, quotedOut: amountOut,
          // the user's transaction: the Slipstream SwapRouter with a 0.5% slippage floor
          leg: {
            kind: 'tx', tokenIn, tokenOut, amountIn: l.amountIn, to: ROUTER,
            data: encodeFunctionData({ abi: routerAbi, functionName: 'exactInputSingle', args: [{ tokenIn, tokenOut, tickSpacing: l.m.tickSpacing, recipient: SWAP_EXECUTOR, deadline: FAR_DEADLINE, amountIn: l.amountIn, amountOutMinimum: (amountOut * 995n) / 1000n, sqrtPriceLimitX96: 0n }] }),
          },
          fallback: { kind: 'v3', pool: l.m.pool, amountIn: l.amountIn, tokenIn, tokenOut },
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
