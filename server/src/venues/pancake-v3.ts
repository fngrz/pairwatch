import { encodeFunctionData, getAddress, parseAbi } from 'viem';
import type { ChainId, QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, legFailure } from './quote-health.js';
import { SWAP_EXECUTOR } from '../chain/swap-executor.js';

/**
 * PancakeSwap v3 adapter, parameterized by chain — a Uniswap v3 fork, same
 * shape as the uniswap-v3 adapter:
 *
 *  - discovery probes the Pancake fee tiers per registered pair via
 *    factory.getPool + pool.liquidity(), then picks the tier by probed
 *    execution quality ($10k round trip). Only pairs whose BOTH legs have a
 *    token deployment on this chain are candidates. Re-discovery re-picks
 *    (merge-safe).
 *  - quotes come from QuoterV2.quoteExactInputSingle (identical struct-param
 *    ABI). Output is fee-inclusive; `feeBps` carries the pool's tier.
 *  - a pair with no pool (or one quoting outside the sanity band) emits no row.
 */

interface PancakeV3Deployment {
  factory: `0x${string}`;
  quoterV2: `0x${string}`;
  /** PancakeSwap's v3 SwapRouter — the transaction a user sends; simulated for
   *  the gas. Checked on chain: its factory() is the factory above (2026-12-04). */
  router: `0x${string}`;
}

/** PancakeSwap v3 deployments (docs.pancakeswap.finance → contracts). Pancake
 *  deploys via deterministic CREATE2, so the addresses match across chains. */
const DEPLOYMENTS: Partial<Record<ChainId, PancakeV3Deployment>> = {
  bsc: { factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoterV2: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14' },
  arbitrum: { factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoterV2: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14' },
};

/** Pancake v3 fee tiers (pips) — 2500 where Uniswap has 3000. */
const TIERS = [100, 500, 2500, 10000] as const;

/** per-side sanity band vs the pair reference — a "quote" thousands of bps out
 *  (drained pool / dust liquidity) is not a comparable execution. */
const PER_SIDE_BAND_BPS = 2000;

const factoryAbi = parseAbi([
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)',
]);
const poolAbi = parseAbi([
  'function liquidity() view returns (uint128)',
]);
const routerAbi = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
]);
/** a deadline that never passes, the same size in calldata as a real one. */
const FAR_DEADLINE = 0xffffffffn;
const quoterAbi = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

/** venue color per chain — teal/cyan family (distinct from uni pinks/ambers),
 *  shifted per chain so co-plotted lines stay tellable-apart. */
const COLORS: Partial<Record<ChainId, { light: string; dark: string }>> = {
  bsc: { light: '#0E7490', dark: '#4CC9E8' },
  arbitrum: { light: '#0369A1', dark: '#7DD3FC' }, // azure-shifted vs the BSC teal
};

/** v3 deploy day per chain (display anchor only in execution-only scope). */
const SINCE: Partial<Record<ChainId, string>> = {
  bsc: '2023-04-03',
  arbitrum: '2023-08-08',
};

interface PancakeMarket {
  market: string;
  fee: number;           // tier in pips
  pool: `0x${string}`;   // the pool itself — the swap simulation trades against it directly
  feeBps: number;        // tier in bps (2500 pips → 25)
  base: { addr: `0x${string}`; dec: number; tok: string };
  quote: { addr: `0x${string}`; dec: number; tok: string };
}

/** token leg for a pair-symbol side on a chain (undefined = not deployed there). */
function legFor(displaySym: string, chain: ChainId): { addr: `0x${string}`; dec: number; tok: string } | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments[chain];
  if (!dep) return undefined;
  // re-derive the checksum: a registry address with drifted casing would
  // otherwise fail viem's encode inside allowFailure and vanish silently.
  return { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key };
}

