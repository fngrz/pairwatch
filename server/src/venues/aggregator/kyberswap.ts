import type { ChainId, RouteShare } from '@shared';
import { KYBERSWAP_PROPAMMS, NEVER_ROUTE } from './propamm.js';
import { threeSizes } from './source.js';
import { fetchJson, isFailure, mergeShares, type AggregatorRoute, type AggregatorSource, type BuiltTx, type Hex, type RouteFailure, type RouteRequest } from './source.js';

/**
 * KyberSwap Aggregator (docs.kyberswap.com → Aggregator API). Public, no key;
 * `x-client-id` identifies the caller.
 *
 *   GET  /{chain}/api/v1/routes?tokenIn&tokenOut&amountIn      → data.routeSummary
 *   POST /{chain}/api/v1/route/build {routeSummary, sender, recipient, slippageTolerance}
 *                                                              → data.{data, routerAddress}
 *
 * `routeSummary.route` is a list of PATHS, each a list of hops; a hop names the
 * `exchange` it trades on and the `swapAmount` it carries. A path's share of
 * the trade is its first hop's swapAmount over the total input. Kyber's
 * exchange names are kept as given ('kipseli-prop', 'pmm-13/pancake-v3', …):
 * they are what tells a propAMM from a pool, and mapping them to display names
 * here would be a guess.
 */

const BASE = process.env.KYBERSWAP_BASE_URL ?? 'https://aggregator-api.kyberswap.com';
const HEADERS = { 'x-client-id': process.env.KYBERSWAP_CLIENT_ID ?? 'pairwatch' };

const CHAINS: Partial<Record<ChainId, string>> = { arbitrum: 'arbitrum', base: 'base', bsc: 'bsc', robinhood: 'robinhood' };

const rawInt = (v: unknown): bigint | null => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null);

/** Kyber answers HTTP 200/4xx with `{ code, message }`; code 0 is success. */
function apiError(body: any): RouteFailure | null {
  if (body?.code === 0) return null;
  const msg = typeof body?.message === 'string' ? body.message : 'no route';
  return { failure: `KyberSwap: ${msg}` };
}

export const kyberswap: AggregatorSource = {
  id: 'kyberswap',
  name: 'KyberSwap',
  color: { light: '#0F766E', dark: '#31CB9E' },
  chains: CHAINS,
  // keyless: the published limit is per client id and generous, but unknown to
  // us exactly — four chains share this one queue. ~4 calls/s drew HTTP 429s on
  // the first live snapshot (3 of 128 legs lost), so pace at 2.5 calls/s.
  minSpacingMs: 400,
  txReturnsAmountOut: true, // MetaAggregationRouterV2.swap → (returnAmount, gasUsed)
  unavailable: () => null,
  propAmms: KYBERSWAP_PROPAMMS,
  // each simulation costs a build call through the same paced queue; every
  // size would double a pass that already runs close to the tick's limit when
  // the API rate-limits the server (seen on the hosted deployment 2026-12-10)
  verifySizes: threeSizes,
  neverRoute: NEVER_ROUTE.kyberswap,

  async route(req: RouteRequest): Promise<AggregatorRoute | RouteFailure> {
    const slug = CHAINS[req.chain];
    if (!slug) return { failure: `KyberSwap does not cover ${req.chain}` };
    const url = new URL(`/${slug}/api/v1/routes`, BASE);
    url.searchParams.set('tokenIn', req.tokenIn);
    url.searchParams.set('tokenOut', req.tokenOut);
    url.searchParams.set('amountIn', req.amountIn.toString());
    if (req.exclude?.length) url.searchParams.set('excludedSources', req.exclude.join(','));
    const res = await fetchJson(url, { headers: HEADERS }, 'KyberSwap');
    if (isFailure(res)) {
      // a 4xx carrying Kyber's own error body is "no route", not an outage
      return res;
    }
    const err = apiError(res.body);
    if (err) return err;
    const summary = res.body?.data?.routeSummary;
    const amountOut = rawInt(summary?.amountOut);
    if (!summary || amountOut === null || amountOut <= 0n) return { failure: 'KyberSwap returned no route' };

    const total = Number(req.amountIn);
    const parts: RouteShare[] = [];
    for (const path of Array.isArray(summary.route) ? summary.route : []) {
      if (!Array.isArray(path) || !path.length) continue;
      const first = rawInt(path[0]?.swapAmount);
      if (first === null || total <= 0) continue;
      // a multi-hop path is named by every venue it crosses, in order
      const venue = [...new Set(path.map((h: any) => String(h?.exchange ?? '?')))].join(' → ');
      parts.push({ venue, share: Number(first) / total });
    }
    const gas = Number(summary.gas);
    return {
      amountOut, shares: mergeShares(parts), handle: summary,
      ...(Number.isFinite(gas) && gas > 0 ? { gas } : {}),
    };
  },

  async build(req: RouteRequest, route: AggregatorRoute): Promise<BuiltTx | RouteFailure> {
    const slug = CHAINS[req.chain];
    if (!slug || !route.handle) return { failure: 'KyberSwap: nothing to build' };
    const res = await fetchJson(new URL(`/${slug}/api/v1/route/build`, BASE), {
      method: 'POST',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      // a wide tolerance: the simulation measures what comes out, it must not
      // revert on the min-out guard a real trader would set
      body: JSON.stringify({ routeSummary: route.handle, sender: req.taker, recipient: req.taker, slippageTolerance: 500 }),
    }, 'KyberSwap');
    if (isFailure(res)) return res;
    const err = apiError(res.body);
    if (err) return err;
    const d = res.body?.data;
    if (typeof d?.data !== 'string' || typeof d?.routerAddress !== 'string') return { failure: 'KyberSwap build returned no transaction' };
    const to = d.routerAddress as Hex;
    return { to, data: d.data as Hex, value: rawInt(d.transactionValue) ?? 0n, spender: to };
  },
};
