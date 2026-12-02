import { REF_SOURCES, type RefDetail, type RefSource } from '@shared';

/**
 * The reference price is a COMPOSITE of independent CEX sources, read AT A
 * MOMENT — the two pieces here are pure so both are unit-tested.
 *
 * compositeRef: each source's pair-terms mid (Binance, Coinbase, OKX, Kraken;
 * 0 = that source has none) → one mid.
 *  - the live sources span no more than `maxDivBps` → their MEDIAN ('ok');
 *  - they span more → the source furthest from the median is wrong, or at
 *    least alone: it is left out and the rest are asked again ('diverged',
 *    with the `outliers` named). Three or four sources can outvote a bad one;
 *  - down to two that still disagree → two sources cannot say which is wrong,
 *    so the PREFERRED of them (REF_SOURCES order — Binance, the deepest book)
 *    is used ('diverged');
 *  - only one live → that one ('single'): an outage degrades the reference, it
 *    does not remove it;
 *  - none → null (no reference: rows become `no_reference`).
 */
export type RefMids = Partial<Record<RefSource, number>>;

const medianOf = (xs: readonly number[]): number => {
  const a = [...xs].sort((x, y) => x - y);
  return (a[(a.length - 1) >> 1] + a[a.length >> 1]) / 2;
};

export function compositeRef(mids: RefMids, maxDivBps: number): RefDetail | null {
  const sources = Object.fromEntries(REF_SOURCES.map((k) => [k, (mids[k] ?? 0) > 0 ? mids[k]! : null])) as Record<RefSource, number | null>;
  let live = REF_SOURCES.filter((k) => sources[k] != null);
  if (!live.length) return null;
  if (live.length === 1) return { mid: sources[live[0]]!, sources, status: 'single' };
  const outliers: RefSource[] = [];
  for (;;) {
    const vals = live.map((k) => sources[k]!);
    const med = medianOf(vals);
    const spanBps = ((Math.max(...vals) - Math.min(...vals)) / med) * 1e4;
    if (spanBps <= maxDivBps) return outliers.length ? { mid: med, sources, status: 'diverged', outliers } : { mid: med, sources, status: 'ok' };
    if (live.length === 2) return { mid: sources[live[0]]!, sources, status: 'diverged', outliers: [...outliers, live[1]] };
    // furthest from the median; on a tie the less preferred source goes
    let worst = live[0];
    for (const k of live) if (Math.abs(sources[k]! - med) >= Math.abs(sources[worst]! - med)) worst = k;
    outliers.push(worst);
    live = live.filter((k) => k !== worst);
  }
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
