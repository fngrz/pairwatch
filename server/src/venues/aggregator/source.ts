import type { ChainId, RouteShare } from '@shared';
import type { PropAmmSet } from './propamm.js';

/**
 * An aggregator SOURCE — the only part that knows one aggregator's HTTP API.
 * Everything a source does not need to know (pairs, sizes, sides, pacing,
 * caching, price maths, the sanity band, verification by simulation) lives in
 * engine.ts, which turns a source into one venue per chain.
 *
 * To add an aggregator: one file implementing this interface, and one line per
 * chain in venues/registry.ts.
 */

export type Hex = `0x${string}`;

export interface RouteRequest {
  chain: ChainId;
  /** token addresses in the chain's own form: 0x-hex on EVM, a base58 mint on Solana. */
  tokenIn: string;
  tokenOut: string;
  /** raw units of tokenIn. */
  amountIn: bigint;
  /** the address the route is quoted (and, for build, executed) for. */
  taker: string;
  /** liquidity sources the route must not use, in the aggregator's own names
   *  (the propAMM comparison: propamm.ts). */
  exclude?: readonly string[];
}

/** What an aggregator answered for one leg. */
export interface AggregatorRoute {
  /** raw units of tokenOut, fees and route included. */
  amountOut: bigint;
  /** the aggregator's own gas estimate for the whole route, in gas units. */
  gas?: number;
  /** where the input went: one entry per path, shares summing to ~1. */
  shares: RouteShare[];
  /** whatever the source needs back to build the transaction (its own shape). */
  handle?: unknown;
  /** set when the quote already carries the executable transaction. */
  tx?: BuiltTx;
}

/** The executable swap transaction for a route. */
export interface BuiltTx {
  to: Hex;
  data: Hex;
  value: bigint;
  /** who pulls the sell token (the allowance target) — usually `to`. */
  spender: Hex;
}

/** A leg that produced no route, and why. `rateLimited` pauses the queue. */
export interface RouteFailure { failure: string; rateLimited?: boolean }

/** a Solana swap transaction, base64, as the aggregator's API builds it. */
export interface BuiltSolanaTx { txBase64: string }

export interface AggregatorSource {
  /** lowercase kebab-case; a venue id is `${id}-${chain}`. */
  readonly id: string;
  readonly name: string;
  readonly color: { light: string; dark: string };
  /** chains this aggregator covers → the chain's name in ITS API. */
  readonly chains: Partial<Record<ChainId, string>>;
  /** minimum gap between two calls to this aggregator, across every chain
   *  (read on every call: a source may slow down when it falls back to a free tier). */
  readonly minSpacingMs: number;
  /** true when the swap transaction RETURNS the amount received as its first
   *  word (KyberSwap's router does). The simulation reads the fill from the
   *  return data, so a source without it cannot be verified yet — the engine
   *  says so once instead of reporting a decode failure as a broken quote. */
  readonly txReturnsAmountOut: boolean;
  /** why the source cannot be used at all (a missing API key), else null. */
  unavailable(): string | null;
  route(req: RouteRequest): Promise<AggregatorRoute | RouteFailure>;
  /** the executable transaction for a route this source returned — used to
   *  verify the quote by simulation. Omit when `route()` already returns `tx`. */
  build?(req: RouteRequest, route: AggregatorRoute): Promise<BuiltTx | RouteFailure>;
  /** Solana: the swap transaction for a route, for `taker` (a funded wallet
   *  the simulation impersonates). `wrapSol` = the input is native SOL. */
  buildSolana?(route: AggregatorRoute, taker: string, wrapSol: boolean): Promise<BuiltSolanaTx | RouteFailure>;
  /** true when simulating a leg costs no extra API call (the quote already
   *  carries its transaction). Only then is the baseline quote simulated too
   *  and the measured gas used on the rows — otherwise the two sides of the
   *  propAMM comparison would carry gas from different methods. */
  readonly simulatesForFree?: boolean;
  /** the sizes whose legs are simulated, when simulating every one would not
   *  fit the API's rate limit (each costs a build call). Default: all. */
  verifySizes?(sizesUsd: readonly number[]): readonly number[];
  /** sources left out of EVERY quote, in the aggregator's own names (propamm.ts: NEVER_ROUTE). */
  readonly neverRoute?: readonly string[];
  /** which of this aggregator's sources are propAMMs. When set, every leg
   *  that used one is quoted a second time without them (a baseline venue). */
  readonly propAmms?: PropAmmSet;
}

