import { PAIRS, TOKENS, tokenKeyForDisplay, type QuoteRow, type VenueMeta } from '@shared';
import type { Address } from 'viem';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { createFidelityLedger, divergenceBps, type FidelityLedger, type FidelitySample } from './verify.js';
import { findErc20Slots, simulateRouterSwap, type Erc20Slots } from './verify-evm.js';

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
 *
 * QUOTE FIDELITY: an API quote is a promise, not a simulation. On a slow
 * cadence (VERIFY_INTERVAL_MS) the largest size is re-quoted with
 * `settlement=allowance` and the returned settlement transaction is EXECUTED
 * via eth_call under state overrides (verify-evm.ts fakes the taker's balance
 * and allowance in the sell token's actual storage slots); the realized
 * buy amount vs the promised one lands on the venue's rows as `verifyBps`,
 * threshold crossings raise notes (verify.ts).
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

/** why the most recent /quote call produced nothing when the API (not routing)
 *  is to blame — a rejected key, an HTTP error, the network. The queue is
 *  serial, so a caller reading this right after its await sees its own call. */
let lastFailure: string | null = null;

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
  /** verification requests 'allowance' settlement so the returned tx executes
   *  under plain balance/allowance state overrides (no Permit2 signature). */
  settlement?: 'allowance';
}

/** the parts of a /quote response the adapter consumes. `tx` is the executable
 *  settlement transaction — present on every routed quote, used only by the
 *  fidelity verifier. */
interface RialtoQuote {
  /** raw units of the buy token, fee- and route-inclusive. */
  buyAmount: bigint;
  /** raw units of the sell token — sizes the verifier's faked balance. */
  sellAmount: bigint;
  tx?: { to: Address; data: `0x${string}`; value: bigint };
  /** who must be allowed to pull the sell token (issues.allowance.spender). */
  spender?: Address;
}

async function fetchLeg(p: QuoteLegParams, retried: boolean): Promise<RialtoQuote | null> {
  const url = new URL('/quote', API_BASE);
  url.searchParams.set('sell_token', p.sellToken);
  url.searchParams.set('buy_token', p.buyToken);
  url.searchParams.set('sell_amount', String(p.sellAmount));
  url.searchParams.set('taker', TAKER);
  url.searchParams.set('slippage_bps', '50');
  url.searchParams.set('chain_id', String(CHAIN_ID));
  if (p.settlement) url.searchParams.set('settlement', p.settlement);

  lastFailure = null;
  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
  } catch (e) {
    lastFailure = `Rialto quote API unreachable (${e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network error'})`;
    return null;
  }
  if (res.status === 429) {
    pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
    if (retried) return null;
    await sleep(RATE_LIMIT_PAUSE_MS);
    return fetchLeg(p, true);
  }
  if (!res.ok) { // 401/4xx/5xx — no executable quote, and the status is the reason
    lastFailure = res.status === 401 || res.status === 403
      ? `Rialto rejected RIALTO_API_KEY (HTTP ${res.status}) — the /quote endpoint is key-gated`
      : `Rialto quote API returned HTTP ${res.status}`;
    return null;
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  // `buy_amount`/`sell_amount` are raw integer strings; error payloads carry none.
  const b = body as {
    buy_amount?: unknown; sell_amount?: unknown;
    tx?: { to?: unknown; data?: unknown; value?: unknown };
    issues?: { allowance?: { spender?: unknown } };
  };
  const rawInt = (v: unknown): bigint | null => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null);
  const buyAmount = rawInt(b?.buy_amount);
  if (buyAmount === null || buyAmount <= 0n) return null;
  const q: RialtoQuote = { buyAmount, sellAmount: rawInt(b?.sell_amount) ?? 0n };
  if (typeof b.tx?.to === 'string' && typeof b.tx?.data === 'string') {
    q.tx = { to: b.tx.to as Address, data: b.tx.data as `0x${string}`, value: rawInt(b.tx.value) ?? 0n };
  }
  if (typeof b.issues?.allowance?.spender === 'string') q.spender = b.issues.allowance.spender as Address;
  return q;
}

