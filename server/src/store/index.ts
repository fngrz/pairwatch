import type { BenchQuote, BenchRole, ChainId, SnapshotQuote, TickChain, TickInfo } from '@shared';

/**
 * Snapshot storage — where ticks live. The collector writes one tick every
 * quarter hour; the API reads only from here, so the dashboard shows exactly
 * what was stored, never a live recomputation.
 *
 * Two implementations: PgStore (PostgreSQL, the live service) and MemoryStore
 * (DATA_SOURCE=sim and tests — no database, no network).
 */

/** a stored quote row with the tick it belongs to (history reads). */
export interface HistoryRow extends SnapshotQuote { tickTs: number }

export interface TickWrite {
  tickTs: number;
  startedAt: number;
  finishedAt: number;
  refReadAt: number;
  chains: TickChain[];
  rows: SnapshotQuote[];
  /** comparison rows (role 'baseline' / 'cex') — stored, never part of `rows()`. */
  bench?: Omit<BenchQuote, 'tickTs'>[];
}

export interface SnapshotStore {
  init(): Promise<void>;
  close(): Promise<void>;
  /** record that a tick has started (complete = false until writeTick). */
  beginTick(tickTs: number, startedAt: number): Promise<void>;
  /** store a finished tick atomically and mark it complete. Idempotent. */
  writeTick(t: TickWrite): Promise<void>;
  hasCompleteTick(tickTs: number): Promise<boolean>;
  latestCompleteTick(): Promise<TickInfo | null>;
  tick(tickTs: number): Promise<TickInfo | null>;
  /** complete ticks in [from, to], oldest first. */
  ticks(from: number, to: number): Promise<TickInfo[]>;
  chains(tickTs: number): Promise<TickChain[]>;
  /** rows of one tick; `markets` undefined = every market. */
  rows(tickTs: number, markets?: readonly string[]): Promise<SnapshotQuote[]>;
  /** rows of COMPLETE ticks in [from, to] for the given markets — at one
   *  size, or every size when `sizeUsd` is null. */
  history(markets: readonly string[], sizeUsd: number | null, from: number, to: number): Promise<HistoryRow[]>;
  /** every comparison row of the complete ticks in [from, to]. */
  bench(from: number, to: number, role?: BenchRole): Promise<BenchQuote[]>;
}

/** In-process store: DATA_SOURCE=sim and unit tests. */
export class MemoryStore implements SnapshotStore {
  private data = new Map<number, { info: TickInfo; chains: TickChain[]; rows: SnapshotQuote[]; bench?: Omit<BenchQuote, 'tickTs'>[] }>();

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  async beginTick(tickTs: number, startedAt: number): Promise<void> {
    if (this.data.get(tickTs)?.info.complete) return;
    this.data.set(tickTs, { info: { tickTs, startedAt, finishedAt: null, complete: false, refReadAt: null }, chains: [], rows: [] });
  }

  async writeTick(t: TickWrite): Promise<void> {
    this.data.set(t.tickTs, {
      info: { tickTs: t.tickTs, startedAt: t.startedAt, finishedAt: t.finishedAt, complete: true, refReadAt: t.refReadAt },
      chains: t.chains, rows: t.rows, bench: t.bench ?? [],
    });
  }

  async hasCompleteTick(tickTs: number): Promise<boolean> { return !!this.data.get(tickTs)?.info.complete; }

  async latestCompleteTick(): Promise<TickInfo | null> {
    let best: TickInfo | null = null;
    for (const { info } of this.data.values()) if (info.complete && (!best || info.tickTs > best.tickTs)) best = info;
    return best;
  }

  async tick(tickTs: number): Promise<TickInfo | null> { return this.data.get(tickTs)?.info ?? null; }

  async ticks(from: number, to: number): Promise<TickInfo[]> {
    return [...this.data.values()].map((d) => d.info)
      .filter((i) => i.complete && i.tickTs >= from && i.tickTs <= to)
      .sort((a, b) => a.tickTs - b.tickTs);
  }

  async chains(tickTs: number): Promise<TickChain[]> { return this.data.get(tickTs)?.chains ?? []; }

  async rows(tickTs: number, markets?: readonly string[]): Promise<SnapshotQuote[]> {
    const rows = this.data.get(tickTs)?.rows ?? [];
    return markets ? rows.filter((r) => markets.includes(r.market)) : rows;
  }

  async history(markets: readonly string[], sizeUsd: number | null, from: number, to: number): Promise<HistoryRow[]> {
    const out: HistoryRow[] = [];
    for (const info of await this.ticks(from, to)) {
      for (const r of this.data.get(info.tickTs)!.rows) {
        if ((sizeUsd == null || r.sizeUsd === sizeUsd) && markets.includes(r.market)) out.push({ ...r, tickTs: info.tickTs });
      }
    }
    return out;
  }

  async bench(from: number, to: number, role?: BenchRole): Promise<BenchQuote[]> {
    const out: BenchQuote[] = [];
    for (const info of await this.ticks(from, to)) for (const r of this.data.get(info.tickTs)!.bench ?? []) if (!role || r.role === role) out.push({ ...r, tickTs: info.tickTs });
    return out;
  }
}

export type { ChainId };
