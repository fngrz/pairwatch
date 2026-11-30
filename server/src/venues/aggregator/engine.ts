import { CHAINS, PAIRS, TOKENS, tokenKeyForDisplay, type ChainId, type QuoteRow, type RouteShare, type VenueMeta } from '@shared';
import { evmClient, type AdapterContext, type VenueAdapter } from '../adapter.js';
import { createFidelityLedger, divergenceBps, type FidelityLedger, type FidelitySample } from '../verify.js';
import { findErc20Slots, simulateRouterSwap, type Erc20Slots } from '../verify-evm.js';
import { isFailure, type AggregatorRoute, type AggregatorSource, type BuiltTx, type Hex, type RouteFailure, type RouteRequest } from './source.js';

/**
 * The aggregator engine: one AggregatorSource × one chain → one venue of kind
 * 'aggregator' (`kyberswap-arbitrum`). What a venue row means here is "what a
 * trader gets when they send this size to this aggregator" — the route may
 * cross pools, propAMMs and signed market-maker quotes, and its composition is
 * kept on the row (`routeAsk` / `routeBid`).
 *
 * Same shape as the other API-quoted venues (jupiter.ts, rialto.ts):
 *  - legs go through ONE serial, paced queue PER SOURCE — the rate limit
 *    belongs to the aggregator, not to a chain, so all of a source's chains
 *    share it;
 *  - `quote()` serves cached legs; inside a snapshot tick it awaits the
 *    rotation first, because a tick asks once;
 *  - a row carries the timestamp of its OLDER leg, and the tick measures it
 *    against the reference at that moment (it has no block to share).
 *
 * QUOTE vs FILL: these are quotes. On a slow cadence (VERIFY_INTERVAL_MS) the
 * largest size is re-quoted, the aggregator's own transaction is built and
 * EXECUTED by eth_call under faked balance/allowance (verify-evm.ts), and the
 * shortfall against the promise lands on the rows as `verifyBps`. That catches
 * a route that does not deliver; it cannot see a maker repricing between the
 * quote and a real transaction landing.
 */

/** the address routes are quoted and simulated for (0x rejects the 0x…dEaD
 *  placeholder, so a plausible user address). Solana quotes need none to
 *  price a route; a well-formed public key is passed for the APIs that ask. */
const TAKER = (process.env.AGGREGATOR_TAKER ?? '0x1111111111111111111111111111111111111111') as Hex;
const TAKER_SOLANA = process.env.AGGREGATOR_TAKER_SOLANA ?? 'GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ';
const RATE_LIMIT_PAUSE_MS = 20_000;
/** a leg older than this stops producing a row. */
const LEG_TTL_MS = 180_000;
/** same band as every other adapter: thousands of bps off mid is a scaling bug. */
const PER_SIDE_BAND_BPS = 2000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── one paced queue per source ──────────────────────────────────────────────
interface Queue { tail: Promise<unknown>; lastCallAt: number; pausedUntil: number }
const queues = new Map<string, Queue>();
function enqueue<T>(source: AggregatorSource, task: () => Promise<T>): Promise<T> {
  let q = queues.get(source.id);
  if (!q) { q = { tail: Promise.resolve(), lastCallAt: 0, pausedUntil: 0 }; queues.set(source.id, q); }
  const queue = q;
  const run = queue.tail.then(async () => {
    const wait = Math.max(queue.lastCallAt + source.minSpacingMs, queue.pausedUntil) - Date.now();
    if (wait > 0) await sleep(wait);
    queue.lastCallAt = Date.now();
    return task();
  });
  queue.tail = run.catch(() => undefined); // a failed call never wedges the queue
  return run;
}

interface Leg { addr: string; dec: number; key: string }
interface AggMarket { market: string; base: Leg; quote: Leg }
interface CachedLeg { px: number; ts: number; gas?: number; shares: RouteShare[] }
interface Slot { ask?: CachedLeg; bid?: CachedLeg; askWhy?: string; bidWhy?: string }