/** the smallest, a middle and the largest size — for a source that cannot afford to simulate every one. */
export const threeSizes = (sizes: readonly number[]): readonly number[] =>
  (sizes.length <= 3 ? sizes : [Math.min(...sizes), [...sizes].sort((a, b) => a - b)[sizes.length >> 1], Math.max(...sizes)]);

export const isFailure = <T extends object>(r: T | RouteFailure): r is RouteFailure => 'failure' in r;

/** fold per-path entries into one share per distinct label, largest first. */
export function mergeShares(parts: readonly RouteShare[]): RouteShare[] {
  const by = new Map<string, number>();
  let total = 0;
  for (const p of parts) {
    if (!(p.share > 0)) continue;
    by.set(p.venue, (by.get(p.venue) ?? 0) + p.share);
    total += p.share;
  }
  if (total <= 0) return [];
  return [...by.entries()]
    .map(([venue, share]) => ({ venue, share: Math.round((share / total) * 1e4) / 1e4 }))
    .sort((a, b) => b.share - a.share);
}

/** One step of a Jupiter-shaped route plan (Jupiter and DFlow both return
 *  this: a flat list of swaps, each naming its venue and its mints/amounts). */
export interface PlanStep { venue: string; inputMint: string; outputMint: string; inAmount: string; outAmount: string }

/**
 * Per-path shares from a flat route plan. A PATH starts at a step that spends
 * the trade's input token; its share is that step's inAmount over the total.
 * A step that spends exactly what a path's last step produced continues that
 * path (USDC → USD1 → SOL), and the path is named by every venue it crosses.
 */
export function sharesFromPlan(steps: readonly PlanStep[], inputMint: string, amountIn: bigint): RouteShare[] {
  const total = Number(amountIn);
  if (!(total > 0)) return [];
  const used = new Set<number>();
  const parts: RouteShare[] = [];
  steps.forEach((head, i) => {
    if (head.inputMint !== inputMint) return;
    used.add(i);
    const names = [head.venue];
    let tail = head;
    for (;;) {
      const next = steps.findIndex((s, j) => !used.has(j) && s.inputMint === tail.outputMint && s.inAmount === tail.outAmount);
      if (next < 0) break;
      used.add(next);
      tail = steps[next];
      if (names[names.length - 1] !== tail.venue) names.push(tail.venue);
    }
    parts.push({ venue: names.join(' → '), share: Number(head.inAmount) / total });
  });
  return mergeShares(parts);
}

/** shared fetch wrapper: a timeout, and the failure spelled out. */
export async function fetchJson(url: string | URL, init: RequestInit & { timeoutMs?: number }, label: string): Promise<{ body: any } | RouteFailure> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 8000) });
  } catch (e) {
    return { failure: `${label} API unreachable (${e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network error'})` };
  }
  if (res.status === 429) return { failure: `${label} API rate limit reached (HTTP 429)`, rateLimited: true };
  let body: any;
  try { body = await res.json(); } catch { body = undefined; }
  if (!res.ok) {
    const why = typeof body?.message === 'string' ? body.message : typeof body?.reason === 'string' ? body.reason : '';
    return { failure: res.status === 401 || res.status === 403 ? `${label} rejected the API key (HTTP ${res.status})` : `${label} API returned HTTP ${res.status}${why ? ` — ${why}` : ''}` };
  }
  return { body };
}
