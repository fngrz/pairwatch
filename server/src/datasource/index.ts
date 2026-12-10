import { EventEmitter } from 'node:events';
import type { BenchQuote, DataSourceMode, MarketState, NoteCode, QuoteSnapshot, SnapshotQuote, StreamMessage, TickChain } from '@shared';

/** What one snapshot tick captured — stored verbatim by the collector. */
export interface TickCapture {
  /** when the CEX reference mids were frozen. */
  refReadAt: number;
  chains: TickChain[];
  rows: SnapshotQuote[];
  /** comparison rows that are not venues: centralised-exchange order books. */
  bench?: Omit<BenchQuote, 'tickTs'>[];
}

/**
 * A DataSource produces the entire dashboard data model and streams updates.
 * LiveDataSource builds it from chain RPCs + Binance; SimDataSource simulates
 * it. The server and frontend are identical across both (single-service).
 */
export interface DataSource {
  readonly mode: DataSourceMode;
  start(): Promise<void>;
  stop(): void;
  getState(): MarketState;
  getQuotes(): QuoteSnapshot;
  /** The last ~60s of REAL quote ticks for one (market, size) — seeds the
   *  Execution chart so it never fabricates history (flat pre-fill). */
  quoteHistory(market: string, size: number): QuoteSnapshot[];
  /** One snapshot of every chain for the tick at `tickTs`. Must resolve by
   *  `deadlineAt` — a chain or venue that has not answered by then is recorded
   *  as a failure with the reason, never awaited further. */
  collectTick(tickTs: number, deadlineAt: number): Promise<TickCapture>;
  /** raise a developer-facing note (state.notes + stdout). */
  raise(code: NoteCode, msg: string, venue?: string): void;
  on(ev: 'message', cb: (m: StreamMessage) => void): this;
  off(ev: 'message', cb: (m: StreamMessage) => void): this;
}

/** Quote-history ring length — matches the frontend chart window (N=120 samples
 *  ≈ 60s at the poll cadence). */
const QUOTE_HISTORY_N = 120;

export abstract class BaseSource extends EventEmitter implements DataSource {
  abstract readonly mode: DataSourceMode;
  abstract start(): Promise<void>;
  abstract stop(): void;
  abstract getState(): MarketState;
  abstract getQuotes(): QuoteSnapshot;
  abstract collectTick(tickTs: number, deadlineAt: number): Promise<TickCapture>;
  abstract raise(code: NoteCode, msg: string, venue?: string): void;

  /** Rolling ring of the last QUOTE_HISTORY_N broadcast quote matrices — recorded
   *  at the emitMsg choke point so live + sim get it identically for free. */
  private quoteHist: QuoteSnapshot[] = [];

  /** The retained ticks filtered to one (market, size) — oldest first, ready to
   *  replay into the chart buffer. Empty until the first poll after boot. */
  quoteHistory(market: string, size: number): QuoteSnapshot[] {
    const out: QuoteSnapshot[] = [];
    for (const q of this.quoteHist) {
      const rows = q.rows.filter((r) => r.market === market && r.sizeUsd === size);
      if (rows.length) out.push({ ts: q.ts, rows });
    }
    return out;
  }

  protected emitMsg(m: StreamMessage): void {
    if (m.ch === 'quotes') {
      // live/sim both replace the matrix wholesale each poll (never mutate a
      // broadcast one), so retaining by reference is safe.
      this.quoteHist.push(m.data);
      if (this.quoteHist.length > QUOTE_HISTORY_N) this.quoteHist.shift();
    }
    this.emit('message', m);
  }
}
