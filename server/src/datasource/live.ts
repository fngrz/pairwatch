import { BaseSource, type TickCapture } from './index.js';
import {
  MARKETS, SIZES_USD, ASSETS, CHAINS, SIM_DIVERGENCE_BPS, pairsOnChain,
  type ChainId, type DataSourceMode, type MarketState, type QuoteSnapshot, type QuoteRow, type ChainStatus,
  REF_SOURCES, REF_SOURCE_NAME, type RefSource, type SnapshotQuote, type TickChain, type RefDetail,
} from '@shared';
import { config } from '../config.js';
import { allChains, pinClient, type ChainContext } from '../chain/rpc.js';
import { createSolanaContext, type SolanaContext } from '../chain/solana.js';
import { UsdPricer } from '../pricer.js';
import { NoteBuffer, scrubNote } from '../notes.js';
import { simDivergenceBps, toSnapshotRows } from '../collector/rows.js';
import { simulateSwaps, type SwapSimResult } from '../chain/swap-sim.js';
import { collectCex } from '../cex-depth.js';
import { readGasPricing, readTxDataCosts, type GasPricing, type TxDataCost } from '../chain/gas.js';
import { readSolanaSwapFee } from '../chain/solana-fee.js';
import { annotateCex } from '../util.js';
import { ADAPTERS, REFERENCES, venueMeta, validateRegistry } from '../venues/registry.js';
import type { AdapterContext, QuoteMiss, SwapIntent, VenueAdapter } from '../venues/adapter.js';

/** how long a chain's head read (block, timestamp, gas price) may take before
 *  the chain is recorded as down for the tick. */
const HEAD_READ_LIMIT_MS = 20_000;

/** `p`, or a rejection after `ms`. An RPC client is not guaranteed to time out
 *  on its own (seen 2026-11-27: a head read that never answered held a tick
 *  open past its limit and blocked the next one) — nothing a tick awaits may
 *  be unbounded. */
