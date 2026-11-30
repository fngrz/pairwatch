import type { ChainId } from '@shared';
import { fetchJson, isFailure, sharesFromPlan, type AggregatorRoute, type AggregatorSource, type PlanStep, type RouteFailure, type RouteRequest } from './source.js';

/**
 * DFlow (Solana) — a second Solana aggregator beside Jupiter, so the chain's
 * "what a trader gets" row does not rest on one router.
 *
 *   GET /quote?inputMint&outputMint&amount&slippageBps
 *     → { outAmount, contextSlot, routePlan[{ venue, inputMint, outputMint,
 *         inAmount, outAmount }] }
 *
 * Hosts (probed 2026-11-30): the production host `quote-api.dflow.net`
 * answers 403 without a key; `dev-quote-api.dflow.net` answers the same
 * request keyless. With DFLOW_API_KEY the production host is used (x-api-key);
 * without one, the dev host — DFlow's own developer endpoint, so its
 * availability and rate limit are theirs to change.
 */

const API_KEY = process.env.DFLOW_API_KEY ?? '';
const BASE = process.env.DFLOW_BASE_URL ?? (API_KEY ? 'https://quote-api.dflow.net' : 'https://dev-quote-api.dflow.net');

const CHAINS: Partial<Record<ChainId, string>> = { solana: 'solana' };
const rawInt = (v: unknown): bigint | null => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null);

export const dflow: AggregatorSource = {
  id: 'dflow',
  name: 'DFlow',
  color: { light: '#7C3AED', dark: '#A78BFA' },
  chains: CHAINS,
  // limit unpublished for the keyless host: pace at 2 calls/s
  minSpacingMs: 500,
  txReturnsAmountOut: false,
  unavailable: () => null,

  async route(req: RouteRequest): Promise<AggregatorRoute | RouteFailure> {
    if (!CHAINS[req.chain]) return { failure: `DFlow does not cover ${req.chain}` };
    const url = new URL('/quote', BASE);
    url.searchParams.set('inputMint', req.tokenIn);
    url.searchParams.set('outputMint', req.tokenOut);
    url.searchParams.set('amount', req.amountIn.toString());
    url.searchParams.set('slippageBps', '500');
    const res = await fetchJson(url, { headers: API_KEY ? { 'x-api-key': API_KEY } : {} }, 'DFlow');
    if (isFailure(res)) return res;
    const b = res.body;
    const amountOut = rawInt(b?.outAmount);
    if (amountOut === null || amountOut <= 0n) {
      return { failure: `DFlow: ${typeof b?.msg === 'string' ? b.msg : typeof b?.error === 'string' ? b.error : 'no route'}` };
    }
    const steps: PlanStep[] = (Array.isArray(b.routePlan) ? b.routePlan : []).map((s: any) => ({
      venue: String(s?.venue ?? '?'),
      inputMint: String(s?.inputMint ?? ''), outputMint: String(s?.outputMint ?? ''),
      inAmount: String(s?.inAmount ?? ''), outAmount: String(s?.outAmount ?? ''),
    }));
    return { amountOut, shares: sharesFromPlan(steps, req.tokenIn, req.amountIn) };
  },
};
