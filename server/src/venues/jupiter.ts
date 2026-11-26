import type { QuoteRow, VenueMeta } from '@shared';
import type { VenueAdapter, AdapterContext } from './adapter.js';
import { createFidelityLedger, divergenceBps, type FidelityLedger, type FidelitySample } from './verify.js';
import { findSolanaTaker, simulateSolanaSwap } from './verify-solana.js';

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
 *
 * QUOTE FIDELITY: an API quote is a promise, not a simulation — the one venue
 * class where "quoted" and "fillable" can drift apart. On a slow cadence
 * (VERIFY_INTERVAL_MS) each venue's freshest largest-size quotes are rebuilt
 * into real swap transactions (/swap/v1/swap) and SIMULATED on-chain
 * (verify-solana.ts); the realized-vs-quoted divergence lands on the venue's
 * rows as `verifyBps` and threshold crossings raise notes (verify.ts).
 */

/** keyed = api.jup.ag (paid tiers); keyless = lite-api.jup.ag. Both overridable. */
let apiKey = process.env.JUPITER_API_KEY ?? '';
const baseUrl = (): string => process.env.JUPITER_BASE_URL ?? (apiKey ? 'https://api.jup.ag' : 'https://lite-api.jup.ag');
/** set when the keyed host refused JUPITER_API_KEY (401/403). The client then
 *  DROPS the key and carries on against the keyless host — slower, but a
 *  rejected key must not take seven venues dark — and the first adapter to
 *  notice puts it on the record. */
let keyRejected: string | null = null;
let keyRejectionNoted = false;
/** why the most recent quote call produced nothing, when the cause was the API
 *  rather than routing (HTTP status / network). null = it simply had no route.
 *  The queue is serial, so a caller reading this right after its own await
 *  sees its own call's reason. */
let lastFailure: string | null = null;

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** minimum spacing between Jupiter calls, globally. The keyless lite tier
 *  rate-limits around 1 req/s per IP; keyed plans start at ~10 req/s. */
const minSpacingMs = (): number => (apiKey ? 120 : 1100);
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
    const wait = Math.max(lastCallAt + minSpacingMs(), pausedUntil) - Date.now();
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
  /** the full quote body, verbatim — /swap/v1/swap consumes it to build the
   *  executable transaction (the fidelity-verification path). */
  raw: unknown;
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
  lastFailure = null;
  const url = new URL('/swap/v1/quote', baseUrl());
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
      headers: apiKey ? { 'x-api-key': apiKey } : undefined,
    });
  } catch (e) {
    lastFailure = `Jupiter quote API unreachable (${e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network error'})`;
    return null;
  }
  if ((res.status === 401 || res.status === 403) && apiKey) {
    keyRejected = `Jupiter rejected JUPITER_API_KEY (HTTP ${res.status}) — quoting through the keyless lite tier instead (~1 request/s)`;
    apiKey = '';
    return fetchQuote(p, retried); // same leg, keyless host
  }
  if (res.status === 429) {
    pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS; // global: the cap is per-IP
    if (retried) return null;
    await sleep(RATE_LIMIT_PAUSE_MS);
    return fetchQuote(p, true);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  // a 400 NO_ROUTES_FOUND is routing, not an API failure — it keeps the
  // generic "no route" reason; any other non-2xx is the API's doing.
  if (!res.ok) {
    if ((body as { errorCode?: unknown })?.errorCode !== 'NO_ROUTES_FOUND') lastFailure = `Jupiter quote API returned HTTP ${res.status}`;
    return null;
  }
  // error payloads ({ error, errorCode: 'NO_ROUTES_FOUND' }) carry no outAmount
  const out = (body as { outAmount?: unknown })?.outAmount;
  if (typeof out !== 'string' || !/^\d+$/.test(out)) return null;
  const outAmount = BigInt(out);
  return outAmount > 0n ? { outAmount, raw: body } : null;
}

/**
 * Build the executable swap transaction (base64) for a quote — the fidelity
 * verifier's input. Runs through the same queue: builds spend the same per-key
 * budget as quotes, and the verification cadence (10 min default) keeps them a
 * rounding error next to the quote rotation.
 */
