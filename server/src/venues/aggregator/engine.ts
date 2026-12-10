import { CHAINS, PAIRS, TOKENS, tokenKeyForDisplay, type ChainId, type QuoteRow, type RouteShare, type VenueMeta } from '@shared';
import { evmClient, type AdapterContext, type VenueAdapter } from '../adapter.js';
import { createFidelityLedger, divergenceBps, type FidelityLedger, type FidelitySample } from '../verify.js';
import { findSolanaTaker, simulateSolanaSwap } from '../verify-solana.js';
import { simulateSwaps } from '../../chain/swap-sim.js';
import { SWAP_EXECUTOR } from '../../chain/swap-executor.js';
import { isFailure, type AggregatorRoute, type AggregatorSource, type BuiltTx, type Hex, type RouteFailure, type RouteRequest } from './source.js';
import { propAmmShare } from './propamm.js';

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
 * QUOTE vs FILL: the stored price is the quote. Right after each leg is
 * quoted, the aggregator's OWN transaction for it is built and EXECUTED in a
 * simulation at the chain's head (user decision 2026-12-04):
 *  - EVM: the injected SwapExecutor is the taker — it holds a faked balance
 *    and allowance, sends the transaction and measures what arrives
 *    (chain/swap-sim.ts, a `tx` leg). Where the quote already carries its
 *    transaction (0x) the gas it burned replaces the aggregator's own
 *    estimate on the row; where building one costs an API call (KyberSwap)
 *    the estimate stays, so both quotes of the propAMM comparison carry gas
 *    from one method.
 *  - Solana: `simulateTransaction` impersonating a funded wallet
 *    (verify-solana.ts) — legs spending USDC or SOL, the two tokens such a
 *    wallet holds; a source with no `buildSolana` (DFlow) stays unverified.
 * The shortfall against the promise lands on the row as `verifyAskBps` /
 * `verifyBidBps`, a transaction that reverts as a note on it. That catches a
 * route that does not deliver at the head it was quoted on; it cannot see a
 * maker repricing before a real transaction lands.
 *
 * WITH vs WITHOUT PROPAMMS: a source that names its propAMM sources
 * (propamm.ts) gets a second, BASELINE venue (`…-noprop`, role 'baseline' —
 * stored, never part of a chain or venue figure). A leg whose route sent at
 * least 1% of its input through a propAMM is quoted again, back to back, with
 * those sources excluded; a leg that used none is the same route by
 * construction and is not asked twice.
 */

/** Solana quotes need no taker to price a route; a well-formed public key is
 *  passed for the APIs that ask. */
/** EVM: the simulation's executor, so the transaction an aggregator builds
 *  for its quote is one the tick can send (0x rejects the 0x…dEaD placeholder;
 *  this made-up address is accepted). */
const TAKER = SWAP_EXECUTOR as Hex;
const TAKER_SOLANA = process.env.AGGREGATOR_TAKER_SOLANA ?? 'GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ';
const RATE_LIMIT_PAUSE_MS = 20_000;
/** a route with less than this share through propAMMs is treated as using
 *  none: re-quoting it would compare two calls' noise, not propAMMs. */
const MIN_PROP_SHARE = 0.01;
/** how long before the tick's limit a snapshot stops waiting for a pass. */
const DEADLINE_MARGIN_MS = 8_000;
/** a leg older than this stops producing a row. A pass now asks for a route,
 *  its transaction and sometimes a second route per leg, so the first legs of a
 *  tick are a couple of minutes old when the last one lands; each row is
 *  measured against the reference at its own timestamp, so age costs nothing
 *  but must stay inside the tick's five minutes. */
const LEG_TTL_MS = 270_000;
/** same band as every other adapter: thousands of bps off mid is a scaling bug. */
const PER_SIDE_BAND_BPS = 2000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── one paced queue per source ──────────────────────────────────────────────
interface Task { run: () => Promise<void> }
interface Queue { waiting: Task[]; running: boolean; lastCallAt: number; pausedUntil: number }
const queues = new Map<string, Queue>();
/**
 * One paced call to the source. `urgent` goes to the FRONT of the line: the
 * build of a transaction for a quote that has just arrived, so its simulation
 * runs one slot after the quote instead of behind every other chain's pending
 * route (measured 2026-12-04: about 4 s behind, without this).
 */
