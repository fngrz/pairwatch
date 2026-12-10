import { TICK_INTERVAL_MS, TICK_TIME_LIMIT_MS, tickFloor } from '@shared';
import type { DataSource } from '../datasource/index.js';
import type { SnapshotStore } from '../store/index.js';

/**
 * The snapshot collector — one tick at every quarter hour UTC.
 *
 * It owns only the clock and the write: WHAT a tick contains is the data
 * source's business (`collectTick`: pinned blocks + frozen reference for live,
 * the registry-driven model for sim). A tick is stored atomically and marked
 * complete once every chain has finished or has a recorded failure; the source
 * guarantees that happens inside TICK_TIME_LIMIT_MS.
 */

/** sim history seeded at boot — one tick more than 7 days, so the Overview's
 *  "change against the tick 7 days before" has its comparison tick. */
const SIM_BACKFILL_MS = 7 * 24 * 3_600_000 + TICK_INTERVAL_MS;

export class Collector {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private running = false;

  constructor(
    private readonly source: DataSource,
    private readonly store: SnapshotStore,
    private readonly opts: { tickOnBoot: boolean; now?: () => number } = { tickOnBoot: false },
  ) {}

  private now(): number { return this.opts.now?.() ?? Date.now(); }

  async start(): Promise<void> {
    if (this.source.mode === 'sim') {
      // the simulator has no past: fabricate one so every view has data offline.
      const last = tickFloor(this.now());
      for (let ts = last - SIM_BACKFILL_MS; ts <= last; ts += TICK_INTERVAL_MS) await this.runTick(ts, true);
    } else if (this.opts.tickOnBoot) {
      const ts = tickFloor(this.now());
      if (!(await this.store.hasCompleteTick(ts))) void this.runTick(ts);
    }
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopped) return;
    const now = this.now();
    const next = tickFloor(now) + TICK_INTERVAL_MS;
    this.timer = setTimeout(() => {
      // the timer can fire late (laptop sleep): label the tick by the clock
      // time it actually belongs to, never by the one it was scheduled for.
      void this.runTick(tickFloor(this.now())).finally(() => this.schedule());
    }, Math.max(0, next - now) + 50);
  }

  /** collect and store one tick. Never throws — a failed tick is logged and
   *  the schedule carries on. */
  async runTick(tickTs: number, quiet = false): Promise<boolean> {
    if (this.running && !quiet) {
      this.source.raise('tick.failed', `tick ${new Date(tickTs).toISOString()} skipped — the previous tick is still running`);
      return false;
    }
    this.running = true;
    const startedAt = quiet ? tickTs : this.now();
    try {
      await this.store.beginTick(tickTs, startedAt);
      const cap = await this.source.collectTick(tickTs, startedAt + TICK_TIME_LIMIT_MS);
      const finishedAt = quiet ? tickTs : this.now();
      // a row with a role is a comparison row: stored, kept out of every venue read
      await this.store.writeTick({
        tickTs, startedAt, finishedAt, refReadAt: cap.refReadAt, chains: cap.chains,
        rows: cap.rows.filter((r) => !r.role), bench: [...cap.rows.filter((r) => r.role), ...(cap.bench ?? [])],
      });
      if (!quiet) {
        const ok = cap.rows.filter((r) => r.status === 'ok').length;
        const chains = cap.chains.map((c) => `${c.chain}:${c.status}${c.rpcCalls != null ? `(${c.rpcCalls} rpc)` : ''}`).join(' ');
        this.source.raise('tick.complete', `tick ${new Date(tickTs).toISOString()} stored in ${((finishedAt - startedAt) / 1000).toFixed(1)}s — ${cap.rows.length} rows (${ok} ok) · ${chains}`);
      }
      return true;
    } catch (e) {
      this.source.raise('tick.failed', `tick ${new Date(tickTs).toISOString()} failed: ${(e as Error).message}`);
      return false;
    } finally {
      this.running = false;
    }
  }
}