export function createPancakeV3Adapter(chain: ChainId): VenueAdapter {
  const dep = DEPLOYMENTS[chain];
  if (!dep) throw new Error(`pancake-v3: no deployment configured for chain '${chain}'`);
  const meta: VenueMeta = {
    id: `pancake-v3-${chain}`,
    name: 'PancakeSwap v3',
    color: COLORS[chain]!,
    kind: 'amm',
    role: 'venue',
    chain,
    sinceUtc: SINCE[chain],
  };
  const reportOutage = createQuoteOutageReporter(`${meta.name} (${chain})`);
  let markets: PancakeMarket[] = [];

  return {
    chain,
    venues: () => [meta],

    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      type Cand = { market: string; fee: number; base: NonNullable<ReturnType<typeof legFor>>; quote: NonNullable<ReturnType<typeof legFor>> };
      const cands: Cand[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym, chain), quote = legFor(qSym, chain);
        if (!base || !quote) continue; // pair not deployed on this chain
        for (const fee of TIERS) cands.push({ market: pair.symbol, fee, base, quote });
      }
      if (!cands.length) { markets = []; return; }
      const poolRes = await client.multicall({
        contracts: cands.map((c) => ({
          address: dep.factory, abi: factoryAbi, functionName: 'getPool' as const,
          args: [c.base.addr, c.quote.addr, c.fee] as const,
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
      if (!existing.length) { markets = []; ctx.note('venue.discovery', `PancakeSwap v3 (${chain}): no pools for any registered pair`); return; }
      const liqRes = await client.multicall({
        contracts: existing.map((e) => ({ address: e.pool, abi: poolAbi, functionName: 'liquidity' as const })),
        allowFailure: true,
      });
      const live = existing.filter((_, i) => liqRes[i].status === 'success' && (liqRes[i].result as bigint) > 0n);
      // Pick the tier by EXECUTION QUALITY, not raw liquidity() — see the
      // uniswap-v3 adapter for the rationale. $10k probe both ways per tier.
      const PROBE_USD = 10_000;
      const probeCalls = live.flatMap((e) => {
        const quoteIn = ctx.pricer.tokenForUsd(e.cand.quote.tok, PROBE_USD);
        const baseIn = ctx.pricer.tokenForUsd(e.cand.base.tok, PROBE_USD);
        if (quoteIn <= 0 || baseIn <= 0) return [];
        return [
          { address: dep.quoterV2, abi: quoterAbi, functionName: 'quoteExactInputSingle' as const, args: [{ tokenIn: e.cand.quote.addr, tokenOut: e.cand.base.addr, amountIn: BigInt(Math.round(quoteIn * 10 ** e.cand.quote.dec)), fee: e.cand.fee, sqrtPriceLimitX96: 0n }] as const, _e: e, _side: 'buy' as const, _in: quoteIn },
          { address: dep.quoterV2, abi: quoterAbi, functionName: 'quoteExactInputSingle' as const, args: [{ tokenIn: e.cand.base.addr, tokenOut: e.cand.quote.addr, amountIn: BigInt(Math.round(baseIn * 10 ** e.cand.base.dec)), fee: e.cand.fee, sqrtPriceLimitX96: 0n }] as const, _e: e, _side: 'sell' as const, _in: baseIn },
        ];
      });
      const probeRes = probeCalls.length
        ? await client.multicall({ contracts: probeCalls.map(({ _e, _side, _in, ...c }) => c) as any, allowFailure: true })
        : [];
      // same hazard as in quote(): one gas-hungry probe fails its whole batch,
      // which would leave the tier choice to raw liquidity. Re-ask failures singly.
      await Promise.all(probeRes.map(async (r, i) => {
        if (r.status === 'success') return;
        const { _e, _side, _in, ...call } = probeCalls[i];
        const solo = await client.multicall({ contracts: [call] as any, allowFailure: true }).catch(() => undefined);
        if (solo?.[0]) (probeRes as unknown[])[i] = solo[0];
      }));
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
      const next = [...best.values()].map(({ cand, pool }) => ({
        market: cand.market, fee: cand.fee, pool, feeBps: cand.fee / 100,
        base: cand.base, quote: cand.quote,
      }));
      // merge-safe: only replace when discovery succeeded end-to-end (it did if
      // we got here); a transient multicall failure throws before this line.
      markets = next;
      ctx.note('venue.discovery', `PancakeSwap v3 (${chain}): ${markets.length} pool(s) (best tier per pair) — ${markets.map((m) => `${m.market}@${m.fee}`).join(', ')}`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type Leg = { m: PancakeMarket; size: number; side: 'buy' | 'sell'; inHuman: number; amountIn: bigint };
      const legs: Leg[] = [];
      const calls: any[] = [];
      for (const m of markets) {
        if (ctx.pricer.pairMid(m.market) <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          // BUY base: exact-in the quote leg; SELL base: exact-in the base leg.
          const quoteIn = ctx.pricer.tokenForUsd(m.quote.tok, size);
          const baseIn = ctx.pricer.tokenForUsd(m.base.tok, size);
          if (quoteIn <= 0 || baseIn <= 0) continue;
          const quoteAmt = BigInt(Math.round(quoteIn * 10 ** m.quote.dec)), baseAmt = BigInt(Math.round(baseIn * 10 ** m.base.dec));
          legs.push({ m, size, side: 'buy', inHuman: quoteIn, amountIn: quoteAmt });
          calls.push({ address: dep.quoterV2, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ tokenIn: m.quote.addr, tokenOut: m.base.addr, amountIn: quoteAmt, fee: m.fee, sqrtPriceLimitX96: 0n }] });
          legs.push({ m, size, side: 'sell', inHuman: baseIn, amountIn: baseAmt });
          calls.push({ address: dep.quoterV2, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ tokenIn: m.base.addr, tokenOut: m.quote.addr, amountIn: baseAmt, fee: m.fee, sqrtPriceLimitX96: 0n }] });
        }
      }
      if (!calls.length) return [];
      // quoter sims are gas-heavy — keep each aggregate comfortably under call caps
      const qRes = await client.multicall({ contracts: calls, allowFailure: true, batchSize: 4096 });
      // One gas-hungry quote (a thin pool crossing hundreds of ticks: 22M gas
      // seen on BNB Chain) can exhaust the node's eth_call gas cap and take its
      // whole aggregate down with it, failing every leg that shared the batch.
      // Re-ask each failed leg on its own before believing it.
      await Promise.all(qRes.map(async (r, i) => {
        if (r.status === 'success') return;
        const solo = await client.multicall({ contracts: [calls[i]], allowFailure: true }).catch(() => undefined);
        if (solo?.[0]) (qRes as unknown[])[i] = solo[0];
      }));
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
        // the pool is a Uniswap-v3 fork: the executor's v3 path swaps against it directly
        const tokenIn = l.side === 'buy' ? l.m.quote.addr : l.m.base.addr;
        const tokenOut = l.side === 'buy' ? l.m.base.addr : l.m.quote.addr;
        ctx.swap?.({
          market: l.m.market, sizeUsd: l.size, side: l.side, quotedOut: amountOut,
          // the user's transaction: SwapRouter.exactInputSingle with a 0.5% slippage floor
          leg: {
            kind: 'tx', tokenIn, tokenOut, amountIn: l.amountIn, to: dep.router,
            data: encodeFunctionData({ abi: routerAbi, functionName: 'exactInputSingle', args: [{ tokenIn, tokenOut, fee: l.m.fee, recipient: SWAP_EXECUTOR, deadline: FAR_DEADLINE, amountIn: l.amountIn, amountOutMinimum: (amountOut * 995n) / 1000n, sqrtPriceLimitX96: 0n }] }),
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