function enqueue<T>(source: AggregatorSource, task: () => Promise<T>, urgent = false): Promise<T> {
  let q = queues.get(source.id);
  if (!q) { q = { waiting: [], running: false, lastCallAt: 0, pausedUntil: 0 }; queues.set(source.id, q); }
  const queue = q;
  return new Promise<T>((resolve, reject) => {
    const entry: Task = { run: () => task().then(resolve, reject) };
    if (urgent) queue.waiting.unshift(entry); else queue.waiting.push(entry);
    if (queue.running) return;
    queue.running = true;
    void (async () => {
      for (let next = queue.waiting.shift(); next; next = queue.waiting.shift()) {
        const wait = Math.max(queue.lastCallAt + source.minSpacingMs, queue.pausedUntil) - Date.now();
        if (wait > 0) await sleep(wait);
        queue.lastCallAt = Date.now();
        await next.run(); // settles the caller's promise; never throws here
      }
      queue.running = false;
    })();
  });
}

/** a simulation that ran later than this after its quote is not a test of the
 *  quote any more — the price has moved and signed quotes have expired — so
 *  its result is dropped and the leg stays unverified. Seen 2026-12-04 on a
 *  rate-limited node: simulations 15–30 s late, showing gaps and reverts that
 *  the same router did not have when simulated within a second. */
const MAX_VERIFY_DELAY_MS = 5_000;
const tooLate = (leg: { ts: number }): string | null => {
  const late = Date.now() - leg.ts;
  return late > MAX_VERIFY_DELAY_MS ? `the simulation ran ${(late / 1000).toFixed(0)} s after the quote, too late to compare (a slow or rate-limited node)` : null;
};

/** at most this many aggregator simulations in flight per chain: they arrive
 *  in bursts from several routers, and a burst is what a node rate-limits. */
const SIMS_AT_ONCE = 2;
const simGates = new Map<string, { busy: number; waiting: (() => void)[] }>();
async function gated<T>(chain: string, fn: () => Promise<T>): Promise<T> {
  let g = simGates.get(chain);
  if (!g) { g = { busy: 0, waiting: [] }; simGates.set(chain, g); }
  if (g.busy >= SIMS_AT_ONCE) await new Promise<void>((r) => g!.waiting.push(r));
  else g.busy++;
  try { return await fn(); }
  finally { const next = g.waiting.shift(); if (next) next(); else g.busy--; }
}

