import type { ChainId } from '@shared';
import { fetchJson, isFailure, sharesFromPlan, type AggregatorRoute, type AggregatorSource, type PlanStep, type RouteFailure, type RouteRequest } from './source.js';

/**
 * Jupiter (Solana) as an AGGREGATOR: one unrestricted quote per leg — the
 * route a trader actually gets, across pools and propAMMs alike. This replaces
 * the per-exchange Solana venues (venues/jupiter.ts + orca-jup.ts …), which
 * asked Jupiter to route through ONE exchange at a time: nobody trades that
 * way, and seven venues × sizes × sides did not fit the free tier's budget.
 *
 *   GET /swap/v1/quote?inputMint&outputMint&amount&slippageBps
 *     → { outAmount, contextSlot, routePlan[{ swapInfo{label, inputMint,
 *         outputMint, inAmount, outAmount}, percent }] }
 *
 * Hosts: `api.jup.ag` with JUPITER_API_KEY (x-api-key), else the keyless
 * `lite-api.jup.ag` at about one request a second. A key the keyed host
 * rejects (401/403) drops this source to the lite host for the rest of the
 * run — a bad key must degrade the venue, not darken it.
 *
 * Jupiter's quote carries no gas figure: a Solana swap pays the signature fee
 * plus a priority fee, which the tick adds as a flat per-swap cost.
 */

const API_KEY = process.env.JUPITER_API_KEY ?? '';
let keyed = !!API_KEY;
const base = (): string => process.env.JUPITER_BASE_URL ?? (keyed ? 'https://api.jup.ag' : 'https://lite-api.jup.ag');

const CHAINS: Partial<Record<ChainId, string>> = { solana: 'solana' };
const rawInt = (v: unknown): bigint | null => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null);

async function quote(req: RouteRequest): Promise<{ body: any } | RouteFailure> {
  const url = new URL('/swap/v1/quote', base());
  url.searchParams.set('inputMint', req.tokenIn);
  url.searchParams.set('outputMint', req.tokenOut);
  url.searchParams.set('amount', req.amountIn.toString());
  // wide: the quote is read for its outAmount, not held to a min-out
  url.searchParams.set('slippageBps', '500');
  return fetchJson(url, { headers: keyed ? { 'x-api-key': API_KEY } : {} }, 'Jupiter');
}

export const jupiter: AggregatorSource = {
  id: 'jupiter',
  name: 'Jupiter',
  color: { light: '#0D9488', dark: '#2DD4BF' },
  chains: CHAINS,
  get minSpacingMs() { return keyed ? 250 : 1100; },
  // moot on Solana: the EVM verifier does not apply (see engine.ts)
  txReturnsAmountOut: false,
  unavailable: () => null,

  async route(req: RouteRequest): Promise<AggregatorRoute | RouteFailure> {
    if (!CHAINS[req.chain]) return { failure: `Jupiter does not cover ${req.chain}` };
    let res = await quote(req);
    if (isFailure(res) && keyed && /rejected the API key/.test(res.failure)) {
      keyed = false; // fall back to the lite host, and stay there
      res = await quote(req);
    }
    if (isFailure(res)) return res;
    const b = res.body;
    const amountOut = rawInt(b?.outAmount);
    if (amountOut === null || amountOut <= 0n) {
      return { failure: `Jupiter: ${typeof b?.error === 'string' ? b.error : 'no route'}` };
    }
    const steps: PlanStep[] = (Array.isArray(b.routePlan) ? b.routePlan : []).map((s: any) => ({
      venue: String(s?.swapInfo?.label ?? '?'),
      inputMint: String(s?.swapInfo?.inputMint ?? ''), outputMint: String(s?.swapInfo?.outputMint ?? ''),
      inAmount: String(s?.swapInfo?.inAmount ?? ''), outAmount: String(s?.swapInfo?.outAmount ?? ''),
    }));
    return { amountOut, shares: sharesFromPlan(steps, req.tokenIn, req.amountIn) };
  },
};