export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${what}: no answer in ${Math.round(ms / 1000)}s`)), ms); });
  return Promise.race([p, limit]).finally(() => { if (timer) clearTimeout(timer); });
}

/** Reference-feed starvation lifecycle for the base assets.
 *
 * A starved base asset hides its pairs (no reference rows, no bps anchors), so
 * the warning must be LOUD — but it must also CLEAR when the feed recovers.
 * Control flow is pure with injected note sinks so the transitions are
 * unit-tested without standing up a live source (see reference-notes.test.ts).
 */
export function checkReferenceStarvation(
  assets: readonly { key: string; cex: string; cexSymbol: string; symbol: string }[],
  midOf: (key: string) => number,
  starvedSince: Map<string, number>,
  now: number,
  io: { warn: (m: string) => void; clear: (m: string) => void; announce: (m: string) => void },
): void {
  for (const a of assets) {
    const warning = `${a.cex} feed has no ${a.cexSymbol} mid — ${a.symbol} pairs are hidden (reference unavailable)`;
    if (midOf(a.key) <= 0) {
      if (!starvedSince.has(a.key)) starvedSince.set(a.key, now);
      io.warn(warning);
      continue;
    }
    const since = starvedSince.get(a.key);
    if (since === undefined) continue; // healthy all along — nothing to say
    starvedSince.delete(a.key);
    // clear() must be handed the EXACT string warn() emitted, or the stale
    // warning survives the recovery — that is the bug this function exists for.
    io.clear(warning);
    const mins = Math.max(1, Math.round((now - since) / 60_000));
    io.announce(`${a.cex} feed recovered: ${a.cexSymbol} mid is back — ${a.symbol} pairs visible again (hidden for ~${mins}m)`);
  }
}

/** the human part of an RPC error: viem appends the URL, request body and
 *  version to its message — none of which belongs in a dashboard overlay. */
export function briefError(e: unknown): string {
  const err = e as { shortMessage?: unknown; details?: unknown; message?: unknown };
  const short = typeof err?.shortMessage === 'string' ? err.shortMessage : String(err?.message ?? e).split('\n')[0];
  const details = typeof err?.details === 'string' && err.details && !short.includes(err.details) ? ` — ${err.details}` : '';
  return scrubNote(`${short.replace(/\.$/, '')}${details}`);
}

/** Consecutive empty quote cycles before a venue is called dark. At the 1s
 *  quote cadence that is ~20s: long enough that one RPC blip inside a venue's
 *  own multicall is not an outage, short enough to catch the real thing. */
export const QUOTE_DARK_CYCLES = 20;

/**
 * A venue that has stopped quoting — the CORE's backstop.
 *
 * Returning no rows is how a venue leaves the Execution grid, and by itself it
 * says nothing: a venue switching itself off and an adapter whose ABI drifted
 * look identical. Adapters that can dig out a reason do (venues/quote-health.ts)
 * and this stands down for them, but the check lives here so a venue going dark
 * is reported whether or not its adapter's author thought about it.
 */
export function checkQuoteOutage(
  venues: readonly { id: string; name: string }[],
  rowsFor: (id: string) => number,
  emptyRuns: Map<string, number>,
  dark: Set<string>,
  io: { warn: (id: string, m: string) => void; announce: (id: string, m: string) => void; explained: (id: string) => boolean },
): void {
  for (const v of venues) {
    if (rowsFor(v.id) > 0) {
      emptyRuns.set(v.id, 0);
      if (dark.delete(v.id)) io.announce(v.id, `${v.name} is quoting again`);
      continue;
    }
    const run = (emptyRuns.get(v.id) ?? 0) + 1;
    emptyRuns.set(v.id, run);
    if (run < QUOTE_DARK_CYCLES || dark.has(v.id)) continue;
    if (io.explained(v.id)) continue;
    dark.add(v.id); // only ever holds venues this check itself reported
    io.warn(v.id, `${v.name} is not quoting — no rows for ${run} consecutive cycles (venue offline, or its adapter no longer matches the contract)`);
  }
}

/**
 * LiveDataSource — real chain RPCs (one per tracked chain) + the CEX reference.
 * Its main job is `collectTick`: one block-pinned, reference-frozen snapshot of
 * every adapter per quarter hour, stored by the collector. With LIVE_STREAM=1
 * it ALSO polls every adapter's quote() at the 5s cadence and streams the
 * merged matrix. Entirely venue-agnostic: every venue is a registered adapter
 * and the core only ever sees `venueId`.
 *
 * A dead chain degrades (its venues emit no rows, an amber note explains why)
 * instead of killing the service; boot fails only when EVERY chain is down.
 */
export class LiveDataSource extends BaseSource {
  readonly mode: DataSourceMode = 'live';

  private pricer = new UsdPricer((key) => REFERENCES.assetUsd(key), (market) => REFERENCES.midForPair(market));
  /** EVM chains that passed the boot probe — the only ones polled. */
  private liveChains: ChainContext[] = [];
  /** the Solana context, present when its probe passed (built only if a
   *  registered adapter reads 'solana'). */
  private solanaCtx?: SolanaContext;
  private blockByChain = new Map<ChainId, number>();
  /** shared infra handed to every adapter, built once PER ADAPTER so notes
   *  carry the right venue id and reads hit the adapter's own chain. */
  private ctxCache = new WeakMap<VenueAdapter, AdapterContext>();
  private ctxFor(a: VenueAdapter): AdapterContext {
    let ctx = this.ctxCache.get(a);
    if (!ctx) {
      const venue = a.venues()[0]?.id;
      const base = {
        pricer: this.pricer,
        config,
        note: (code: Parameters<NoteBuffer['note']>[0], msg: string) => this.noteOnce(code, msg, venue),
      };
      if (a.chain === 'solana') {
        const sol = this.solanaCtx;
        if (!sol) throw new Error(`no live chain context for 'solana'`);
        // delegate per-property so a primary→backup failover after ctx creation
        // is picked up by adapters transparently.
        const conn = new Proxy({}, {
          get: (_t, p) => {
            const c = sol.conn() as any;
            const v = c[p];
            return typeof v === 'function' ? v.bind(c) : v;
          },
        }) as import('@solana/web3.js').Connection;
        ctx = { ...base, solana: conn };
      } else {
        const chain = this.liveChains.find((c) => c.id === a.chain);
        if (!chain) throw new Error(`no live chain context for '${a.chain}'`);
        ctx = { ...base, client: chain.client };
      }
      this.ctxCache.set(a, ctx);
    }
    return ctx;
  }

  private quotes: QuoteSnapshot = { ts: 0, rows: [] };
  private bootMs = Date.now();
  private quoteTimer?: ReturnType<typeof setTimeout>;
  private loopStopped = false;
  private rediscoverTimer?: ReturnType<typeof setInterval>;
  private notes = new NoteBuffer();
  private starvedSince = new Map<string, number>();
  private quoteEmptyRuns = new Map<string, number>();
  private quoteDark = new Set<string>();

  async start(): Promise<void> {
    validateRegistry();

    // Probe every configured chain; a dead chain degrades the venues on it
    // (loud note), a fully dead board is fatal.
    const probes = await Promise.all(allChains().map(async (c) => ({ c, probe: await c.probe() })));
    for (const { c, probe } of probes) {
      if (probe.ok) {
        this.liveChains.push(c);
        this.blockByChain.set(c.id, probe.block);
        // RPC failover events (switch / all-down / recovery) land in state.notes.
        c.onRpcEvent((e) => this.noteOnce(e.code, `[${c.id}] ${e.msg}`));
      } else {
        this.noteOnce('chain.down', `${CHAINS[c.id].name} RPC sanity check failed (${probe.reason}) — its venues are offline this run`);
      }
    }
    // Solana rides its own (non-viem) context — built only when a registered
    // adapter actually reads it.
    if (ADAPTERS.some((a) => a.chain === 'solana')) {
      const sol = createSolanaContext();
      const probe = await sol.probe();
      if (probe.ok) {
        this.solanaCtx = sol;
        this.blockByChain.set('solana', probe.block);
      } else {
        this.noteOnce('chain.down', `Solana RPC sanity check failed (${probe.reason}) — its venues are offline this run`);
      }
    }
    if (!this.liveChains.length && !this.solanaCtx) throw new Error('no chain RPC passed the boot sanity check. Set DATA_SOURCE=sim to run offline.');

    await REFERENCES.start();
    for (const a of this.pollableAdapters()) {
      try { await a.discover(this.ctxFor(a)); }
      catch (e) { this.note('venue.discovery.failed', `${a.venues()[0]?.name ?? 'venue'} discovery failed: ${(e as Error).message}`, a.venues()[0]?.id); }
    }

    if (config.liveStream) {
      await this.poll().catch(() => undefined);
      this.scheduleLoop();
    }
    this.rediscoverTimer = setInterval(() => { void this.rediscover(); }, config.rediscoverMs);
  }

  stop(): void {
    this.loopStopped = true;
    if (this.quoteTimer) clearTimeout(this.quoteTimer);
    if (this.rediscoverTimer) clearInterval(this.rediscoverTimer);
    REFERENCES.stop();
  }

  /** adapters whose chain passed the boot probe. */
  private pollableAdapters(): VenueAdapter[] {
    const live = new Set<ChainId>(this.liveChains.map((c) => c.id));
    if (this.solanaCtx) live.add('solana');
    return ADAPTERS.filter((a) => live.has(a.chain));
  }

  /** Periodically re-run each adapter's discover() so mid-run or missed pool
   *  state self-heals from its authoritative source. Adapters merge (never
   *  wipe) their cache, so a transient failure here is harmless. */
  private async rediscover(): Promise<void> {
    for (const a of this.pollableAdapters()) {
      try { await a.discover(this.ctxFor(a)); }
      catch (e) { this.noteOnce('venue.discovery.failed', `${a.venues()[0]?.name ?? 'venue'} re-discovery failed: ${(e as Error).message}`, a.venues()[0]?.id); }
    }
  }

  getState(): MarketState {
    const chains: ChainStatus[] = allChains().map((c) => ({
      id: c.id,
      name: CHAINS[c.id].name,
      block: this.blockByChain.get(c.id) ?? 0,
      rpc: this.liveChains.includes(c) ? c.rpcStatus() : { active: 'none', degraded: false, down: true },
    }));
    if (ADAPTERS.some((a) => a.chain === 'solana')) {
      chains.push({
        id: 'solana', name: CHAINS.solana.name,
        block: this.blockByChain.get('solana') ?? 0,
        rpc: this.solanaCtx ? this.solanaCtx.rpcStatus() : { active: 'none', degraded: false, down: true },
      });
    }
    return {
      chains,
      takerBps: config.binanceTakerBps,
      markets: [...MARKETS], sizesUsd: [...SIZES_USD],
      quoteCadenceMs: config.quoteIntervalMs, source: 'live', venues: venueMeta(), notes: this.notes.list(),
    };
  }
  getQuotes(): QuoteSnapshot { return this.quotes; }

  raise(code: Parameters<NoteBuffer['note']>[0], msg: string, venue?: string): void { this.notes.note(code, msg, venue); }
  private note(code: Parameters<NoteBuffer['note']>[0], msg: string, venue?: string): void { this.notes.note(code, msg, venue); }
  private noteOnce(code: Parameters<NoteBuffer['note']>[0], msg: string, venue?: string): void { this.notes.noteOnce(code, msg, venue); }
  private dropNote(code: Parameters<NoteBuffer['note']>[0], msg: string, venue?: string): void { this.notes.drop(code, msg, venue); }

  /** keep only rows whose venueId is one this adapter declared. */
  private ownVenues(a: VenueAdapter, rows: QuoteRow[]): QuoteRow[] {
    const allowed = new Set(a.venues().map((v) => v.id));
    return rows.filter((r) => {
      if (allowed.has(r.venueId)) return true;
      this.noteOnce('venue.foreign', `${a.venues()[0]?.name ?? 'adapter'} emitted a quote for foreign venue '${r.venueId}' — dropped`, a.venues()[0]?.id);
      return false;
    });
  }

  // ── snapshot tick ─────────────────────────────────────────────────────────
  /** A chain that failed its probe at boot must not stay dark for the life of
   *  a collector that runs for days: re-probe before each tick and adopt the
   *  ones that came back. Bounded — a probe still hanging is left to finish in
   *  the background and is adopted by a later tick. */
  private reviving = new Set<ChainId>();
  private async reviveChains(): Promise<void> {
    const wanted = new Set(ADAPTERS.map((a) => a.chain));
    const jobs: Promise<void>[] = [];
    for (const c of allChains()) {
      if (!wanted.has(c.id) || this.liveChains.includes(c) || this.reviving.has(c.id)) continue;
      this.reviving.add(c.id);
      jobs.push((async () => {
        try {
          const probe = await c.probe();
          if (!probe.ok) return;
          this.liveChains.push(c);
          this.blockByChain.set(c.id, probe.block);
          c.onRpcEvent((e) => this.noteOnce(e.code, `[${c.id}] ${e.msg}`));
          this.note('chain.recovered', `${CHAINS[c.id].name} RPC is serving — its venues are back`);
          for (const a of ADAPTERS.filter((x) => x.chain === c.id)) await a.discover(this.ctxFor(a)).catch(() => undefined);
        } finally {
          this.reviving.delete(c.id);
        }
      })());
    }
    if (wanted.has('solana') && !this.solanaCtx && !this.reviving.has('solana')) {
      this.reviving.add('solana');
      jobs.push((async () => {
        try {
          const sol = createSolanaContext();
          const probe = await sol.probe();
          if (!probe.ok) return;
          this.solanaCtx = sol;
          this.blockByChain.set('solana', probe.block);
          this.note('chain.recovered', 'Solana RPC is serving — its venues are back');
        } finally {
          this.reviving.delete('solana');
        }
      })());
    }
    if (jobs.length) await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, 15_000))]);
  }

  /** venues whose simulated swaps currently disagree with their quoter. */
  private simDiverging = new Set<string>();

  /**
   * Execute every quoted leg's real swap at the pinned block (chain/swap-sim.ts)
   * and compare each output with what the quoter promised. Returns the results
   * keyed for toSnapshotRows; never throws — a simulation that cannot run
   * leaves the rows on the quoter's gas estimate, and says so.
   */
  private async simulateChain(
    client: import('viem').PublicClient, deadlineAt: number,
    work: readonly { a: VenueAdapter; swaps: readonly SwapIntent[] }[],
    chain: ChainId, gas: GasPricing | undefined,
  ): Promise<Map<VenueAdapter, Map<string, SwapSimResult>>> {
    const out = new Map<VenueAdapter, Map<string, SwapSimResult>>();
    const flat = work.flatMap((w) => w.swaps.map((s) => ({ a: w.a, s })));
    if (!flat.length) return out;
    let results: SwapSimResult[];
    /** legs whose router transaction would not run and were measured pool-direct instead. */
    const fellBack = new Map<VenueAdapter, { n: number; why: string }>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      results = await Promise.race([
        (async () => {
          const first = await simulateSwaps(client, flat.map((f) => f.s.leg));
          // a router leg that failed: the pool-direct swap behind it still
          // gives a measured (router-less) gas figure
          const retry = first.flatMap((r, i) => ('failure' in r && flat[i].s.fallback ? [i] : []));
          if (retry.length) {
            const second = await simulateSwaps(client, retry.map((i) => flat[i].s.fallback!));
            retry.forEach((i, k) => {
              if ('failure' in second[k]) return;
              const f = fellBack.get(flat[i].a) ?? { n: 0, why: (first[i] as { failure: string }).failure };
              fellBack.set(flat[i].a, { n: f.n + 1, why: f.why });
              first[i] = second[k];
            });
          }
          // what each simulated transaction's own data costs
          const withTx = first.flatMap((r, i) => ('tx' in r && r.tx ? [{ i, tx: r.tx }] : []));
          if (gas && withTx.length) {
            const costs = await readTxDataCosts(client, chain, gas, withTx.map((w) => w.tx)).catch(() => null);
            let missed = 0;
            withTx.forEach((w, k) => {
              const c = costs?.[k];
              if (c) (first[w.i] as { txCost?: TxDataCost }).txCost = c; else missed++;
            });
            if (missed) this.noteOnce('venue.api.degraded', `[${chain}] the data cost of ${missed} of ${withTx.length} swap transactions could not be read — those rows carry the chain's representative figure`);
          }
          return first;
        })(),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('tick time limit reached')), Math.max(0, deadlineAt - Date.now())); }),
      ]);
    } catch (e) {
      const why = scrubNote((e as Error).message);
      results = flat.map(() => ({ failure: why }));
    } finally {
      if (timer) clearTimeout(timer);
    }

    for (const { a } of work) {
      const venue = a.venues()[0];
      if (!venue) continue;
      const mine = flat.map((f, i) => ({ ...f, r: results[i] })).filter((f) => f.a === a);
      if (!mine.length) continue;
      const map = new Map<string, SwapSimResult>();
      let worst: { bps: number; s: SwapIntent } | undefined;
      let failure: string | undefined;
      for (const { s, r } of mine) {
        map.set([s.market, s.sizeUsd, s.side].join('|'), r);
        if ('failure' in r) { failure ??= r.failure; continue; }
        const bps = simDivergenceBps(s.quotedOut, r.out);
        if (!worst || Math.abs(bps) > Math.abs(worst.bps)) worst = { bps, s };
      }
      out.set(a, map);
      // the quoter and the executed swap should agree to rounding — a gap is
      // reported, never hidden (and its end is announced, never silent).
      const fb = fellBack.get(a);
      if (fb) this.noteOnce('venue.sim.unavailable', venue.name + ': the router transaction of ' + fb.n + ' of ' + mine.length + ' legs could not be simulated (' + fb.why + ") — their gas is the pool-direct swap, without the router's share", venue.id);
      if (failure) this.noteOnce('venue.sim.unavailable', venue.name + ': some legs could not be simulated (' + failure + ") — their gas falls back to the quoter's estimate", venue.id);
      if (worst && Math.abs(worst.bps) > SIM_DIVERGENCE_BPS) {
        if (!this.simDiverging.has(venue.id)) {
          this.simDiverging.add(venue.id);
          const leg = worst.s.side + ' ' + worst.s.market + ' at ' + worst.s.sizeUsd + ' USD';
          this.note('venue.sim.divergence', venue.name + ': the executed swap returns ' + Math.abs(worst.bps).toFixed(2) + 'bps ' + (worst.bps > 0 ? 'LESS' : 'more') + ' than its quoter (' + leg + ") — the stored price is the quoter's", venue.id);
        }
      } else if (worst && this.simDiverging.delete(venue.id)) {
        this.note('venue.sim.recovered', venue.name + ': executed swaps match the quoter again (worst leg ' + Math.abs(worst.bps).toFixed(2) + 'bps)', venue.id);
      }
    }
    return out;
  }

  /** why a venue is dark, when it (or the core) has said so and has not
   *  announced a recovery since. */
  private darkReason(venueId: string): string | undefined {
    const last = this.notes.list().filter((n) => n.venue === venueId && (n.code === 'venue.quote.unavailable' || n.code === 'venue.quote.recovered')).at(-1);
    return last?.code === 'venue.quote.unavailable' ? last.msg : undefined;
  }

  /**
   * One snapshot of every chain. Two things are read ONCE and shared by every
   * venue, so rows of one tick are comparable with each other:
   *
   *  - each chain's head: the block number read at the start is pinned onto
   *    the client the chain's adapters get (pinClient), so all their
   *    multicalls and eth_calls read that one block;
   *  - the CEX reference AT THAT BLOCK'S TIMESTAMP: the composite (Binance,
   *    Coinbase, OKX, Kraken) is looked up in the per-second record at the block's own
   *    time, frozen, and handed to the chain's adapters as their pricer. The
   *    question each row answers is "how far was the on-chain price from the
   *    reference at the same moment" — so the reference is per chain, not per
   *    tick.
   *
   * Jupiter/Rialto are HTTP APIs and cannot be pinned; their rows carry
   * method 'api_quote' and no block number, and each is measured against the
   * reference at the QUOTE'S own timestamp.
   */
  async collectTick(tickTs: number, deadlineAt: number): Promise<TickCapture> {
    await within(this.reviveChains(), HEAD_READ_LIMIT_MS, 'reviving dead chains').catch(() => undefined);

    // a tick collected right at boot must not run before the reference feeds
    // have a price (seen 2026-11-27: every pair on three chains stored as
    // `no_reference`). Give them a few seconds; a feed that is really down
    // still degrades to the other source, or to no_reference, after that.
    for (let waited = 0; waited < 15_000 && MARKETS.some((m) => REFERENCES.refForPair(m)?.status !== 'ok'); waited += 500) {
      await new Promise((r) => setTimeout(r, 500));
    }
    const refReadAt = Date.now();
    const chainIds = [...new Set(ADAPTERS.map((a) => a.chain))];
    // backstop: whatever a chain awaits, it answers by the tick's limit (+ a
    // grace period for the simulations and row building) or is recorded down.
    // the same trade on a centralised exchange: every order book walked now,
    // beside the chains (it shares nothing with them and never holds them up)
    const cex = collectCex(config.sizesUsd).catch(() => []);
    const results = await Promise.all(chainIds.map((id) =>
      within(this.collectChain(id, tickTs, deadlineAt), Math.max(0, deadlineAt - Date.now()) + 60_000, `${id} collection`)
        .catch((e) => this.chainFailed(id, `no answer from the chain before the tick time limit (${briefError(e)})`))));
    this.noteReferenceHealth(results.map((r) => r.chain));
    return { refReadAt, chains: results.map((r) => r.chain), rows: results.flatMap((r) => r.rows), bench: await cex };
  }

  /** every expected row of a chain, failed for one shared reason. */
  private chainFailed(id: ChainId, reason: string): { chain: TickChain; rows: SnapshotQuote[] } {
    const { mids } = this.freezeReference();
    const markets = pairsOnChain(id), sizes = config.sizesUsd;
    return {
      chain: { chain: id, blockNumber: null, blockTs: null, status: 'rpc_down', reason, rpcCalls: null },
      rows: ADAPTERS.filter((a) => a.chain === id).flatMap((a) => a.venues().flatMap((venue) => toSnapshotRows({
        venue, chain: id, method: a.method ?? 'quoter', markets, sizes, rows: [], misses: [], error: reason, mids, blockNumber: null,
      }))),
    };
  }

  /** the frozen reference for one moment: every market's composite (with its
   *  provenance) and every asset's USD price. `atTs` undefined = live. */
  private freezeReference(atTs?: number): { refs: Map<string, RefDetail>; mids: Map<string, number>; pricer: UsdPricer } {
    const refs = new Map<string, RefDetail>();
    for (const m of MARKETS) { const r = REFERENCES.refForPair(m, atTs); if (r) refs.set(m, r); }
    const mids = new Map<string, number>(MARKETS.map((m) => [m, refs.get(m)?.mid ?? 0]));
    const usd = new Map<string, number>(Object.keys(ASSETS).map((k) => [k, REFERENCES.assetUsdAt(k, atTs)]));
    return { refs, mids, pricer: new UsdPricer((k) => usd.get(k) ?? 0, (m) => mids.get(m) ?? 0) };
  }

  /** market → the degraded status last announced (absent = healthy). */
  private refDegraded = new Map<string, RefDetail['status']>();
  /** a reference formed from one source, or from two that disagree, is still a
   *  reference — but it must be said, and its recovery announced. */
  private noteReferenceHealth(chains: readonly TickChain[]): void {
    const worst = new Map<string, RefDetail>();
    for (const c of chains) for (const [m, r] of Object.entries(c.refs ?? {})) {
      const cur = worst.get(m);
      if (!cur || (cur.status === 'ok' && r.status !== 'ok')) worst.set(m, r);
    }
    for (const [m, r] of worst) {
      const was = this.refDegraded.get(m);
      const names = (ks: readonly RefSource[]): string => ks.map((k) => REF_SOURCE_NAME[k]).join(', ');
      const live = REF_SOURCES.filter((k) => r.sources[k] != null);
      if (r.status === 'ok') {
        if (was) { this.refDegraded.delete(m); this.note('reference.recovered', `${m}: the reference sources agree again (${names(live)})`); }
        continue;
      }
      if (was === r.status) continue;
      this.refDegraded.set(m, r.status);
      this.note('reference.degraded', r.status === 'single'
        ? `${m}: reference is ${names(live)} only — no other source has a mid`
        : `${m}: ${names(r.outliers ?? [])} more than ${config.refDivergenceBps} bps from the other sources — left out of the reference`);
    }
  }

  private async collectChain(
    id: ChainId, tickTs: number, deadlineAt: number,
  ): Promise<{ chain: TickChain; rows: SnapshotQuote[] }> {
    const adapters = ADAPTERS.filter((a) => a.chain === id);
    const markets = pairsOnChain(id);
    const sizes = config.sizesUsd;
    /** every venue of the chain failed for one shared reason. */
    const allFailed = (status: TickChain['status'], reason: string, blockNumber: number | null = null, blockTs: number | null = null, rpcCalls: number | null = null) => {
      const live = this.freezeReference(); // no block to align to: the live reference
      return {
        chain: { chain: id, blockNumber, blockTs, status, reason, rpcCalls },
        rows: adapters.flatMap((a) => a.venues().flatMap((venue) => toSnapshotRows({
          venue, chain: id, method: a.method ?? 'quoter', markets, sizes, rows: [], misses: [], error: reason, mids: live.mids, blockNumber: null,
        }))),
      };
    };

    const evm = this.liveChains.find((c) => c.id === id);
    const sol = id === 'solana' ? this.solanaCtx : undefined;
    if (!evm && !sol) return allFailed('rpc_down', 'RPC down at this tick');
    const calls0 = evm?.rpcCalls() ?? 0;

    // the head, read ONCE — everything below is pinned to it.
    let blockNumber: bigint;
    let blockTs: number | null = null;
    let gas: GasPricing | undefined;
    let flatGasUsd: number | undefined;
    let ref = this.freezeReference();
    let refTs: number | null = null;
    try {
      if (evm) {
        blockNumber = await within(evm.client.getBlockNumber({ cacheTime: 0 }), HEAD_READ_LIMIT_MS, 'head block read');
        const block = await within(evm.client.getBlock({ blockNumber }), HEAD_READ_LIMIT_MS, 'block read').catch(() => null);
        blockTs = block ? Number(block.timestamp) * 1000 : null;
        // the reference AT this block's timestamp (live when the block has none)
        refTs = blockTs ?? Date.now();
        ref = this.freezeReference(refTs);
        const pricer = ref.pricer;
        // gas is priced at the SAME pinned block as the quotes it is added to
        const nativeUsd = CHAINS[id].nativeSymbol === 'ETH' ? pricer.usdPerToken('WETH') : pricer.usdPerToken(`W${CHAINS[id].nativeSymbol}`);
        gas = await within(readGasPricing(pinClient(evm.client, blockNumber), id, blockNumber, block?.baseFeePerGas, nativeUsd), HEAD_READ_LIMIT_MS, 'gas price read').catch(() => undefined);
        if (gas && gas.priceMethod !== 'block_median') this.noteOnce('venue.api.degraded', `[${id}] block receipts unreadable or empty — gas is priced at the ${gas.priceMethod === 'base_fee' ? 'base fee, without tips' : "node's gas price"}`);
        if (gas?.l1Error) this.noteOnce('venue.api.degraded', `[${id}] L1 data fee unreadable (${scrubNote(gas.l1Error)}) — gas is priced without it`);
      } else {
        // Solana: what recent swaps actually paid to be sent — signature fee,
        // priority fee and Jito tip (chain/solana-fee.ts) — one figure per tick.
        const slot = await within(sol!.getSlot(), HEAD_READ_LIMIT_MS, 'slot read');
        blockNumber = BigInt(slot);
        blockTs = await within(sol!.conn().getBlockTime(slot), HEAD_READ_LIMIT_MS, 'slot time read').then((t) => (t ? t * 1000 : null)).catch(() => null);
        refTs = blockTs ?? Date.now();
        ref = this.freezeReference(refTs);
        const fee = await readSolanaSwapFee(sol!.conn().rpcEndpoint, slot);
        if (fee.method === 'signature_fee') this.noteOnce('venue.api.degraded', `[${id}] recent swap fees unreadable — Solana rows carry the bare signature fee, without priority fee or tip`);
        flatGasUsd = fee.lamports * 1e-9 * ref.pricer.usdPerToken('WSOL');
      }
    } catch (e) {
      return allFailed('rpc_down', `RPC down at this tick (${briefError(e)})`);
    }
    this.blockByChain.set(id, Number(blockNumber));
    const { pricer, mids } = ref;
    /** an API quote has no block: its reference is the one at its own timestamp. */
    const midAt = (market: string, ts: number): number => REFERENCES.refForPair(market, ts)?.mid ?? 0;

    const failed: string[] = [];
    const runAdapter = async (a: VenueAdapter) => {
      const misses: QuoteMiss[] = [];
      const swaps: SwapIntent[] = [];
      let rows: QuoteRow[] = [];
      let error: string | undefined;
      try {
        const base = this.ctxFor(a);
        const ctx: AdapterContext = {
          ...base, pricer,
          ...(evm ? { client: pinClient(evm.client, blockNumber) } : {}),
          snapshot: { tickTs, deadlineAt, ...(evm ? { blockNumber } : {}) },
          miss: (m) => misses.push(m),
          swap: (s) => swaps.push(s),
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error('tick time limit reached before this venue answered')), Math.max(0, deadlineAt - Date.now()));
        });
        try { rows = this.ownVenues(a, await Promise.race([a.quote(ctx, sizes), timeout])); }
        finally { if (timer) clearTimeout(timer); }
      } catch (e) {
        error = scrubNote((e instanceof Error && e.message) || String(e ?? '') || 'quote failed');
        failed.push(a.venues()[0]?.name ?? 'venue');
      }
      return { a, rows, misses, swaps, error };
    };
    // API-quoted venues (the routers) take minutes: a paced queue of calls per
    // leg. The on-chain venues answer in seconds, and their swaps are
    // simulated AS SOON AS THEY HAVE, beside the routers and not after them —
    // a router that runs to the tick's limit must not cost the pools their
    // simulation (seen 2026-12-10: KyberSwap ran out the five minutes on BNB
    // Chain and every pool there fell back to its quoter's gas estimate).
    const isApi = (a: VenueAdapter): boolean => (a.method ?? 'quoter') === 'api_quote';
    const apiQuoted = Promise.all(adapters.filter(isApi).map(runAdapter));
    const chainQuoted = await Promise.all(adapters.filter((a) => !isApi(a)).map(runAdapter));
    // the real swap behind every quoted leg, at the same pinned block
    const sims = evm ? await this.simulateChain(pinClient(evm.client, blockNumber), deadlineAt, chainQuoted, id, gas) : new Map<VenueAdapter, Map<string, SwapSimResult>>();
    const quoted = [...chainQuoted, ...(await apiQuoted)];

    const perAdapter = quoted.map(({ a, rows, misses, error }) => {
      const pinned = evm && (a.method ?? 'quoter') === 'quoter' ? Number(blockNumber) : null;
      return a.venues().flatMap((venue) => toSnapshotRows({
        venue, chain: id, method: a.method ?? 'quoter', markets, sizes,
        rows: rows.filter((r) => r.venueId === venue.id), misses: misses.filter((m) => !m.venueId || m.venueId === venue.id), error,
        darkReason: this.darkReason(venue.id), mids, blockNumber: pinned,
        ...((a.method ?? 'quoter') === 'api_quote' ? { midAt } : {}),
        gas, sims: sims.get(a), ...(flatGasUsd !== undefined && flatGasUsd > 0 ? { flatGasUsd } : {}),
      }));
    });

    return {
      chain: {
        chain: id, blockNumber: Number(blockNumber), blockTs,
        status: failed.length ? 'partial' : 'ok',
        reason: failed.length ? `no answer from ${failed.join(', ')}` : null,
        rpcCalls: evm ? evm.rpcCalls() - calls0 : null,
        refTs,
        refs: Object.fromEntries(markets.flatMap((m) => { const r = ref.refs.get(m); return r ? [[m, r] as const] : []; })),
      },
      rows: perAdapter.flat(),
    };
  }

  // ── poll loop ─────────────────────────────────────────────────────────────
  /** one self-scheduling pass; a pass can never overlap itself. Cadence is
   *  max(interval, pass duration) — never rounded up to interval multiples. */
  private scheduleLoop(delay?: number): void {
    if (this.loopStopped) return;
    this.quoteTimer = setTimeout(async () => {
      const t0 = Date.now();
      try { await this.poll(); } catch { /* keep ticking */ }
      this.scheduleLoop(Math.max(0, config.quoteIntervalMs - (Date.now() - t0)));
    }, delay ?? config.quoteIntervalMs);
  }

  private async poll(): Promise<void> {
    const now = Date.now();
    // Surface a starving reference feed LOUDLY: with no base mid there are no
    // reference rows and no venue bps anchors for that asset's pairs — they
    // silently vanish from the UI otherwise. Grace period covers cold start.
    if (now - this.bootMs > 60_000) {
      checkReferenceStarvation(Object.values(ASSETS), (k) => REFERENCES.assetUsd(k), this.starvedSince, now, {
        warn: (m) => this.noteOnce('reference.starved', m),
        clear: (m) => this.dropNote('reference.starved', m),
        announce: (m) => this.note('reference.recovered', m),
      });
    }

    const adapters = this.pollableAdapters();
    // per-chain head + every adapter's quote, all concurrently. A thrown quote
    // is a degradation like any other — swallowed with a note, never fatal.
    const [heads, venueRowsNested] = await Promise.all([
      Promise.all([
        ...this.liveChains.map(async (c) => {
          try { return { id: c.id, block: Number(await c.client.getBlockNumber()) }; }
          catch { return { id: c.id, block: this.blockByChain.get(c.id) ?? 0 }; }
        }),
        ...(this.solanaCtx ? [(async () => {
          try { return { id: 'solana' as ChainId, block: await this.solanaCtx!.getSlot() }; }
          catch { return { id: 'solana' as ChainId, block: this.blockByChain.get('solana') ?? 0 }; }
        })()] : []),
      ]),
      Promise.all(adapters.map(async (a) => {
        const rows = await a.quote(this.ctxFor(a), config.sizesUsd).catch((e) => {
          const why = (e instanceof Error && e.message) || String(e ?? '') || 'no reason given';
          this.noteOnce('venue.quote.unavailable', `${a.venues()[0]?.name ?? 'venue'} quote failed: ${why}`, a.venues()[0]?.id);
          return [] as QuoteRow[];
        });
        return this.ownVenues(a, rows);
      })),
    ]);
    for (const h of heads) this.blockByChain.set(h.id, h.block);
    const venueRows = venueRowsNested.flat();

    // A venue that stopped quoting vanishes from the grid silently otherwise.
    // Skipped during boot warmup (references start cold) and while a chain's
    // RPC is degraded (everything on it is empty and the rpc.* note says why).
    if (now - this.bootMs > 60_000) {
      const degraded = new Set<ChainId>(this.liveChains.filter((c) => c.rpcStatus().degraded || c.rpcStatus().down).map((c) => c.id));
      if (this.solanaCtx?.rpcStatus().degraded) degraded.add('solana');
      const counts = new Map<string, number>();
      for (const r of venueRows) counts.set(r.venueId, (counts.get(r.venueId) ?? 0) + 1);
      const quoting = adapters.filter((a) => !degraded.has(a.chain)).map((a) => a.venues()[0]).filter(Boolean);
      checkQuoteOutage(quoting, (id) => counts.get(id) ?? 0, this.quoteEmptyRuns, this.quoteDark, {
        warn: (id, m) => this.noteOnce('venue.quote.unavailable', m, id),
        announce: (id, m) => this.note('venue.quote.recovered', m, id),
        explained: (id) => this.notes.holds('venue.quote.unavailable', id),
      });
    }

    // benchmark rows for every pair, tagged with the CEX venue.
    const refRows = REFERENCES.quote(config.sizesUsd);
    annotateCex(venueRows, refRows); // each venue row gets its pair's CEX realized columns
    this.quotes = { ts: now, rows: [...venueRows, ...refRows] };
    this.emitMsg({ ch: 'state', data: this.getState() });
    this.emitMsg({ ch: 'quotes', data: this.quotes });
  }
}
