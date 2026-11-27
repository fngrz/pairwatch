// The composite reference (Binance + Coinbase) and the per-second record it is
// looked up in. Both are pure: the rules below are the whole contract.
import { describe, expect, it } from 'vitest';
import { compositeRef, RefRecorder } from '../ref-composite.js';
import { toSnapshotRows } from '../../collector/rows.js';

describe('compositeRef', () => {
  it('averages two sources that agree', () => {
    expect(compositeRef(2000, 2001, 10)).toEqual({ mid: 2000.5, binance: 2000, coinbase: 2001, status: 'ok' });
  });
  it('uses the survivor when one source has no mid', () => {
    expect(compositeRef(2000, 0, 10)).toEqual({ mid: 2000, binance: 2000, coinbase: null, status: 'single' });
    expect(compositeRef(0, 2001, 10)).toEqual({ mid: 2001, binance: null, coinbase: 2001, status: 'single' });
  });
  it('falls back to Binance, and says so, when they disagree beyond the limit', () => {
    // 2000 vs 2004 is ~20 bps apart
    expect(compositeRef(2000, 2004, 10)).toEqual({ mid: 2000, binance: 2000, coinbase: 2004, status: 'diverged' });
    // exactly inside the limit still averages
    expect(compositeRef(2000, 2001.9, 10)!.status).toBe('ok');
  });
  it('is null when neither source has a mid', () => {
    expect(compositeRef(0, 0, 10)).toBeNull();
  });
});

describe('RefRecorder', () => {
  const T = 1_800_000_000_000;
  const rec = () => {
    const r = new RefRecorder<number>(60_000);
    for (let i = 0; i < 10; i++) r.push(T + i * 1000 + 7, 100 + i); // samples land a few ms after each second
    return r;
  };
  it('returns the sample of the second a block timestamp names', () => {
    expect(rec().at(T + 3000)).toBe(103);
    expect(rec().at(T + 3999)).toBe(104); // within the slack of the next sample
  });
  it('returns the newest sample at or before the moment', () => {
    expect(rec().at(T + 9500)).toBe(109);
    expect(rec().at(T + 12_000)).toBe(109); // 3s after the last sample: still close enough
  });
  it('refuses a moment the record does not cover', () => {
    expect(rec().at(T - 10_000)).toBeUndefined();   // before the first sample
    expect(rec().at(T + 30_000)).toBeUndefined();   // the recorder stopped 20s earlier
  });
  it('forgets samples older than its horizon', () => {
    const r = new RefRecorder<number>(5_000);
    for (let i = 0; i < 20; i++) r.push(T + i * 1000, i);
    expect(r.size).toBe(6);
    expect(r.at(T + 2000)).toBeUndefined();
  });
});

describe('an API quote is measured against the reference at its own timestamp', () => {
  const venue = { id: 'v', name: 'V', color: { light: '#000', dark: '#fff' }, kind: 'amm' as const, role: 'venue' as const, chain: 'solana' as const };
  const row = { venueId: 'v', market: 'SOL/USDC', sizeUsd: 100, bidBps: 0, askBps: 0, bidPx: 99, askPx: 101, spreadBps: 0, filledFull: true, feeBps: 0, ts: 1234 };
  const base = { venue, chain: 'solana' as const, markets: ['SOL/USDC'], sizes: [100], rows: [row], misses: [], mids: new Map([['SOL/USDC', 100]]), blockNumber: null };
  it('uses the chain mid for a pinned quoter', () => {
    const out = toSnapshotRows({ ...base, method: 'quoter' });
    expect(out.map((r) => r.refMid)).toEqual([100, 100]);
  });
  it('uses midAt(row.ts) for an API quote, and the chain mid when that moment is not on record', () => {
    const seen: number[] = [];
    const out = toSnapshotRows({ ...base, method: 'api_quote', midAt: (_m, ts) => { seen.push(ts); return 100.5; } });
    expect(seen).toEqual([1234]);
    expect(out.map((r) => r.refMid)).toEqual([100.5, 100.5]);
    expect(out[0].costBps).toBeCloseTo((101 / 100.5 - 1) * 1e4, 6);
    const fallback = toSnapshotRows({ ...base, method: 'api_quote', midAt: () => 0 });
    expect(fallback.map((r) => r.refMid)).toEqual([100, 100]);
  });
});