interface Leg { addr: string; dec: number; key: string }
interface AggMarket { market: string; base: Leg; quote: Leg }
interface CachedLeg {
  px: number; ts: number; gas?: number; shares: RouteShare[];
  /** (quoted − simulated) / quoted, bps, once the leg's transaction was executed. */
  verifyBps?: number;
  /** how long after the quote arrived (`ts`) the simulation ran, ms. */
  verifyDelayMs?: number;
  /** why the leg's transaction could not be executed, or reverted. */
  verifyNote?: string;
}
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
  const props = source.propAmms;
  /** the same router with its propAMM sources excluded — a comparison row only. */
  const metaBase: VenueMeta | undefined = props && {
    id: `${source.id}-${chain}-noprop`, name: `${source.name} without propAMMs`, color: source.color,
    kind: 'aggregator', role: 'baseline', chain, sinceUtc: '2026-12-04',
  };
  const evm = CHAINS[chain].vm === 'evm';
  const taker = evm ? TAKER : TAKER_SOLANA;
  let markets: AggMarket[] = [];
  const cache = new Map<string, Slot>();
  const cacheBase = new Map<string, Slot>();
  let inflight: Promise<void> | undefined;
  let unavailableNoted = false;
  let failureNoted: string | null = null;
  let ledger: FidelityLedger | undefined;
  let verifyOffNoted = false;
  /** the last snapshot's pass was still running at the tick's limit. */
  let cutShort = false;
  const usdcMint = TOKENS.USDC?.deployments.solana?.address, wsolMint = TOKENS.WSOL?.deployments.solana?.address;

  const slotKey = (market: string, size: number) => `${market}|${size}`;
  const request = (m: AggMarket, side: 'buy' | 'sell', amountIn: bigint): RouteRequest => ({
    chain, taker, amountIn,
    ...(source.neverRoute?.length ? { exclude: source.neverRoute } : {}),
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

  const put = (map: Map<string, Slot>, key: string, side: 'buy' | 'sell', leg: CachedLeg | undefined, why: string | undefined): void => {
    const slot: Slot = map.get(key) ?? {};
    if (side === 'buy') { if (leg) slot.ask = leg; else delete slot.ask; slot.askWhy = why; }
    else { if (leg) slot.bid = leg; else delete slot.bid; slot.bidWhy = why; }
    map.set(key, slot);
  };
  const legOf = (side: 'buy' | 'sell', amountIn: bigint, r: AggregatorRoute | RouteFailure, m: AggMarket): CachedLeg | undefined => {
    if (isFailure(r)) return undefined;
    const px = legPx(side, amountIn, r.amountOut, m);
    return px > 0 ? { px, ts: Date.now(), shares: r.shares, ...(r.gas !== undefined ? { gas: r.gas } : {}) } : undefined;
  };

  /** one full pass over markets × sizes × sides. */
  async function refresh(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<void> {
    simDownNoted = false;
    const pending: Promise<void>[] = [];
    const samples: FidelitySample[] = [];
    const maxSize = Math.max(...sizesUsd);
    const verifySizes = new Set(source.verifySizes?.(sizesUsd) ?? sizesUsd);
    for (const m of markets) {
      for (const size of sizesUsd) {
        const key = slotKey(m.market, size);
        for (const side of ['buy', 'sell'] as const) {
          const amountIn = amountFor(ctx, m, side, size);
          if (amountIn <= 0n) continue;
          const req = request(m, side, amountIn);
          const r = await ask(req);
          const leg = legOf(side, amountIn, r, m);
          put(cache, key, side, leg, isFailure(r) ? r.failure : undefined);
          // execute the quoted leg's own transaction — started before anything
          // else is asked, so it runs within a second or two of its quote, and
          // off the loop's path, so the next leg is not held behind an RPC call
          if (leg && !isFailure(r) && verifySizes.has(size)) {
            pending.push(verifyLeg(ctx, side, req, r, leg, maxSize).then((s) => {
              if (s === 'unverifiable') return;
              samples.push(leg.verifyBps !== undefined
                ? { market: m.market, sizeUsd: size, side, bps: leg.verifyBps }
                : { market: m.market, sizeUsd: size, side, failure: leg.verifyNote ?? 'not simulated' });
            }).catch(() => undefined));
          }
          if (props) {
            if (!leg) put(cacheBase, key, side, undefined, isFailure(r) ? r.failure : undefined);
            // no propAMM in the route: excluding them changes nothing — the
            // SAME leg (so its simulated gas is the baseline's too)
            else if (propAmmShare(leg.shares, props) < MIN_PROP_SHARE) put(cacheBase, key, side, leg, undefined);
            else {
              const reqBase = { ...req, exclude: [...new Set([...(source.neverRoute ?? []), ...props.exclude])] };
              const r2 = await ask(reqBase);
              const legBase = legOf(side, amountIn, r2, m);
              put(cacheBase, key, side, legBase, isFailure(r2) ? `${r2.failure} (propAMM sources excluded)` : undefined);
              // simulated too where that is cheap, so both sides of the
              // comparison carry measured gas
              if (evm && source.simulatesForFree && legBase && !isFailure(r2) && verifySizes.has(size)) pending.push(verifyLeg(ctx, side, reqBase, r2, legBase, maxSize).then(() => undefined).catch(() => undefined));
            }
          }
        }
      }
    }
    await Promise.all(pending);
    if (samples.length) {
      ledger ??= createFidelityLedger(`${source.name} (${chain})`, ctx.config.verifyWarnBps);
      ledger.record(ctx, samples);
    }
  }
  const startRefresh = (ctx: AdapterContext, sizesUsd: readonly number[]): Promise<void> =>
    (inflight ??= refresh(ctx, sizesUsd).catch(() => undefined).finally(() => { inflight = undefined; }));

  const verifyOff = (ctx: AdapterContext, why: string): 'unverifiable' => {
    if (!verifyOffNoted) {
      verifyOffNoted = true;
      ctx.note('venue.verify.unavailable', `${source.name} (${chain}): quotes are not verified by simulation — ${why}`);
    }
    return 'unverifiable';
  };

  /** the simulation could not run (node rate limit, an unfakeable balance):
   *  the leg stays unverified, and the first one of a pass says why. */
  let simDownNoted = false;
  const simDown = (ctx: AdapterContext, why: string): 'unverifiable' => {
    if (!simDownNoted) {
      simDownNoted = true;
      ctx.note('venue.verify.unavailable', `${source.name} (${chain}): some legs could not be simulated (${why}) — they are stored unverified, not as failures`);
    }
    return 'unverifiable';
  };

  /** build the leg's transaction, execute it in a simulation at the head, and
   *  write the outcome onto the cached leg. */
  async function verifyLeg(ctx: AdapterContext, side: 'buy' | 'sell', req: RouteRequest, r: AggregatorRoute, leg: CachedLeg, maxSizeUsd: number): Promise<'done' | 'unverifiable'> {
    if (evm) {
      const built: BuiltTx | RouteFailure = r.tx ?? (source.build ? await enqueue(source, () => source.build!(req, r), true) : { failure: '' });
      if (isFailure(built)) {
        if (!built.failure) return verifyOff(ctx, 'its API offers no executable transaction');
        if (built.rateLimited) { queues.get(source.id)!.pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS; return 'unverifiable'; }
        leg.verifyNote = `its transaction could not be built (${built.failure})`;
        return 'done';
      }
      const [sim] = await gated(chain, () => simulateSwaps(evmClient(ctx), [{
        kind: 'tx', tokenIn: req.tokenIn as Hex, tokenOut: req.tokenOut as Hex, amountIn: req.amountIn,
        to: built.to, data: built.data, spender: built.spender, value: built.value,
      }], { latest: true }));
      // the node refusing the call says nothing about the swap: unverified, not reverted
      if ('failure' in sim && sim.infra) return simDown(ctx, sim.failure);
      const late = tooLate(leg);
      if (late) return simDown(ctx, late);
      if ('failure' in sim) { leg.verifyNote = `its transaction did not execute in simulation (${sim.failure})`; return 'done'; }
      leg.verifyBps = divergenceBps(r.amountOut, sim.out);
      leg.verifyDelayMs = Date.now() - leg.ts; // the simulation has just returned
      if (source.simulatesForFree) leg.gas = sim.gas; // measured, in place of the aggregator's own estimate
      return 'done';
    }
    const conn = ctx.solana;
    if (!conn || !source.buildSolana) return verifyOff(ctx, 'its API offers no swap transaction to simulate');
    // the impersonated wallet holds USDC and SOL, nothing else
    const sellsSol = req.tokenIn === wsolMint;
    if (!sellsSol && req.tokenIn !== usdcMint) { leg.verifyNote = 'not simulated: the simulation wallet holds only USDC and SOL'; return 'unverifiable'; }
    const taker = await findSolanaTaker(conn, BigInt(Math.ceil(ctx.pricer.tokenForUsd('WSOL', maxSizeUsd) * 1.1 * 1e9)), BigInt(Math.round(maxSizeUsd * 1e6)));
    if (!taker) return verifyOff(ctx, 'no funded wallet to impersonate was found (set VERIFY_TAKER_SOLANA)');
    const built = await enqueue(source, () => source.buildSolana!(r, taker, sellsSol), true);
    // a rate limit is the API's budget, not a finding about the quote
    if (isFailure(built) && built.rateLimited) { queues.get(source.id)!.pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS; return 'unverifiable'; }
    if (isFailure(built)) { leg.verifyNote = `its transaction could not be built (${built.failure})`; return 'done'; }
    const sim = await gated(chain, () => simulateSolanaSwap(conn, built.txBase64, taker, req.tokenOut));
    if ('failure' in sim && sim.infra) return simDown(ctx, sim.failure);
    const late = tooLate(leg);
    if (late) return simDown(ctx, late);
    if ('failure' in sim) { leg.verifyNote = `its transaction did not execute in simulation (${sim.failure})`; return 'done'; }
    leg.verifyBps = divergenceBps(r.amountOut, sim.out);
    leg.verifyDelayMs = Date.now() - leg.ts;
    return 'done';
  }

  return {
    chain,
    method: 'api_quote',
    venues: () => (metaBase ? [meta, metaBase] : [meta]),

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
      if (ctx.snapshot) {
        // a pass that is still running near the tick's limit is not waited out:
        // the legs already quoted are served, and the rest say why they are
        // missing — instead of the whole venue being recorded as unanswered
        const pass = startRefresh(ctx, sizesUsd);
        const left = (ctx.snapshot.deadlineAt ?? Infinity) - DEADLINE_MARGIN_MS - Date.now();
        cutShort = Number.isFinite(left) && await Promise.race([pass.then(() => false), sleep(Math.max(0, left)).then(() => true)]);
        if (cutShort) ctx.note('venue.api.degraded', `${source.name} (${chain}): its quotes were still arriving at the snapshot's time limit — the sizes not reached are stored without a value (its API is slow or rate-limiting)`);
      } else void startRefresh(ctx, sizesUsd);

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
      for (const [venue, legs] of [[meta, cache], ...(metaBase ? [[metaBase, cacheBase] as const] : [])] as const) for (const m of markets) {
        const mid = ctx.pricer.pairMid(m.market);
        if (mid <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          const slot: Slot = legs.get(slotKey(m.market, size)) ?? {};
          const use = (side: 'buy' | 'sell', leg?: CachedLeg, why?: string): (CachedLeg & { bps: number }) | null => {
            if (!leg || now - leg.ts > LEG_TTL_MS) {
              ctx.miss?.({ venueId: venue.id, market: m.market, sizeUsd: size, side, status: 'no_quote', reason: why ?? (cutShort ? `${source.name} had not been asked for this size when the snapshot's time limit was reached` : `${source.name} returned no route at this size`) });
              return null;
            }
            const bps = (leg.px / mid - 1) * 1e4;
            if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) {
              ctx.miss?.({ venueId: venue.id, market: m.market, sizeUsd: size, side, status: 'out_of_band', px: leg.px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
              return null;
            }
            return { ...leg, bps };
          };
          const a = use('buy', slot.ask, slot.askWhy), b = use('sell', slot.bid, slot.bidWhy);
          if (!a && !b) continue;
          const row: QuoteRow = {
            venueId: venue.id, market: m.market, sizeUsd: size,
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
          if (a?.verifyBps !== undefined) row.verifyAskBps = a.verifyBps;
          if (b?.verifyBps !== undefined) row.verifyBidBps = b.verifyBps;
          if (a?.verifyDelayMs !== undefined) { row.verifyAskQuoteTs = a.ts; row.verifyAskDelayMs = a.verifyDelayMs; }
          if (b?.verifyDelayMs !== undefined) { row.verifyBidQuoteTs = b.ts; row.verifyBidDelayMs = b.verifyDelayMs; }
          if (a?.verifyNote) row.verifyAskNote = a.verifyNote;
          if (b?.verifyNote) row.verifyBidNote = b.verifyNote;
          if (a && b) row.spreadBps = a.bps - b.bps; else row.oneSided = true;
          rows.push(row);
        }
      }
      return rows;
    },
  };
}
