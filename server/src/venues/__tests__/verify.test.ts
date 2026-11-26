// Quote-fidelity bookkeeping (venues/verify.ts) + the pure Solana transfer
// parse (venues/verify-solana.ts): divergence math, the ledger's row stamping,
// and the warn/recover crossing discipline — an adapter can only append notes,
// so a heal that said nothing would leave the warning standing.
import { describe, expect, it } from 'vitest';
import type { QuoteRow } from '@shared';
import type { AdapterContext } from '../adapter.js';
import { createFidelityLedger, divergenceBps } from '../verify.js';
import { sumTransfersTo } from '../verify-solana.js';

function ctxSpy() {
  const notes: { code: string; msg: string }[] = [];
  const ctx = { note: (code: string, msg: string) => notes.push({ code, msg }) } as unknown as AdapterContext;
  return { ctx, notes };
}

function row(market: string, sizeUsd: number): QuoteRow {
  return { venueId: 'v', market, sizeUsd, bidBps: 0, askBps: 0, bidPx: 1, askPx: 1, spreadBps: 0, filledFull: true, feeBps: 0, ts: 1 };
}

describe('divergenceBps', () => {
  it('is positive when the simulated fill delivers less than quoted', () => {
    expect(divergenceBps(10_000n, 9_990n)).toBeCloseTo(10, 5);
    expect(divergenceBps(12278309578n, 12272918741n)).toBeCloseTo(4.39, 2); // live SolFi sample, 2026-08-19
  });
  it('is negative when the fill beats the quote, zero on garbage input', () => {
    expect(divergenceBps(10_000n, 10_010n)).toBeCloseTo(-10, 5);
    expect(divergenceBps(0n, 5n)).toBe(0);
  });
});

describe('fidelity ledger', () => {
  it('stamps rows with the worst side of the last sample per market|size', () => {
    const { ctx } = ctxSpy();
    const led = createFidelityLedger('X', 5);
    led.record(ctx, [
      { market: 'SOL/USDC', sizeUsd: 100000, side: 'buy', bps: 1.2 },
      { market: 'SOL/USDC', sizeUsd: 100000, side: 'sell', bps: 3.4 },
    ], 777);
    const rows = [row('SOL/USDC', 100000), row('SOL/USDC', 1000), row('ETH/USDG', 100000)];
    led.stamp(rows);
    expect(rows[0].verifyBps).toBe(3.4);
    expect(rows[0].verifyTs).toBe(777);
    expect(rows[1].verifyBps).toBeUndefined(); // unsampled size
    expect(rows[2].verifyBps).toBeUndefined(); // unsampled market
  });

  it('warns once on crossing the threshold and announces recovery', () => {
    const { ctx, notes } = ctxSpy();
    const led = createFidelityLedger('X', 5);
    const s = (bps: number) => [{ market: 'M', sizeUsd: 1000, side: 'buy' as const, bps }];
    led.record(ctx, s(2));
    expect(notes).toHaveLength(0); // under threshold — silence
    led.record(ctx, s(8));
    led.record(ctx, s(9));
    expect(notes).toHaveLength(1); // one warn per episode, not per sample
    expect(notes[0].code).toBe('venue.verify.divergence');
    led.record(ctx, s(1));
    expect(notes).toHaveLength(2);
    expect(notes[1].code).toBe('venue.verify.recovered');
  });

  it('a shortfall alerts, a fill BETTER than quoted never does', () => {
    const { ctx, notes } = ctxSpy();
    const led = createFidelityLedger('X', 5);
    led.record(ctx, [{ market: 'M', sizeUsd: 1000, side: 'sell', bps: -40 }]);
    expect(notes).toHaveLength(0);
  });

  it('a failed simulation is its own alert state and recovers on success', () => {
    const { ctx, notes } = ctxSpy();
    const led = createFidelityLedger('X', 5);
    led.record(ctx, [{ market: 'M', sizeUsd: 1000, side: 'buy', failure: 'slippage guard' }]);
    expect(notes).toHaveLength(1);
    expect(notes[0].msg).toContain('FAILED');
    // a failure sample must not clobber the stamp with a fake number
    const r = [row('M', 1000)];
    led.stamp(r);
    expect(r[0].verifyBps).toBeUndefined();
    led.record(ctx, [{ market: 'M', sizeUsd: 1000, side: 'buy', bps: 0.5 }]);
    expect(notes).toHaveLength(2);
    expect(notes[1].code).toBe('venue.verify.recovered');
  });
});

describe('sumTransfersTo', () => {
  const groups = [
    { instructions: [
      { parsed: { type: 'transfer', info: { destination: 'DEST', amount: '100' } } },
      { parsed: { type: 'transferChecked', info: { destination: 'DEST', tokenAmount: { amount: '50' } } } },
      { parsed: { type: 'transfer', info: { destination: 'ELSEWHERE', amount: '999' } } },
      { parsed: { type: 'mintTo', info: { destination: 'DEST', amount: '7' } } }, // not a transfer
      { programId: 'x', accounts: [], data: '' }, // partially-decoded — no parsed field
    ] },
    { instructions: [{ parsed: { type: 'transfer', info: { destination: 'DEST', amount: 'not-a-number' } } }] },
  ];
  it('sums transfer + transferChecked into the destination, ignoring the rest', () => {
    expect(sumTransfersTo('DEST', groups)).toBe(150n);
    expect(sumTransfersTo('NOBODY', groups)).toBe(0n);
  });
});
