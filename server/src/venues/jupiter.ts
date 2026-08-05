import type { QuoteRow, VenueMeta } from '@shared';
import type { VenueAdapter, AdapterContext } from './adapter.js';

/**
 * Jupiter Quote API client + adapter factory — the shared plumbing for Solana
 * venues quoted THROUGH Jupiter rather than by on-chain simulation.
 *
 * Several Solana venues (the prop-AMMs especially — HumidiFi, SolFi, BisonFi,
 * Tessera) publish no open quoting interface: their programs are closed-source
 * and their pool state is opaque. Jupiter's quote API, filtered to a single
 * DEX label with `onlyDirectRoutes`, is the one uniform window into what each
 * venue would actually fill. The honesty caveat: a row here is JUPITER'S
 * ROUTING VIEW of the venue — fee-inclusive (the venue's own fee is in
 * `outAmount`) but excluding gas/priority fees, and only as fresh as Jupiter's
 * indexing of the venue. That is the same executable-price semantics as the
 * on-chain quoter adapters, just observed through an aggregator.
 *
 * RATE LIMITING is the reason this is one module, and it shapes the whole
 * design. The keyless lite tier allows roughly ONE request per second in
 * total, while the venues collectively want 4 sizes × 2 sides × N venues per
 * poll — far more than the budget. So Jupiter legs are fetched by a shared
 * BACKGROUND rotation (a module-level serial queue spacing all calls, plus a
 * global pause on any 429) and `quote()` serves the venue's CACHED legs
 * immediately: the core's 5s poll tick is never held hostage by an HTTP
 * queue, and a leg's row simply carries the timestamp of its last successful
 * fetch (stale legs age out instead of lying). With JUPITER_API_KEY set the
 * paid host is used and the spacing tightens accordingly.
 */

/** keyed = api.jup.ag (paid tiers); keyless = lite-api.jup.ag. Both overridable. */
const API_KEY = process.env.JUPITER_API_KEY ?? '';
const BASE_URL = process.env.JUPITER_BASE_URL ?? (API_KEY ? 'https://api.jup.ag' : 'https://lite-api.jup.ag');

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** minimum spacing between Jupiter calls, globally. The keyless lite tier
 *  rate-limits around 1 req/s per IP; keyed plans start at ~10 req/s. */
const MIN_SPACING_MS = API_KEY ? 120 : 1100;
/** a 429 pauses the WHOLE queue this long (the limit is per-IP, so per-queue),
 *  then the leg retries once — after that it's dropped until its next turn. */
const RATE_LIMIT_PAUSE_MS = 15_000;
const FETCH_TIMEOUT_MS = 5000;
/** a cached leg older than this no longer produces a row — at lite-tier pace a
 *  full rotation over every venue's legs takes ~1 min, so 3 min covers two
 *  missed rotations before a venue honestly goes dark. */
const LEG_TTL_MS = 180_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** the serial queue: every Jupiter call chains onto the tail, and each waits
 *  out the spacing (and any global 429 pause) before firing. */
let queueTail: Promise<unknown> = Promise.resolve();
let lastCallAt = 0;
let pausedUntil = 0;

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queueTail.then(async () => {
    const wait = Math.max(lastCallAt + MIN_SPACING_MS, pausedUntil) - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    return task();
  });
  queueTail = run.catch(() => undefined); // a failed call never wedges the queue
  return run;
}

export interface JupiterQuoteParams {
  inputMint: string;
  outputMint: string;
  /** exact-in amount in the input mint's RAW units. */
  amount: bigint;
  /** Jupiter DEX label filter (comma-separated; must match the API's labels —
   *  see /swap/v1/program-id-to-label, they are NOT always the brand name). */
  dexes: string;
}

export interface JupiterQuoteResult {
  /** raw units of the output mint, fee-inclusive. */
  outAmount: bigint;
}

/**
 * One exact-in quote through the shared queue. Every failure mode is "no
 * route" (null): the venue simply emits no row, and the core's outage
 * watchdog reports a venue that stays dark — there is no revert reason to dig
 * out of an HTTP API, so null is the whole story.
 */
export function jupiterQuote(params: JupiterQuoteParams): Promise<JupiterQuoteResult | null> {
  return enqueue(() => fetchQuote(params, /* retried */ false));
}

async function fetchQuote(p: JupiterQuoteParams, retried: boolean): Promise<JupiterQuoteResult | null> {
  const url = new URL('/swap/v1/quote', BASE_URL);
  url.searchParams.set('inputMint', p.inputMint);
  url.searchParams.set('outputMint', p.outputMint);
  url.searchParams.set('amount', p.amount.toString());
  url.searchParams.set('dexes', p.dexes);
  url.searchParams.set('onlyDirectRoutes', 'true');
  url.searchParams.set('slippageBps', '50');

  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: API_KEY ? { 'x-api-key': API_KEY } : undefined,
    });
  } catch {
    return null; // network error / timeout — no route this round
  }
  if (res.status === 429) {
    pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS; // global: the cap is per-IP
    if (retried) return null;
    await sleep(RATE_LIMIT_PAUSE_MS);
    return fetchQuote(p, true);
  }
  if (!res.ok) return null;

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  // error payloads ({ error, errorCode: 'NO_ROUTES_FOUND' }) carry no outAmount
  const out = (body as { outAmount?: unknown })?.outAmount;
  if (typeof out !== 'string' || !/^\d+$/.test(out)) return null;
  const outAmount = BigInt(out);
  return outAmount > 0n ? { outAmount } : null;
}

