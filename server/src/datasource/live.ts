import { BaseSource } from './index.js';
import {
  MARKETS, SIZES_USD, ASSETS, CHAINS,
  type ChainId, type DataSourceMode, type MarketState, type QuoteSnapshot, type QuoteRow, type ChainStatus,
} from '@shared';
import { config } from '../config.js';
import { allChains, type ChainContext } from '../chain/rpc.js';
import { createSolanaContext, type SolanaContext } from '../chain/solana.js';
import { UsdPricer } from '../pricer.js';
import { NoteBuffer } from '../notes.js';
import { annotateCex } from '../util.js';
import { ADAPTERS, REFERENCES, venueMeta, validateRegistry } from '../venues/registry.js';
import type { AdapterContext, VenueAdapter } from '../venues/adapter.js';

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
 * Execution-only: it polls every adapter's quote() at the quote cadence and
 * serves the merged cross-chain quote matrix. Entirely venue-agnostic: every
 * venue is a registered adapter and the core only ever sees `venueId`.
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

    await this.poll().catch(() => undefined);
    this.scheduleLoop();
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
