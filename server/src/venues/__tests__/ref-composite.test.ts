// The composite reference (Binance, Coinbase, OKX, Kraken) and the per-second record it is
// looked up in. Both are pure: the rules below are the whole contract.
import { describe, expect, it } from 'vitest';
import { compositeRef, RefRecorder } from '../ref-composite.js';
import { toSnapshotRows } from '../../collector/rows.js';

describe('compositeRef', () => {
  const none = { binance: null, coinbase: null, okx: null, kraken: null };
  it('takes the median of the sources that agree', () => {
    expect(compositeRef({ binance: 2000, coinbase: 2001 }, 10)).toEqual({ mid: 2000.5, sources: { ...none, binance: 2000, coinbase: 2001 }, status: 'ok' });
    expect(compositeRef({ binance: 2000, coinbase: 2001, okx: 2000.4 }, 10)!.mid).toBe(2000.4);
    expect(compositeRef({ binance: 2000, coinbase: 2001, okx: 2000.4, kraken: 2000.8 }, 10)).toMatchObject({ mid: 2000.6, status: 'ok' });
  });
  it('uses the survivor when only one source has a mid', () => {
    expect(compositeRef({ binance: 2000, coinbase: 0 }, 10)).toEqual({ mid: 2000, sources: { ...none, binance: 2000 }, status: 'single' });
    expect(compositeRef({ kraken: 2001 }, 10)).toMatchObject({ mid: 2001, status: 'single' });
  });
  it('leaves out the source that is far from the rest, and names it', () => {
    // Coinbase is ~50 bps off; the other three span under 1 bp
    expect(compositeRef({ binance: 2000, coinbase: 2010, okx: 2000.1, kraken: 1999.9 }, 10)).toMatchObject({ mid: 2000, status: 'diverged', outliers: ['coinbase'] });
    // even Binance is outvoted when it is the one that is alone
    expect(compositeRef({ binance: 2010, coinbase: 2000, okx: 2000.2 }, 10)).toMatchObject({ mid: 2000.1, status: 'diverged', outliers: ['binance'] });
  });
  it('two sources that disagree cannot say which is wrong: the preferred one is used', () => {
    // 2000 vs 2004 is ~20 bps apart
    expect(compositeRef({ binance: 2000, coinbase: 2004 }, 10)).toMatchObject({ mid: 2000, status: 'diverged', outliers: ['coinbase'] });
    expect(compositeRef({ okx: 2004, kraken: 2000 }, 10)).toMatchObject({ mid: 2004, status: 'diverged', outliers: ['kraken'] });
    // exactly inside the limit still agrees
    expect(compositeRef({ binance: 2000, coinbase: 2001.9 }, 10)!.status).toBe('ok');
  });
  it('is null when no source has a mid', () => {
    expect(compositeRef({ binance: 0, coinbase: 0 }, 10)).toBeNull();
    expect(compositeRef({}, 10)).toBeNull();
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
