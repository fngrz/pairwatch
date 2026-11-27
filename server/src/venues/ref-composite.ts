import type { RefDetail } from '@shared';

/**
 * The reference price is a COMPOSITE of independent CEX sources, read AT A
 * MOMENT — the two pieces here are pure so both are unit-tested.
 *
 * compositeRef: Binance + Coinbase pair-terms mids → one mid.
 *  - both live and within `maxDivBps` of each other → their mean ('ok');
 *  - only one live → that one ('single'): a feed outage degrades the
 *    reference, it does not remove it;
 *  - both live but further apart than `maxDivBps` → one of them is wrong and
 *    two sources cannot say which, so the PRIMARY (Binance, the deeper book)
 *    is used and the tick says so ('diverged');
 *  - neither → null (no reference: rows become `no_reference`).
 * A third source would turn this into a true median; the statuses stay.
 */
export function compositeRef(binance: number, coinbase: number, maxDivBps: number): RefDetail | null {
  const b = binance > 0 ? binance : null;
  const c = coinbase > 0 ? coinbase : null;
  if (b == null && c == null) return null;
  if (b == null || c == null) return { mid: (b ?? c)!, binance: b, coinbase: c, status: 'single' };
  const mean = (b + c) / 2;
  const divBps = (Math.abs(b - c) / mean) * 1e4;
  if (divBps > maxDivBps) return { mid: b, binance: b, coinbase: c, status: 'diverged' };
  return { mid: mean, binance: b, coinbase: c, status: 'ok' };
}

/**
 * A short rolling record of once-a-second samples, so the reference can be
 * read at a BLOCK'S timestamp instead of "whenever the tick got to it".
 * Exchanges publish no historical order-book mid, hence record-then-look-up.
 *
 * `at(ts)` returns the newest sample taken at or before `ts` (block
 * timestamps are whole seconds, samples land a few ms after each second, so
 * `SLACK_MS` lets a block read the sample of its own second). It returns
 * undefined — the caller falls back to the live value — when `ts` predates
 * the record or the nearest sample is more than `MAX_GAP_MS` older than `ts`
 * (the recorder was not running: boot, or the feeds were down).
 */
export class RefRecorder<T> {
  private samples: { ts: number; value: T }[] = [];
  static readonly SLACK_MS = 500;
  static readonly MAX_GAP_MS = 5_000;

  constructor(private readonly horizonMs: number) {}

  push(ts: number, value: T): void {
    this.samples.push({ ts, value });
    const cutoff = ts - this.horizonMs;
    let drop = 0;
    while (drop < this.samples.length && this.samples[drop].ts < cutoff) drop++;
    if (drop) this.samples.splice(0, drop);
  }

  at(ts: number): T | undefined {
    const limit = ts + RefRecorder.SLACK_MS;
    // newest-first: lookups are almost always for the last few seconds
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const s = this.samples[i];
      if (s.ts <= limit) return ts - s.ts <= RefRecorder.MAX_GAP_MS ? s.value : undefined;
    }
    return undefined;
  }

  get size(): number { return this.samples.length; }
}