export function jupiterBuildSwap(quoteRaw: unknown, userPublicKey: string, wrapAndUnwrapSol: boolean): Promise<string | null> {
  return enqueue(() => buildSwap(quoteRaw, userPublicKey, wrapAndUnwrapSol, /* retried */ false));
}

async function buildSwap(quoteRaw: unknown, userPublicKey: string, wrapAndUnwrapSol: boolean, retried: boolean): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(new URL('/swap/v1/swap', baseUrl()), {
      method: 'POST',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'content-type': 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) },
      body: JSON.stringify({ quoteResponse: quoteRaw, userPublicKey, wrapAndUnwrapSol }),
    });
  } catch {
    return null;
  }
  if (res.status === 429) {
    pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS; // global: the cap is per-IP
    if (retried) return null;
    await sleep(RATE_LIMIT_PAUSE_MS);
    return buildSwap(quoteRaw, userPublicKey, wrapAndUnwrapSol, true);
  }
  if (!res.ok) return null;
  try {
    const body = (await res.json()) as { swapTransaction?: unknown };
    return typeof body.swapTransaction === 'string' ? body.swapTransaction : null;
  } catch {
    return null;
  }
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
/** one size's legs, plus why a leg is missing when the API (not routing) is to blame. */
interface Slot { ask?: CachedLeg; bid?: CachedLeg; askWhy?: string; bidWhy?: string }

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

  const cache = new Map<number, Slot>();
  /** the rotation in flight, if any — shared so a snapshot tick can await it. */
  let inflight: Promise<void> | undefined;
  const startRefresh = (ctx: AdapterContext, sizesUsd: readonly number[]): Promise<void> =>
    (inflight ??= refresh(ctx, sizesUsd)
      .catch(() => undefined) // a failed rotation just leaves the cache to age
      .finally(() => { inflight = undefined; }));
  let ledger: FidelityLedger | undefined;
  let lastVerifyAt = 0;
  let verifyUnavailableNoted = false;

  /** one full pass over sizes × sides through the shared queue — the slow part,
   *  deliberately detached from the poll tick. */
  async function refresh(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<void> {
    // the fidelity pass re-executes the LARGEST size's quotes as transactions —
    // depth honesty is where an optimistic engine hurts most.
    let vSize = 0;
    let vBuy: JupiterQuoteResult | undefined, vSell: JupiterQuoteResult | undefined;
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
      slot.askWhy = buy ? undefined : lastFailure ?? undefined;
      // SELL base: exact-in the base leg (raw lamports, 9 decimals)
      const solIn = ctx.pricer.tokenForUsd('WSOL', size);
      let sell: JupiterQuoteResult | null = null;
      if (solIn > 0) {
        sell = await jupiterQuote({
          inputMint: WSOL_MINT,
          outputMint: USDC_MINT,
          amount: BigInt(Math.round(solIn * 1e9)),
          dexes: opts.dexLabel,
        });
        if (sell) slot.bid = { px: (Number(sell.outAmount) / 1e6) / solIn, ts: Date.now() };
        slot.bidWhy = sell ? undefined : lastFailure ?? undefined;
      }
      cache.set(size, slot);
      if ((buy || sell) && size > vSize) { vSize = size; vBuy = buy ?? undefined; vSell = sell ?? undefined; }
    }

    const iv = ctx.config.verifyIntervalMs;
    if (iv > 0 && vSize > 0 && Date.now() - lastVerifyAt >= iv) {
      lastVerifyAt = Date.now();
      await verify(ctx, vSize, vBuy, vSell).catch(() => undefined); // legs above are already cached — a failed pass just skips this round's sample
    }
  }

  /** re-execute the freshly-quoted legs as real swap transactions (simulated)
   *  and record how far the fills land from the quotes. */
  async function verify(ctx: AdapterContext, sizeUsd: number, buy?: JupiterQuoteResult, sell?: JupiterQuoteResult): Promise<void> {
    const conn = ctx.solana;
    if (!conn) return;
    ledger ??= createFidelityLedger(opts.name, ctx.config.verifyWarnBps);
    const solNeeded = ctx.pricer.tokenForUsd('WSOL', sizeUsd);
    const taker = await findSolanaTaker(conn, BigInt(Math.ceil(solNeeded * 1.1 * 1e9)), BigInt(Math.round(sizeUsd * 1e6)));
    if (!taker) {
      if (!verifyUnavailableNoted) {
        verifyUnavailableNoted = true;
        ctx.note('venue.verify.unavailable', `${opts.name}: quote-fidelity verification off — no impersonatable funded wallet found (set VERIFY_TAKER_SOLANA)`);
      }
      return;
    }
    const legs = [
      // buy delivers WSOL to the taker's ATA (no unwrap — the ATA transfer is
      // what the parser measures); sell wraps the taker's native SOL in-tx.
      { side: 'buy' as const, q: buy, outMint: WSOL_MINT, wrap: false },
      { side: 'sell' as const, q: sell, outMint: USDC_MINT, wrap: true },
    ];
    const samples: FidelitySample[] = [];
    for (const leg of legs) {
      if (!leg.q) continue;
      const b64 = await jupiterBuildSwap(leg.q.raw, taker, leg.wrap);
      if (!b64) { samples.push({ market: MARKET, sizeUsd, side: leg.side, failure: 'swap build unavailable' }); continue; }
      const sim = await simulateSolanaSwap(conn, b64, taker, leg.outMint);
      samples.push('out' in sim
        ? { market: MARKET, sizeUsd, side: leg.side, bps: divergenceBps(leg.q.outAmount, sim.out) }
        : { market: MARKET, sizeUsd, side: leg.side, failure: sim.failure });
    }
    ledger.record(ctx, samples);
  }

  return {
    chain: 'solana',
    method: 'api_quote',
    venues: () => [meta],

    // Jupiter does its own pool discovery — the label filter IS the venue.
    async discover(): Promise<void> {},

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const mid = ctx.pricer.pairMid(MARKET);
      if (mid <= 0) return []; // reference not warm — no comparable row

      // a snapshot tick calls quote() ONCE, so it waits for the rotation; the
      // 5s poll never does (it serves the cache and refreshes behind it).
      if (ctx.snapshot) await startRefresh(ctx, sizesUsd);
      else void startRefresh(ctx, sizesUsd);

      if (keyRejected && !keyRejectionNoted) {
        keyRejectionNoted = true;
        ctx.note('venue.api.degraded', keyRejected);
      }

      const now = Date.now();
      const rows: QuoteRow[] = [];
      for (const size of sizesUsd) {
        const slot: Slot = cache.get(size) ?? {};
        /** a cached leg as a usable (px, bps), or null with the reason recorded. */
        const use = (side: 'buy' | 'sell', leg?: CachedLeg, why?: string): { px: number; bps: number; ts: number } | null => {
          if (!leg || now - leg.ts > LEG_TTL_MS) {
            ctx.miss?.({ market: MARKET, sizeUsd: size, side, status: 'no_quote', reason: why ?? `Jupiter finds no direct route through ${opts.name} at this size` });
            return null;
          }
          const bps = (leg.px / mid - 1) * 1e4;
          if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) {
            ctx.miss?.({ market: MARKET, sizeUsd: size, side, status: 'out_of_band', px: leg.px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
            return null;
          }
          return { px: leg.px, bps, ts: leg.ts };
        };
        const ask = use('buy', slot.ask, slot.askWhy), bid = use('sell', slot.bid, slot.bidWhy);
        const askPx = ask?.px ?? 0, askBps = ask?.bps ?? 0, bidPx = bid?.px ?? 0, bidBps = bid?.bps ?? 0;
        // the OLDER leg is the row's honesty
        const legTs = ask && bid ? Math.min(ask.ts, bid.ts) : (ask ?? bid)?.ts ?? 0;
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
      ledger?.stamp(rows);
      return rows;
    },
  };
}
