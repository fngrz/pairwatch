import { PAIRS, TOKENS, tokenKeyForDisplay, type QuoteRow, type VenueMeta } from '@shared';
import type { VenueAdapter, AdapterContext } from './adapter.js';

/**
 * Rialto (Robinhood Chain) — quoted through its Swap API router.
 *
 * Rialto is an aggregating exchange: at request time its backend quotes every
 * candidate source (its own Rivo Altus propAMM, third-party propAMMs, and
 * conventional AMM pools), ranks them by output NET OF GAS, and returns the
 * winner. So the honest unit to track is the ROUTER — that is the price a
 * customer actually receives, and it is the only price Rialto exposes.
 *
 * Why not quote the propAMM directly: the propAMM interface is a per-pool
 * `getAmountOut(bool,uint256)` view, but Rialto publishes no on-chain registry
 * of deployed propAMM pools (routing is backend-owned — the router contract
 * itself carries no view quoter, only settlement entrypoints), so there is no
 * sound way to enumerate them. Quoting the router is both what the docs
 * support and what a taker experiences.
 *
 * CREDENTIAL: `/quote` is key-gated (`RIALTO_API_KEY`, Bearer). Only the public
 * `/tokens` endpoint is keyless, which is what `discover()` uses. Without a key
 * the venue emits no rows and says so ONCE — a silent empty venue is
 * indistinguishable from a broken adapter, so the reason goes on the record.
 *
 * RATE LIMITS shape the design exactly as they do for the Jupiter-quoted Solana
 * venues (see jupiter.ts): keys carry a per-minute quote budget, while a poll
 * tick wants sizes × 2 sides. Legs are therefore fetched by a BACKGROUND
 * rotation through a serial spacing queue and `quote()` serves the CACHED legs
 * immediately, so the core's 5s tick is never held behind HTTP. Each row
 * carries the timestamp of its oldest leg; stale legs age out rather than lie.
 */

const API_BASE = process.env.RIALTO_BASE_URL ?? 'https://rialto-trade-api.rialto.xyz';
const API_KEY = process.env.RIALTO_API_KEY ?? '';
/** `taker` is a required quote param (the route is simulated for a recipient).
 *  Any address works for a read-only quote — the returned `issues.balance`
 *  flag is irrelevant to us, we read amounts only. */
const TAKER = process.env.RIALTO_TAKER ?? '0x000000000000000000000000000000000000dEaD';

const CHAIN_ID = 4663;
/** min spacing between calls — keys carry a per-minute quote budget whose exact
 *  size is issued with the key, so pace conservatively at ~2/s. */
const MIN_SPACING_MS = 500;
/** a 429 pauses the whole queue (the budget is per-key, so per-queue). */
const RATE_LIMIT_PAUSE_MS = 20_000;
const FETCH_TIMEOUT_MS = 6000;
/** a leg older than this stops producing a row (two missed rotations). */
const LEG_TTL_MS = 180_000;
/** per-side sanity band vs the pair reference — a "quote" thousands of bps off
 *  mid is a decode/scaling bug, not alpha. Same rationale as uniswap-v3. */
const PER_SIDE_BAND_BPS = 2000;

const CHAIN = 'robinhood' as const;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** clamp a human amount to a token's on-chain precision. */
function round(x: number, dec: number): number {
  const s = 10 ** dec;
  return Math.round(x * s) / s;
}

// ── shared serial queue ────────────────────────────────────────────────────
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

interface QuoteLegParams {
  sellToken: `0x${string}`;
  buyToken: `0x${string}`;
  /** human-decimal amount of sellToken — the API takes decimals, not raw units. */
  sellAmount: number;
}

/** raw units of the buy token, fee- and route-inclusive. */
async function fetchLeg(p: QuoteLegParams, retried: boolean): Promise<bigint | null> {
  const url = new URL('/quote', API_BASE);
  url.searchParams.set('sell_token', p.sellToken);
  url.searchParams.set('buy_token', p.buyToken);
  url.searchParams.set('sell_amount', String(p.sellAmount));
  url.searchParams.set('taker', TAKER);
  url.searchParams.set('slippage_bps', '50');
  url.searchParams.set('chain_id', String(CHAIN_ID));

  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
  } catch {
    return null; // network error / timeout — no route this round
  }
  if (res.status === 429) {
    pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
    if (retried) return null;
    await sleep(RATE_LIMIT_PAUSE_MS);
    return fetchLeg(p, true);
  }
  if (!res.ok) return null; // 401/4xx/5xx — no executable quote

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  // `buy_amount` is a raw integer string; error payloads carry none.
  const out = (body as { buy_amount?: unknown })?.buy_amount;
  if (typeof out !== 'string' || !/^\d+$/.test(out)) return null;
  const raw = BigInt(out);
  return raw > 0n ? raw : null;
}

function quoteLeg(p: QuoteLegParams): Promise<bigint | null> {
  return enqueue(() => fetchLeg(p, false));
}

// ── adapter ────────────────────────────────────────────────────────────────

const META: VenueMeta = {
  id: 'rialto-robinhood',
  name: 'Rialto',
  // teal-leaning blue: distinct from Uniswap v3/v4 magenta-purple and Aerodrome
  // blue on this chain, and from the Binance reference gold, in both themes.
  color: { light: '#0E7490', dark: '#22D3EE' },
  kind: 'propamm',
  role: 'venue',
  chain: CHAIN,
  sinceUtc: '2025-11-01',
};