function quoteLeg(p: QuoteLegParams): Promise<bigint | null> {
  return enqueue(() => fetchLeg(p, false)).then((q) => q?.buyAmount ?? null);
}

/** a fresh, executable quote for the fidelity verifier. */
function verifyQuote(p: QuoteLegParams): Promise<RialtoQuote | null> {
  return enqueue(() => fetchLeg({ ...p, settlement: 'allowance' }, false));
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
/** one market×size's legs, plus why a leg is missing when the API is to blame. */
interface Slot { ask?: CachedLeg; bid?: CachedLeg; askWhy?: string; bidWhy?: string }

export function createRialtoAdapter(): VenueAdapter {
  let markets: RialtoMarket[] = [];
  const cache = new Map<string, Slot>();
  /** the API failure currently on the record (noted once; recovery announced). */
  let apiFailureNoted: string | null = null;
  /** the rotation in flight, if any — shared so a snapshot tick can await it. */
  let inflight: Promise<void> | undefined;
  const startRefresh = (ctx: AdapterContext, sizesUsd: readonly number[]): Promise<void> =>
    (inflight ??= refresh(ctx, sizesUsd)
      .catch(() => undefined) // a failed rotation just leaves the cache to age
      .finally(() => { inflight = undefined; }));
  let keyWarned = false;
  let ledger: FidelityLedger | undefined;
  let lastVerifyAt = 0;
  /** discovered override slots per sellToken|spender; null = layout resisted
   *  (noted once — do not re-probe a token that already failed). */
  const erc20Slots = new Map<string, Erc20Slots | null>();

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
        slot.askWhy = bought ? undefined : lastFailure ?? undefined;
        // SELL base: sell base, receive the quote stable → bidPx = stableOut/baseIn.
        // `sell_amount` is a human decimal, so round to the token's precision —
        // a float tail below one unit is not representable on-chain anyway.
        const baseIn = round(ctx.pricer.tokenForUsd(m.baseKey, size), m.base.dec);
        if (baseIn > 0) {
          const sold = await quoteLeg({ sellToken: m.base.addr, buyToken: m.quote.addr, sellAmount: baseIn });
          if (sold) slot.bid = { px: (Number(sold) / 10 ** m.quote.dec) / baseIn, ts: Date.now() };
          slot.bidWhy = sold ? undefined : lastFailure ?? undefined;
        }
        cache.set(k, slot);
      }
    }

    const iv = ctx.config.verifyIntervalMs;
    if (iv > 0 && markets.length && Date.now() - lastVerifyAt >= iv) {
      lastVerifyAt = Date.now();
      await verify(ctx, Math.max(...sizesUsd)).catch(() => undefined); // legs above are already cached — a failed pass just skips this round's sample
    }
  }

  /** override slots for pulling `token` as the spender, discovered once. */
  async function slotsFor(ctx: AdapterContext, token: Address, spender: Address): Promise<Erc20Slots | null> {
    const key = `${token}|${spender}`.toLowerCase();
    let slots = erc20Slots.get(key);
    if (slots === undefined) {
      slots = await findErc20Slots(evmClient(ctx), token, TAKER as Address, spender);
      erc20Slots.set(key, slots);
      if (!slots) {
        ctx.note('venue.verify.unavailable', `Rialto: fidelity verification can't fake a ${token} balance/allowance (storage layout resisted probing) — legs selling it go unverified`);
      }
    }
    return slots;
  }

  /** re-quote each market's largest size with an executable settlement, run
   *  the settlement transaction under state overrides, and record how far the
   *  realized fill lands from the promised buy_amount. */
  async function verify(ctx: AdapterContext, sizeUsd: number): Promise<void> {
    ledger ??= createFidelityLedger(META.name, ctx.config.verifyWarnBps);
    const samples: FidelitySample[] = [];
    for (const m of markets) {
      const legs = [
        { side: 'buy' as const, sellTok: m.quote, buyTok: m.base, sellAmount: sizeUsd },
        { side: 'sell' as const, sellTok: m.base, buyTok: m.quote, sellAmount: round(ctx.pricer.tokenForUsd(m.baseKey, sizeUsd), m.base.dec) },
      ];
      for (const leg of legs) {
        if (leg.sellAmount <= 0) continue;
        const q = await verifyQuote({ sellToken: leg.sellTok.addr, buyToken: leg.buyTok.addr, sellAmount: leg.sellAmount });
        if (!q) continue; // nothing quotable to verify this round
        if (!q.tx || q.sellAmount <= 0n) {
          samples.push({ market: m.market, sizeUsd, side: leg.side, failure: 'quote carried no executable settlement tx' });
          continue;
        }
        const slots = await slotsFor(ctx, leg.sellTok.addr, q.spender ?? q.tx.to);
        if (!slots) continue; // unverifiable leg, said so once
        const sim = await simulateRouterSwap(evmClient(ctx), {
          taker: TAKER as Address, sellToken: leg.sellTok.addr, slots,
          sellAmountRaw: q.sellAmount, to: q.tx.to, data: q.tx.data, value: q.tx.value,
          quotedBuy: q.buyAmount,
        });
        samples.push('out' in sim
          ? { market: m.market, sizeUsd, side: leg.side, bps: divergenceBps(q.buyAmount, sim.out) }
          : { market: m.market, sizeUsd, side: leg.side, failure: sim.failure });
      }
    }
    ledger.record(ctx, samples);
  }

  return {
    chain: CHAIN,
    method: 'api_quote',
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

      // a snapshot tick calls quote() ONCE, so it waits for the rotation; the
      // 5s poll never does (it serves the cache and refreshes behind it).
      if (ctx.snapshot) await startRefresh(ctx, sizesUsd);
      else void startRefresh(ctx, sizesUsd);

      // A venue that goes dark must say why: every cached slot failing for an
      // API reason (rejected key, HTTP error) is an outage, not thin liquidity.
      const slots = [...cache.values()];
      const apiFailure = slots.length && slots.every((s) => !s.ask && !s.bid)
        ? slots.map((s) => s.askWhy ?? s.bidWhy).find(Boolean) ?? null
        : null;
      if (apiFailure && apiFailureNoted !== apiFailure) {
        apiFailureNoted = apiFailure;
        ctx.note('venue.quote.unavailable', `Rialto: no quotes — ${apiFailure}`);
      } else if (!apiFailure && apiFailureNoted && slots.some((s) => s.ask || s.bid)) {
        apiFailureNoted = null;
        ctx.note('venue.quote.recovered', 'Rialto: quoting again');
      }

      const now = Date.now();
      const rows: QuoteRow[] = [];
      for (const m of markets) {
        const mid = ctx.pricer.pairMid(m.market);
        if (mid <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          const slot: Slot = cache.get(slotKey(m.market, size)) ?? {};
          /** a cached leg as a usable (px, bps), or null with the reason recorded. */
          const use = (side: 'buy' | 'sell', leg?: CachedLeg, why?: string): { px: number; bps: number; ts: number } | null => {
            if (!leg || now - leg.ts > LEG_TTL_MS) {
              ctx.miss?.({ market: m.market, sizeUsd: size, side, status: 'no_quote', reason: why ?? 'Rialto returned no route at this size' });
              return null;
            }
            const bps = (leg.px / mid - 1) * 1e4;
            if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) {
              ctx.miss?.({ market: m.market, sizeUsd: size, side, status: 'out_of_band', px: leg.px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
              return null;
            }
            return { px: leg.px, bps, ts: leg.ts };
          };
          const ask = use('buy', slot.ask, slot.askWhy), bid = use('sell', slot.bid, slot.bidWhy);
          const askPx = ask?.px ?? 0, askBps = ask?.bps ?? 0, bidPx = bid?.px ?? 0, bidBps = bid?.bps ?? 0;
          // the OLDER leg is the row's honesty
          const legTs = ask && bid ? Math.min(ask.ts, bid.ts) : (ask ?? bid)?.ts ?? 0;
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
      ledger?.stamp(rows);
      return rows;
    },
  };
}