function legFor(displaySym: string, chain: ChainId): Leg | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments[chain];
  return dep ? { addr: dep.address, dec: dep.decimals, key } : undefined;
}

/** human amount → raw units (an integer; a double carries ~15 significant
 *  digits, so an 18-decimal amount is exact only to that precision). */
export function toRaw(human: number, dec: number): bigint {
  if (!(human > 0)) return 0n;
  const [int, frac = ''] = human.toFixed(Math.min(dec, 18)).split('.');
  return BigInt(int + frac.padEnd(dec, '0').slice(0, dec));
}

/** quote-per-base price of a leg from its raw in/out amounts. */
export function legPx(side: 'buy' | 'sell', amountIn: bigint, amountOut: bigint, m: { base: { dec: number }; quote: { dec: number } }): number {
  const inH = Number(amountIn), outH = Number(amountOut);
  if (!(inH > 0) || !(outH > 0)) return 0;
  return side === 'buy'
    ? (inH / 10 ** m.quote.dec) / (outH / 10 ** m.base.dec)   // quote in / base out
    : (outH / 10 ** m.quote.dec) / (inH / 10 ** m.base.dec);  // quote out / base in
}

export function createAggregatorAdapter(source: AggregatorSource, chain: ChainId): VenueAdapter {
  if (!source.chains[chain]) throw new Error(`${source.id}: does not cover chain '${chain}'`);
  const meta: VenueMeta = {
    id: `${source.id}-${chain}`, name: source.name, color: source.color,
    kind: 'aggregator', role: 'venue', chain,
    sinceUtc: '2026-11-26', // first day tracked here (the aggregators themselves are older)
  };
  const evm = CHAINS[chain].vm === 'evm';
  const taker = evm ? TAKER : TAKER_SOLANA;
  let markets: AggMarket[] = [];
  const cache = new Map<string, Slot>();
  let inflight: Promise<void> | undefined;
  let unavailableNoted = false;
  let failureNoted: string | null = null;
  let ledger: FidelityLedger | undefined;
  let lastVerifyAt = 0;
  let verifyOffNoted = false;
  const erc20Slots = new Map<string, Erc20Slots | null>();

  const slotKey = (market: string, size: number) => `${market}|${size}`;
  const request = (m: AggMarket, side: 'buy' | 'sell', amountIn: bigint): RouteRequest => ({
    chain, taker, amountIn,
    tokenIn: side === 'buy' ? m.quote.addr : m.base.addr,
    tokenOut: side === 'buy' ? m.base.addr : m.quote.addr,
  });
  /** the raw input of a leg: BUY spends the quote stable, SELL spends base. */
  const amountFor = (ctx: AdapterContext, m: AggMarket, side: 'buy' | 'sell', sizeUsd: number): bigint =>
    (side === 'buy' ? toRaw(ctx.pricer.tokenForUsd(m.quote.key, sizeUsd), m.quote.dec) : toRaw(ctx.pricer.tokenForUsd(m.base.key, sizeUsd), m.base.dec));

  async function ask(req: RouteRequest): Promise<AggregatorRoute | RouteFailure> {
    return enqueue(source, async () => {
      const r = await source.route(req);
      if (isFailure(r) && r.rateLimited) queues.get(source.id)!.pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
      return r;
    });
  }

  /** one full pass over markets × sizes × sides. */
  async function refresh(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<void> {
    for (const m of markets) {
      for (const size of sizesUsd) {
        const slot: Slot = cache.get(slotKey(m.market, size)) ?? {};
        for (const side of ['buy', 'sell'] as const) {
          const amountIn = amountFor(ctx, m, side, size);
          if (amountIn <= 0n) continue;
          const r = await ask(request(m, side, amountIn));
          const leg: CachedLeg | undefined = isFailure(r) ? undefined : (() => {
            const px = legPx(side, amountIn, r.amountOut, m);
            return px > 0 ? { px, ts: Date.now(), shares: r.shares, ...(r.gas !== undefined ? { gas: r.gas } : {}) } : undefined;
          })();
          const why = isFailure(r) ? r.failure : undefined;
          if (side === 'buy') { if (leg) slot.ask = leg; else delete slot.ask; slot.askWhy = why; }
          else { if (leg) slot.bid = leg; else delete slot.bid; slot.bidWhy = why; }
        }
        cache.set(slotKey(m.market, size), slot);
      }
    }
    const iv = ctx.config.verifyIntervalMs;
    // the verifier executes an EVM transaction under faked balances and reads
    // the fill from its return data: no Solana equivalent exists yet (a
    // simulated Solana swap needs a real wallet holding the tokens).
    const verifiable = evm && source.txReturnsAmountOut;
    if (iv > 0 && markets.length && !verifiable && !verifyOffNoted) {
      verifyOffNoted = true;
      ctx.note('venue.verify.unavailable', `${source.name} (${chain}): quotes are not verified by simulation — ${evm ? 'its swap transaction does not return the amount received' : 'not supported on Solana yet'}`);
    }
    if (iv > 0 && markets.length && verifiable && Date.now() - lastVerifyAt >= iv) {
      lastVerifyAt = Date.now();
      await verify(ctx, Math.max(...sizesUsd)).catch(() => undefined); // a failed pass just skips this round's sample
    }
  }
  const startRefresh = (ctx: AdapterContext, sizesUsd: readonly number[]): Promise<void> =>
    (inflight ??= refresh(ctx, sizesUsd).catch(() => undefined).finally(() => { inflight = undefined; }));

  async function slotsFor(ctx: AdapterContext, token: Hex, spender: Hex): Promise<Erc20Slots | null> {
    const key = `${token}|${spender}`.toLowerCase();
    let slots = erc20Slots.get(key);
    if (slots === undefined) {
      slots = await findErc20Slots(evmClient(ctx), token, TAKER, spender);
      erc20Slots.set(key, slots);
      if (!slots) ctx.note('venue.verify.unavailable', `${source.name} (${chain}): can't fake a ${token} balance/allowance for the simulation — legs selling it go unverified`);
    }
    return slots;
  }

  /** re-quote the largest size, build the aggregator's transaction, execute it
   *  under state overrides, and record realized vs promised. */
  async function verify(ctx: AdapterContext, sizeUsd: number): Promise<void> {
    ledger ??= createFidelityLedger(`${source.name} (${chain})`, ctx.config.verifyWarnBps);
    const samples: FidelitySample[] = [];
    for (const m of markets) {
      for (const side of ['buy', 'sell'] as const) {
        const amountIn = amountFor(ctx, m, side, sizeUsd);
        if (amountIn <= 0n) continue;
        const req = request(m, side, amountIn);
        const r = await ask(req);
        if (isFailure(r)) continue; // nothing quotable to verify this round
        const built: BuiltTx | RouteFailure = r.tx ?? (source.build ? await enqueue(source, () => source.build!(req, r)) : { failure: `${source.name} offers no executable transaction` });
        if (isFailure(built)) { samples.push({ market: m.market, sizeUsd, side, failure: built.failure }); continue; }
        const slots = await slotsFor(ctx, req.tokenIn as Hex, built.spender);
        if (!slots) continue; // unverifiable leg, said so once
        const sim = await simulateRouterSwap(evmClient(ctx), {
          taker: TAKER, sellToken: req.tokenIn as Hex, slots, sellAmountRaw: amountIn,
          to: built.to, data: built.data, value: built.value, quotedBuy: r.amountOut,
        });
        samples.push('out' in sim
          ? { market: m.market, sizeUsd, side, bps: divergenceBps(r.amountOut, sim.out) }
          : { market: m.market, sizeUsd, side, failure: sim.failure });
      }
    }
    ledger.record(ctx, samples);
  }

  return {
    chain,
    method: 'api_quote',
    venues: () => [meta],

    /** no API to ask: an aggregator routes any token pair, so the markets are
     *  simply the registered pairs deployed on this chain. */
    async discover(ctx: AdapterContext): Promise<void> {
      const found: AggMarket[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym, chain), quote = legFor(qSym, chain);
        if (base && quote) found.push({ market: pair.symbol, base, quote });
      }
      const before = markets.length;
      const byMarket = new Map(markets.map((m) => [m.market, m]));
      for (const m of found) byMarket.set(m.market, m); // merge, never replace
      markets = [...byMarket.values()];
      if (markets.length !== before) ctx.note('venue.discovery', `${source.name} (${chain}): ${markets.length} market(s) — ${markets.map((m) => m.market).join(', ') || 'none'}`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      if (!markets.length) return [];
      const off = source.unavailable();
      if (off) {
        // a venue that is dark must say why — once
        if (!unavailableNoted) { unavailableNoted = true; ctx.note('venue.quote.unavailable', `${source.name} (${chain}): ${off}`); }
        return [];
      }
      if (ctx.snapshot) await startRefresh(ctx, sizesUsd);
      else void startRefresh(ctx, sizesUsd);

      // every leg failing for the same reason is an outage, not thin liquidity
      const slots = [...cache.values()];
      const failure = slots.length && slots.every((s) => !s.ask && !s.bid) ? slots.map((s) => s.askWhy ?? s.bidWhy).find(Boolean) ?? null : null;
      if (failure && failureNoted !== failure) {
        failureNoted = failure;
        ctx.note('venue.quote.unavailable', `${source.name} (${chain}): no quotes — ${failure}`);
      } else if (!failure && failureNoted && slots.some((s) => s.ask || s.bid)) {
        failureNoted = null;
        ctx.note('venue.quote.recovered', `${source.name} (${chain}): quoting again`);
      }

      const now = Date.now();
      const rows: QuoteRow[] = [];
      for (const m of markets) {
        const mid = ctx.pricer.pairMid(m.market);
        if (mid <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          const slot: Slot = cache.get(slotKey(m.market, size)) ?? {};
          const use = (side: 'buy' | 'sell', leg?: CachedLeg, why?: string): (CachedLeg & { bps: number }) | null => {
            if (!leg || now - leg.ts > LEG_TTL_MS) {
              ctx.miss?.({ market: m.market, sizeUsd: size, side, status: 'no_quote', reason: why ?? `${source.name} returned no route at this size` });
              return null;
            }
            const bps = (leg.px / mid - 1) * 1e4;
            if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) {
              ctx.miss?.({ market: m.market, sizeUsd: size, side, status: 'out_of_band', px: leg.px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
              return null;
            }
            return { ...leg, bps };
          };
          const a = use('buy', slot.ask, slot.askWhy), b = use('sell', slot.bid, slot.bidWhy);
          if (!a && !b) continue;
          const row: QuoteRow = {
            venueId: meta.id, market: m.market, sizeUsd: size,
            askPx: a?.px ?? 0, askBps: a?.bps ?? 0, bidPx: b?.px ?? 0, bidBps: b?.bps ?? 0,
            // an aggregator prices the full size or returns no route; its fee,
            // if any, is inside the amount it returns
            spreadBps: 0, filledFull: true, feeBps: 0,
            // the OLDER leg is the row's honesty
            ts: a && b ? Math.min(a.ts, b.ts) : (a ?? b)!.ts,
          };
          if (a?.gas !== undefined) row.gasAsk = a.gas;
          if (b?.gas !== undefined) row.gasBid = b.gas;
          if (a?.shares.length) row.routeAsk = a.shares;
          if (b?.shares.length) row.routeBid = b.shares;
          if (a && b) row.spreadBps = a.bps - b.bps; else row.oneSided = true;
          rows.push(row);
        }
      }
      ledger?.stamp(rows);
      return rows;
    },
  };
}