interface RialtoMarket {
  market: string;
  /** TOKENS key of the base leg — for pricer sizing ('ETH' → 'WETH'). */
  baseKey: string;
  base: { addr: `0x${string}`; dec: number };
  quote: { addr: `0x${string}`; dec: number };
}

/** token leg for a pair-symbol side on Robinhood Chain (undefined = not there). */
function legFor(displaySym: string): { addr: `0x${string}`; dec: number } | undefined {
  const dep = TOKENS[tokenKeyForDisplay(displaySym)]?.deployments[CHAIN];
  return dep ? { addr: dep.address.toLowerCase() as `0x${string}`, dec: dep.decimals } : undefined;
}

interface CachedLeg { px: number; ts: number }

export function createRialtoAdapter(): VenueAdapter {
  let markets: RialtoMarket[] = [];
  const cache = new Map<string, { ask?: CachedLeg; bid?: CachedLeg }>();
  let refreshing = false;
  let keyWarned = false;

  const slotKey = (market: string, size: number) => `${market}|${size}`;

  /** one full pass over markets × sizes × sides, detached from the poll tick. */
  async function refresh(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<void> {
    for (const m of markets) {
      for (const size of sizesUsd) {
        const k = slotKey(m.market, size);
        const slot = cache.get(k) ?? {};
        // BUY base: sell the quote stable, receive base → askPx = stableIn/baseOut
        const bought = await quoteLeg({ sellToken: m.quote.addr, buyToken: m.base.addr, sellAmount: size });
        if (bought) {
          const baseOut = Number(bought) / 10 ** m.base.dec;
          if (baseOut > 0) slot.ask = { px: size / baseOut, ts: Date.now() };
        }
        // SELL base: sell base, receive the quote stable → bidPx = stableOut/baseIn.
        // `sell_amount` is a human decimal, so round to the token's precision —
        // a float tail below one unit is not representable on-chain anyway.
        const baseIn = round(ctx.pricer.tokenForUsd(m.baseKey, size), m.base.dec);
        if (baseIn > 0) {
          const sold = await quoteLeg({ sellToken: m.base.addr, buyToken: m.quote.addr, sellAmount: baseIn });
          if (sold) slot.bid = { px: (Number(sold) / 10 ** m.quote.dec) / baseIn, ts: Date.now() };
        }
        cache.set(k, slot);
      }
    }
  }

  return {
    chain: CHAIN,
    venues: () => [META],

    /**
     * Discovery reads the PUBLIC `/tokens` endpoint (no key) and keeps the
     * registered pairs whose BOTH legs Rialto lists as tradable. Merge-only:
     * a transient fetch failure leaves the previous market set standing rather
     * than shrinking the tailed set.
     */
    async discover(ctx: AdapterContext): Promise<void> {
      let listed: Map<string, boolean>;
      try {
        const res = await fetch(new URL('/tokens', API_BASE), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`tokens ${res.status}`);
        const body = (await res.json()) as { tokens?: { address?: string; liquid?: boolean }[] };
        listed = new Map((body.tokens ?? [])
          .filter((t) => typeof t.address === 'string')
          .map((t) => [t.address!.toLowerCase(), t.liquid !== false]));
      } catch (e) {
        ctx.note('venue.discovery.degraded', `Rialto: token list unavailable (${(e as Error).message}) — keeping ${markets.length} known market(s)`);
        return;
      }

      const found: RialtoMarket[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym), quote = legFor(qSym);
        if (!base || !quote) continue; // not deployed on this chain
        if (!listed.get(base.addr) || !listed.get(quote.addr)) continue; // not tradable on Rialto
        found.push({ market: pair.symbol, baseKey: tokenKeyForDisplay(bSym), base, quote });
      }

      // MERGE, never replace — discovery re-runs, and a partial list must not
      // drop a market that was quoting a moment ago.
      const byMarket = new Map(markets.map((m) => [m.market, m]));
      for (const m of found) byMarket.set(m.market, m);
      const before = markets.length;
      markets = [...byMarket.values()];
      if (markets.length !== before || before === 0) {
        ctx.note('venue.discovery', `Rialto: ${markets.length} market(s) — ${markets.map((m) => m.market).join(', ') || 'none'}`);
      }
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      if (!markets.length) return [];
      if (!API_KEY) {
        // A venue that goes dark must say why — and an adapter can only append,
        // so say it once rather than on every tick.
        if (!keyWarned) {
          keyWarned = true;
          ctx.note('venue.quote.unavailable', 'Rialto: RIALTO_API_KEY not set — the /quote endpoint is key-gated, so no rows are produced');
        }
        return [];
      }

      if (!refreshing) {
        refreshing = true;
        void refresh(ctx, sizesUsd)
          .catch(() => undefined) // a failed rotation just leaves the cache to age
          .finally(() => { refreshing = false; });
      }

      const now = Date.now();
      const rows: QuoteRow[] = [];
      for (const m of markets) {
        const mid = ctx.pricer.pairMid(m.market);
        if (mid <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          const slot = cache.get(slotKey(m.market, size));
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
          if (askPx <= 0 && bidPx <= 0) continue;

          const row: QuoteRow = {
            venueId: META.id, market: m.market, sizeUsd: size,
            bidBps, askBps, bidPx, askPx,
            // the router prices the full requested size or returns no route;
            // fee is inside the returned amount and is not reported separately.
            spreadBps: 0, filledFull: true, feeBps: 0, ts: legTs,
          };
          if (bidPx > 0 && askPx > 0) row.spreadBps = askBps - bidBps;
          else row.oneSided = true;
          rows.push(row);
        }
      }
      return rows;
    },
  };
}