// ──────────────────────────────────────────────────────────────────────────
// Adapter factory — one Jupiter-quoted venue per DEX label
// ──────────────────────────────────────────────────────────────────────────

/** the one Solana market every Jupiter venue quotes (registered in @shared PAIRS). */
const MARKET = 'SOL/USDC';

/** per-side sanity band vs the pair reference — same rationale as uniswap-v3:
 *  a "quote" thousands of bps off mid is not a comparable execution. */
const PER_SIDE_BAND_BPS = 2000;

export interface JupiterVenueOpts {
  /** venue id (kebab-case, unique across the registry). */
  id: string;
  name: string;
  /** Jupiter's label for the venue — verify against /swap/v1/program-id-to-label. */
  dexLabel: string;
  kind: 'amm' | 'propamm';
  color: { light: string; dark: string };
  sinceUtc?: string;
}

/** one cached leg: the realized pair-terms price and when it was fetched. */
interface CachedLeg { px: number; ts: number }

/**
 * A full VenueAdapter that quotes one venue's SOL/USDC via Jupiter.
 *
 *  - buy = exact-in the quote leg (USDC in, SOL out → askPx = usdcIn/solOut);
 *    sell = exact-in the base leg (SOL in, USDC out → bidPx = usdcOut/solIn) —
 *    identical semantics to the on-chain quoter adapters.
 *  - quote() NEVER blocks on HTTP: it returns rows built from the leg cache
 *    (bps recomputed against the CURRENT reference mid, so a cached price
 *    stays honestly anchored) and kicks one background refresh if none is in
 *    flight. Legs older than LEG_TTL_MS age out; a venue whose legs all age
 *    out goes dark and the core's outage watchdog says so.
 *  - feeBps is 0: the venue's fee is already inside `outAmount`, and Jupiter
 *    exposes no per-venue fee schedule to report separately.
 */
export function createJupiterVenueAdapter(opts: JupiterVenueOpts): VenueAdapter {
  const meta: VenueMeta = {
    id: opts.id,
    name: opts.name,
    color: opts.color,
    kind: opts.kind,
    role: 'venue',
    chain: 'solana',
    sinceUtc: opts.sinceUtc,
  };

  const cache = new Map<number, { ask?: CachedLeg; bid?: CachedLeg }>();
  let refreshing = false;

  /** one full pass over sizes × sides through the shared queue — the slow part,
   *  deliberately detached from the poll tick. */
  async function refresh(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<void> {
    for (const size of sizesUsd) {
      const slot = cache.get(size) ?? {};
      // BUY base: exact-in the quote leg (raw USDC, 6 decimals)
      const buy = await jupiterQuote({
        inputMint: USDC_MINT,
        outputMint: WSOL_MINT,
        amount: BigInt(Math.round(size * 1e6)),
        dexes: opts.dexLabel,
      });
      if (buy) slot.ask = { px: size / (Number(buy.outAmount) / 1e9), ts: Date.now() };
      // SELL base: exact-in the base leg (raw lamports, 9 decimals)
      const solIn = ctx.pricer.tokenForUsd('WSOL', size);
      if (solIn > 0) {
        const sell = await jupiterQuote({
          inputMint: WSOL_MINT,
          outputMint: USDC_MINT,
          amount: BigInt(Math.round(solIn * 1e9)),
          dexes: opts.dexLabel,
        });
        if (sell) slot.bid = { px: (Number(sell.outAmount) / 1e6) / solIn, ts: Date.now() };
      }
      cache.set(size, slot);
    }
  }

  return {
    chain: 'solana',
    venues: () => [meta],

    // Jupiter does its own pool discovery — the label filter IS the venue.
    async discover(): Promise<void> {},

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const mid = ctx.pricer.pairMid(MARKET);
      if (mid <= 0) return []; // reference not warm — no comparable row

      if (!refreshing) {
        refreshing = true;
        void refresh(ctx, sizesUsd)
          .catch(() => undefined) // a failed rotation just leaves the cache to age
          .finally(() => { refreshing = false; });
      }

      const now = Date.now();
      const rows: QuoteRow[] = [];
      for (const size of sizesUsd) {
        const slot = cache.get(size);
        if (!slot) continue;
        let askPx = 0, askBps = 0, bidPx = 0, bidBps = 0, legTs = 0;
        if (slot.ask && now - slot.ask.ts <= LEG_TTL_MS) {
          const bps = (slot.ask.px / mid - 1) * 1e4;
          if (Number.isFinite(bps) && Math.abs(bps) <= PER_SIDE_BAND_BPS) {
            askPx = slot.ask.px; askBps = bps; legTs = slot.ask.ts;
          }
        }
        if (slot.bid && now - slot.bid.ts <= LEG_TTL_MS) {
          const bps = (slot.bid.px / mid - 1) * 1e4;
          if (Number.isFinite(bps) && Math.abs(bps) <= PER_SIDE_BAND_BPS) {
            bidPx = slot.bid.px; bidBps = bps;
            legTs = legTs ? Math.min(legTs, slot.bid.ts) : slot.bid.ts; // the OLDER leg is the row's honesty
          }
        }
        if (askPx <= 0 && bidPx <= 0) continue; // no fresh leg at this size

        const row: QuoteRow = {
          venueId: meta.id, market: MARKET, sizeUsd: size,
          bidBps, askBps, bidPx, askPx,
          spreadBps: 0, filledFull: true, feeBps: 0, ts: legTs,
        };
        if (bidPx > 0 && askPx > 0) row.spreadBps = askBps - bidBps;
        else row.oneSided = true; // one leg unroutable/out-of-band — show the real side only
        rows.push(row);
      }
      return rows;
    },
  };
}
