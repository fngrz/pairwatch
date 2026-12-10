import { CHAINS as CHAIN_SPECS, type ChainId, type RouteShare } from '@shared';
import { NEVER_ROUTE, ZEROEX_PROPAMMS } from './propamm.js';
import { fetchJson, isFailure, mergeShares, type AggregatorRoute, type AggregatorSource, type Hex, type RouteFailure, type RouteRequest } from './source.js';

/**
 * 0x Swap API v2 (0x.org/docs → Swap API, AllowanceHolder flow). KEY-GATED:
 * `ZEROEX_API_KEY`; without one the venue says so once and produces no rows.
 *
 *   GET /swap/allowance-holder/quote?chainId&sellToken&buyToken&sellAmount&taker
 *     headers: 0x-api-key, 0x-version: v2
 *     → { buyAmount, liquidityAvailable, route.fills[{source, proportionBps}],
 *         transaction{to, data, value, gas}, issues.allowance.spender }
 *
 * One call returns both the price and the executable transaction, so there is
 * no separate build step.
 *
 * Exercised against the live API on 2026-11-26 (Arbitrum, Base, BSC). Two
 * things that run showed: `taker` must be a plausible user address (the usual
 * 0x…dEaD placeholder is rejected), and the free tier took a 0.15% volume fee
 * (`fees.zeroExFee`) out of `buyAmount`. From 2026-12-03 the response reports
 * no fee (`zeroExFee: null`) and the quotes no longer sit ~15 bps worse.
 */

const BASE = process.env.ZEROEX_BASE_URL ?? 'https://api.0x.org';
const API_KEY = process.env.ZEROEX_API_KEY ?? '';

/** 0x addresses chains by EVM chain id. Robinhood Chain is not listed by 0x. */
const COVERED: ChainId[] = ['arbitrum', 'base', 'bsc'];
const CHAINS: Partial<Record<ChainId, string>> = Object.fromEntries(
  COVERED.map((c) => [c, String(CHAIN_SPECS[c].evmId)]),
);

const rawInt = (v: unknown): bigint | null => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null);

export const zeroex: AggregatorSource = {
  id: 'zeroex',
  name: '0x',
  color: { light: '#4B5563', dark: '#D1D5DB' },
  chains: CHAINS,
  // free-tier keys carry a per-second budget; ~3 calls/s across all chains
  minSpacingMs: 350,
  // AllowanceHolder.exec returns the inner call's bytes, not an amount — the
  // simulation reads the fill as a balance change instead.
  txReturnsAmountOut: false,
  propAmms: ZEROEX_PROPAMMS,
  neverRoute: NEVER_ROUTE.zeroex,
  simulatesForFree: true, // the quote carries the transaction
  unavailable: () => (API_KEY ? null : 'ZEROEX_API_KEY not set — the 0x Swap API is key-gated'),

  async route(req: RouteRequest): Promise<AggregatorRoute | RouteFailure> {
    const chainId = CHAINS[req.chain];
    if (!chainId) return { failure: `0x does not cover ${req.chain}` };
    const url = new URL('/swap/allowance-holder/quote', BASE);
    url.searchParams.set('chainId', chainId);
    url.searchParams.set('sellToken', req.tokenIn);
    url.searchParams.set('buyToken', req.tokenOut);
    url.searchParams.set('sellAmount', req.amountIn.toString());
    url.searchParams.set('taker', req.taker);
    url.searchParams.set('slippageBps', '500');
    if (req.exclude?.length) url.searchParams.set('excludedSources', req.exclude.join(','));
    const res = await fetchJson(url, { headers: { '0x-api-key': API_KEY, '0x-version': 'v2' } }, '0x');
    if (isFailure(res)) return res;
    const b = res.body;
    if (b?.liquidityAvailable === false) return { failure: '0x: no liquidity for this size' };
    const amountOut = rawInt(b?.buyAmount);
    if (amountOut === null || amountOut <= 0n) return { failure: '0x returned no route' };

    const parts: RouteShare[] = (Array.isArray(b?.route?.fills) ? b.route.fills : []).map((f: any) => ({
      venue: String(f?.source ?? '?'), share: Number(f?.proportionBps) / 1e4,
    }));
    const tx = b?.transaction;
    const gas = Number(tx?.gas);
    const out: AggregatorRoute = { amountOut, shares: mergeShares(parts), ...(Number.isFinite(gas) && gas > 0 ? { gas } : {}) };
    if (typeof tx?.to === 'string' && typeof tx?.data === 'string') {
      const spender = typeof b?.issues?.allowance?.spender === 'string' ? b.issues.allowance.spender : tx.to;
      out.tx = { to: tx.to as Hex, data: tx.data as Hex, value: rawInt(tx.value) ?? 0n, spender: spender as Hex };
    }
    return out;
  },
};
