import { encodeFunctionData, getAddress, parseAbi } from 'viem';
import type { ChainId, QuoteRow, VenueMeta } from '@shared';
import { CHAINS, PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { legFailure } from './quote-health.js';
import { SWAP_EXECUTOR } from '../chain/swap-executor.js';

/**
 * Metric — "active pools" (propAMMs and oracle-guided pools), quoted DIRECTLY
 * on-chain at the tick's pinned block. Everything here follows Metric's own
 * integration docs (docs.metric.xyz → Integrate → Via smart contracts, read
 * 2026-11-30):
 *
 *  - quote: `MetricOmmSwapQuoter.quoteLiveExactInSingle(pool, sender,
 *    zeroForOne, amountIn, priceLimitX64)` by eth_call WITH NO `from` (a
 *    restricted price provider refuses the read unless tx.origin is zero).
 *    `sender` is forwarded to the pool's extensions in place of msg.sender, so
 *    it is set to Metric's router — the address a routed swap really comes
 *    from. The quoter runs the full swap math and extensions, but no token
 *    settlement.
 *  - a pair has MANY pools (one per curator). The venue's price for a leg is
 *    the best full fill among them, as a router would pick. A quote can fill
 *    only part of the amount; a partial fill is not a fill here.
 *  - swap (for the simulation): `MetricOmmSimpleRouter.exactInputSingle`,
 *    with the input approved to the router — the executor's `call` leg. A leg
 *    that cannot be simulated keeps KyberSwap's measured gas figure for a
 *    Metric swap (base + per extension) as its estimate.
 *
 * Pools are found through Metric's public API where the chain is public
 * (BNB Chain, Robinhood Chain; a METRIC_API_KEY unlocks the partner-tier
 * chains). Elsewhere the pools are the ones seen in live aggregator routes,
 * and their tokens are read from the pool itself (`getImmutables`).
 *
 * Contracts sit at the same address on every chain (deterministic deploys).
 */

const QUOTER = getAddress('0x3b9ea79f482094323d06064e637a7f4528560fcb');
const ROUTER = getAddress('0x02201e6f13c41506c7bb635d7543f98826229ab7');
const API_BASE = process.env.METRIC_BASE_URL ?? 'https://api.metric.xyz';
const API_KEY = process.env.METRIC_API_KEY ?? '';

/** pools seen in live KyberSwap routes on chains whose pool list is not public
 *  (2026-11-30). A METRIC_API_KEY replaces these with the API's list. */
const SEED_POOLS: Partial<Record<ChainId, `0x${string}`[]>> = {
  arbitrum: ['0x58c3812d0ea6691809e5673840f161450a9c277e', '0xea8c5250d5a5b0e96942ca949ffb81729f2df4a8', '0x605aaa1c40281d238781d2960c57a3053b1ad64c'],
  base: ['0x48214bb42fab57b4b2f2769a39c70a3021027440', '0x155bde6f3cd6dd09089f2f2000278e982ce389be'],
};
const PUBLIC_API_CHAINS: ChainId[] = ['bsc', 'robinhood'];

/** KyberSwap's measured Metric swap gas (metric-propamm/constant.go). */
const BASE_GAS = 159_433, GAS_PER_EXTENSION = 18_650;
const PER_SIDE_BAND_BPS = 2000;
const U128_MAX = 2n ** 128n - 1n;
/** the no-limit price bound for a direction (docs: Swapping via router → priceLimitX64). */
const noLimit = (zeroForOne: boolean): bigint => (zeroForOne ? 0n : U128_MAX);

const quoterAbi = parseAbi([
  'function quoteLiveExactInSingle(address pool, address sender, bool zeroForOne, uint128 amountIn, uint128 priceLimitX64) returns (uint256 amountIn_, uint256 amountOut)',
]);
const routerAbi = parseAbi([
  'struct ExactInputSingleParams { address pool; address tokenIn; address tokenOut; bool zeroForOne; uint128 amountIn; uint128 amountOutMinimum; address recipient; uint256 deadline; uint128 priceLimitX64; bytes extensionData; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
]);

interface Leg { addr: `0x${string}`; dec: number; tok: string }
/** token0 is whatever the pool's curator made it — NOT the lower address (seen
 *  live: BTCB/USDT pools on BNB Chain have token0 = BTCB, the higher address).
 *  The swap direction is therefore read per pool, never derived. */
interface MetricPool { pool: `0x${string}`; token0: string; extensions: number }
interface MetricMarket { market: string; base: Leg; quote: Leg; pools: MetricPool[] }

function legFor(displaySym: string, chain: ChainId): Leg | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments[chain];
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

/** [pool, token0, token1, extension count] for every swappable pool the API lists. */
async function apiPools(chainId: number): Promise<{ pool: `0x${string}`; token0: string; token1: string; extensions: number }[]> {
  const out: { pool: `0x${string}`; token0: string; token1: string; extensions: number }[] = [];
  for (let offset = 0; offset < 1000; offset += 50) {
    const res = await fetch(`${API_BASE}/public/v1/evm/${chainId}/metadata?count=50&offset=${offset}`, {
      signal: AbortSignal.timeout(8000), headers: API_KEY ? { 'x-api-key': API_KEY } : {},
    });
    if (!res.ok) throw new Error(`Metric metadata API returned HTTP ${res.status}`);
    const body = (await res.json()) as { data?: any[]; nextOffset?: number | null };
    for (const p of body.data ?? []) {
      // only pools Metric itself reports as quotable and unpaused
      if (p?.priceProviderStatus !== 'healthy' || Number(p?.pauseLevel ?? 0) !== 0) continue;
      if (typeof p.poolAddress !== 'string' || typeof p.token0 !== 'string' || typeof p.token1 !== 'string') continue;
      out.push({ pool: getAddress(p.poolAddress), token0: p.token0.toLowerCase(), token1: p.token1.toLowerCase(), extensions: Array.isArray(p.extensions) ? p.extensions.length : 0 });
    }
    if (!(body.data?.length) || body.nextOffset == null) break;
  }
  return out;
}

export function createMetricAdapter(chain: ChainId): VenueAdapter {
  const chainId = CHAINS[chain].evmId;
  if (!chainId) throw new Error(`metric: '${chain}' is not an EVM chain`);
  const meta: VenueMeta = {
    id: `metric-${chain}`, name: 'Metric', color: { light: '#1D4ED8', dark: '#93C5FD' },
    kind: 'propamm', role: 'venue', chain, sinceUtc: '2026-11-30',
  };
  let markets: MetricMarket[] = [];
  let outageNoted: string | null = null;

  return {
    chain,
    venues: () => [meta],

    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      let pools: { pool: `0x${string}`; token0: string; token1: string; extensions: number }[];
      if (PUBLIC_API_CHAINS.includes(chain) || API_KEY) {
        try { pools = await apiPools(chainId); }
        catch (e) {
          ctx.note('venue.discovery.degraded', `Metric (${chain}): pool list unavailable (${(e as Error).message}) — keeping ${markets.length} known market(s)`);
          return;
        }
      } else {
        // token0 / token1 are the 2nd and 3rd words of getImmutables()
        const seeds = SEED_POOLS[chain] ?? [];
        const res = await Promise.all(seeds.map((pool) => client.call({ to: getAddress(pool), data: '0xbcdb4dad' }).catch(() => null)));
        if (res.every((r) => !r?.data) && markets.length) return; // the RPC, not the venue
        pools = seeds.flatMap((pool, i) => {
          const d = res[i]?.data;
          if (!d || d.length < 2 + 64 * 3) return [];
          return [{ pool: getAddress(pool), token0: `0x${d.slice(2 + 64 + 24, 2 + 128)}`, token1: `0x${d.slice(2 + 128 + 24, 2 + 192)}`, extensions: 2 }];
        });
      }

      const found: MetricMarket[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym, chain), quote = legFor(qSym, chain);
        if (!base || !quote) continue;
        const b = base.addr.toLowerCase(), q = quote.addr.toLowerCase();
        const mine = pools.filter((p) => (p.token0 === b && p.token1 === q) || (p.token0 === q && p.token1 === b));
        if (mine.length) found.push({ market: pair.symbol, base, quote, pools: mine.map((p) => ({ pool: p.pool, token0: p.token0, extensions: p.extensions })) });
      }
      // merge by market; within a market the fresh pool list replaces the old one
      // (a pool Metric no longer reports healthy must stop being quoted)
      const byMarket = new Map(markets.map((m) => [m.market, m]));
      for (const m of found) byMarket.set(m.market, m);
      const before = markets.map((m) => `${m.market}:${m.pools.length}`).join(',');
      markets = [...byMarket.values()];
      const after = markets.map((m) => `${m.market}:${m.pools.length}`).join(',');
      if (after !== before || !before) {
        ctx.note('venue.discovery', `Metric (${chain}): ${markets.length} market(s) — ${markets.map((m) => `${m.market} (${m.pools.length} pool${m.pools.length === 1 ? '' : 's'})`).join(', ') || 'none'}`);
      }
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type L = { m: MetricMarket; size: number; side: 'buy' | 'sell'; inHuman: number; amountIn: bigint; tin: Leg; tout: Leg };
      /** zeroForOne = spending the pool's token0. */
      const dir = (l: L, p: MetricPool): boolean => l.tin.addr.toLowerCase() === p.token0;
      const legs: L[] = [];
      for (const m of markets) {
        if (ctx.pricer.pairMid(m.market) <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          for (const side of ['buy', 'sell'] as const) {
            const tin = side === 'buy' ? m.quote : m.base, tout = side === 'buy' ? m.base : m.quote;
            const inHuman = ctx.pricer.tokenForUsd(tin.tok, size);
            if (inHuman <= 0) continue;
            legs.push({ m, size, side, inHuman, amountIn: BigInt(Math.round(inHuman * 10 ** tin.dec)), tin, tout });
          }
        }
      }
      if (!legs.length) return [];
      // every leg against every pool of its pair, one flat multicall (no `from`)
      const calls = legs.flatMap((l) => l.m.pools.map((p) => ({
        address: QUOTER, abi: quoterAbi, functionName: 'quoteLiveExactInSingle' as const,
        args: [p.pool, ROUTER, dir(l, p), l.amountIn, noLimit(dir(l, p))] as const,
      })));
      const res = await client.multicall({ contracts: calls, allowFailure: true, batchSize: 4096 });
      const failedAll = res.length > 0 && res.every((r) => r.status !== 'success');
      if (failedAll && !outageNoted) {
        outageNoted = legFailure(res[0].error);
        ctx.note('venue.quote.unavailable', `Metric (${chain}): no quotes — every pool quote failed (${outageNoted})`);
      } else if (!failedAll && outageNoted) {
        outageNoted = null;
        ctx.note('venue.quote.recovered', `Metric (${chain}): quoting again`);
      }

      const rowByKey = new Map<string, QuoteRow>();
      const ts = Date.now();
      let at = 0;
      for (const l of legs) {
        // the best FULL fill among the pair's pools
        let best: { out: bigint; pool: MetricPool } | null = null;
        let why = '';
        for (const p of l.m.pools) {
          const r = res[at++];
          if (r.status !== 'success') { why ||= legFailure(r.error); continue; }
          const [filledIn, out] = r.result as readonly [bigint, bigint];
          if (filledIn < l.amountIn) { why ||= 'pool fills only part of this size'; continue; }
          if (out > 0n && (!best || out > best.out)) best = { out, pool: p };
        }
        if (!best) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: why.startsWith('quoter reverted') || why.startsWith('quoter call') ? 'reverted' : 'no_quote', reason: why || 'no Metric pool fills this size' });
          continue;
        }
        const mid = ctx.pricer.pairMid(l.m.market);
        const outHuman = Number(best.out) / 10 ** l.tout.dec;
        const px = l.side === 'buy' ? l.inHuman / outHuman : outHuman / l.inHuman;
        const bps = (px / mid - 1) * 1e4;
        if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'out_of_band', px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
          continue;
        }
        const key = `${l.m.market}|${l.size}`;
        let row = rowByKey.get(key);
        if (!row) {
          // pool fees are inside the quoted amount; not reported separately
          row = { venueId: meta.id, market: l.m.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: 0, ts };
          rowByKey.set(key, row);
        }
        const gas = BASE_GAS + GAS_PER_EXTENSION * best.pool.extensions;
        if (l.side === 'buy') { row.askBps = bps; row.askPx = px; row.gasAsk = gas; } else { row.bidBps = bps; row.bidPx = px; row.gasBid = gas; }
        ctx.swap?.({
          market: l.m.market, sizeUsd: l.size, side: l.side, quotedOut: best.out,
          leg: {
            kind: 'call', tokenIn: l.tin.addr, tokenOut: l.tout.addr, amountIn: l.amountIn,
            fund: ROUTER, approve: true, target: ROUTER,
            data: encodeFunctionData({ abi: routerAbi, functionName: 'exactInputSingle', args: [{
              pool: best.pool.pool, tokenIn: l.tin.addr, tokenOut: l.tout.addr, zeroForOne: dir(l, best.pool), amountIn: l.amountIn,
              amountOutMinimum: 0n, recipient: SWAP_EXECUTOR, deadline: 2n ** 255n, priceLimitX64: noLimit(dir(l, best.pool)), extensionData: '0x',
            }] }),
          },
        });
      }
      const rows = [...rowByKey.values()];
      for (const row of rows) {
        if (row.bidPx > 0 && row.askPx > 0) row.spreadBps = row.askBps - row.bidBps;
        else row.oneSided = true;
      }
      return rows.filter((r) => r.bidPx > 0 || r.askPx > 0);
    },
  };
}
