import { describe, it, expect } from 'vitest';
import type { PublicClient } from 'viem';
import { TICK_INTERVAL_MS, tickFloor, type QuoteRow, type VenueMeta } from '@shared';
import { costBps, simDivergenceBps, toSnapshotRows, type VenueOutcome } from '../rows.js';
import { Collector } from '../index.js';
import { MemoryStore } from '../../store/index.js';
import { SimDataSource } from '../../datasource/sim.js';
import { pinClient } from '../../chain/rpc.js';

const venue: VenueMeta = { id: 'v', name: 'Venue', color: { light: '#000000', dark: '#ffffff' }, kind: 'amm', role: 'venue', chain: 'arbitrum' };
const row = (over: Partial<QuoteRow>): QuoteRow => ({
  venueId: 'v', market: 'ETH/USDC', sizeUsd: 1000, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: 5, ts: 0, ...over,
});
const outcome = (over: Partial<VenueOutcome>): VenueOutcome => ({
  venue, chain: 'arbitrum', method: 'quoter', markets: ['ETH/USDC'], sizes: [1000], rows: [], misses: [],
  mids: new Map([['ETH/USDC', 2000]]), blockNumber: 42, ...over,
});

describe('toSnapshotRows — every expected leg becomes a row', () => {
  it('cost is signed so lower is better on both sides', () => {
    expect(costBps('buy', 2002, 2000)).toBeCloseTo(10);   // paid 10bps over mid
    expect(costBps('sell', 1998, 2000)).toBeCloseTo(10);  // received 10bps under mid
    expect(costBps('sell', 2002, 2000)).toBeCloseTo(-10); // sold ABOVE mid: negative cost
  });
  it('a two-sided quote writes buy and sell as two ok rows at the pinned block', () => {
    const rows = toSnapshotRows(outcome({ rows: [row({ askPx: 2002, bidPx: 1999 })] }));
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.side === 'buy')).toMatchObject({ status: 'ok', px: 2002, refMid: 2000, blockNumber: 42, method: 'quoter', filledFull: true });
    expect(rows.find((r) => r.side === 'buy')!.costBps).toBeCloseTo(10);
    expect(rows.find((r) => r.side === 'sell')!.costBps).toBeCloseTo(5);
  });
  it('a simulated leg takes its gas from the executed swap and is stored as swap_sim; the rest fall back', () => {
    const gas = { weiPerGas: 20_000_000n, calldataGas: 2_000, l1Gas: 2_000n, l1FeeWei: 0n, priceMethod: 'base_fee' as const, opFeeConstWei: 0n, opFeePerMGasWei: 0n, nativeUsd: 2000 };
    const sims = new Map([
      ['ETH/USDC|1000|buy', { out: 5n, gas: 150_000 }],
      ['ETH/USDC|1000|sell', { failure: 'swap reverted: transfer failed' }],
    ]);
    const [buy, sell] = toSnapshotRows(outcome({ rows: [row({ askPx: 2002, bidPx: 1999, gasAsk: 100_000, gasBid: 90_000 })], gas, sims }));
    expect(buy).toMatchObject({ method: 'swap_sim', gasUsed: 150_000 + 21_000 + 2_000 + 2_000, status: 'ok' });
    // the failed simulation does not blank the cell: quoter estimate, honest method
    expect(sell).toMatchObject({ method: 'quoter', gasUsed: 90_000 + 21_000 + 2_000 + 2_000, status: 'ok' });
  });
  it('divergence between quoter and executed swap is signed and in bps', () => {
    expect(simDivergenceBps(1_000_000n, 999_900n)).toBe(1);    // executed swap returned 1bp less
    expect(simDivergenceBps(1_000_000n, 1_000_000n)).toBe(0);
    expect(simDivergenceBps(1_000_000n, 1_000_050n)).toBe(-0.5);
  });
  it('gas: quoter estimate + 21k intrinsic + L1, priced at the block base fee, as bps of the size', () => {
    // 100,000 quoter gas + 21,000 intrinsic + 4,000 L1 gas = 125,000 gas × 0.02 gwei × $2,000 = $0.005
    const gas = { weiPerGas: 20_000_000n, calldataGas: 0, l1Gas: 4_000n, l1FeeWei: 0n, priceMethod: 'base_fee' as const, opFeeConstWei: 0n, opFeePerMGasWei: 0n, nativeUsd: 2000 };
    const [buy, sell] = toSnapshotRows(outcome({ rows: [row({ askPx: 2002, bidPx: 1999, gasAsk: 100_000 })], gas }));
    expect(buy.gasUsed).toBe(125_000);
    expect(buy.gasUsd).toBeCloseTo(0.005, 9);
    expect(buy.gasBps).toBeCloseTo(0.05, 9); // $0.005 of $1,000
    expect(sell.gasBps).toBeNull();          // no estimate for this side → no invented gas
    // OP-stack L1 fee arrives in wei and is added on top
    const op = { weiPerGas: 20_000_000n, calldataGas: 0, l1Gas: 0n, l1FeeWei: 1_000_000_000_000n, priceMethod: 'base_fee' as const, opFeeConstWei: 0n, opFeePerMGasWei: 0n, nativeUsd: 2000 };
    const [b2] = toSnapshotRows(outcome({ rows: [row({ askPx: 2002, bidPx: 1999, gasAsk: 100_000 })], gas: op }));
    expect(b2.gasUsd).toBeCloseTo(121_000 * 20e6 / 1e18 * 2000 + 0.002, 9);
  });
  it('a flat-fee chain prices every filled leg at the flat network fee', () => {
    const rows = toSnapshotRows(outcome({ rows: [row({ askPx: 2002, bidPx: 1999 })], flatGasUsd: 0.001 }));
    expect(rows.every((r) => r.gasUsd === 0.001 && r.gasUsed === null)).toBe(true);
    expect(rows[0].gasBps).toBeCloseTo(0.01, 9);
  });
  it('a quote that exhausts liquidity is partial, not ok', () => {
    const rows = toSnapshotRows(outcome({ rows: [row({ askPx: 2002, bidPx: 1999, filledFull: false })] }));
    expect(rows.every((r) => r.status === 'partial' && r.reason === 'liquidity exhausts before the full size')).toBe(true);
  });
  it('a failed leg is still a row, with the adapter\'s status and reason', () => {
    const rows = toSnapshotRows(outcome({
      rows: [row({ askPx: 2002, oneSided: true })],
      misses: [{ market: 'ETH/USDC', sizeUsd: 1000, side: 'sell', status: 'reverted', reason: 'quoter reverted: SPL' }],
    }));
    expect(rows.find((r) => r.side === 'sell')).toMatchObject({ status: 'reverted', reason: 'quoter reverted: SPL', px: null, costBps: null });
    expect(rows.find((r) => r.side === 'buy')!.status).toBe('ok');
  });
  it('an out-of-band quote is stored with its rejected price, never ranked', () => {
    const [buy] = toSnapshotRows(outcome({ misses: [{ market: 'ETH/USDC', sizeUsd: 1000, side: 'buy', status: 'out_of_band', px: 2600, reason: '3000bps from the reference' }] }));
    expect(buy).toMatchObject({ status: 'out_of_band', px: 2600 });
    expect(buy.costBps).toBeCloseTo(3000);
  });
  it('no reference mid → no_reference for every leg, whatever the venue returned', () => {
    const rows = toSnapshotRows(outcome({ rows: [row({ askPx: 2002, bidPx: 1999 })], mids: new Map() }));
    expect(rows.every((r) => r.status === 'no_reference' && r.costBps === null && r.refMid === null)).toBe(true);
  });
  it('a thrown/timed-out adapter and a dead RPC give no_quote rows that carry the error', () => {
    const rows = toSnapshotRows(outcome({ error: 'RPC down at this tick', blockNumber: null }));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status === 'no_quote' && r.reason === 'RPC down at this tick')).toBe(true);
  });
  it('a silent venue is explained: its standing outage note, else a missing market, else the size', () => {
    expect(toSnapshotRows(outcome({ darkReason: 'Rialto: RIALTO_API_KEY not set' }))[0].reason).toBe('Rialto: RIALTO_API_KEY not set');
    expect(toSnapshotRows(outcome({}))[0].reason).toBe('Venue has no pool or market for ETH/USDC');
    const rows = toSnapshotRows(outcome({ sizes: [1000, 5000], rows: [row({ askPx: 2002, bidPx: 1999 })] }));
    expect(rows.filter((r) => r.sizeUsd === 5000).every((r) => r.reason === 'no quote at this size')).toBe(true);
  });
});

describe('pinClient — the one place a tick\'s block is applied', () => {
  const calls: Record<string, unknown>[] = [];
  const fake = {
    multicall: async (a: Record<string, unknown>) => { calls.push(a); return []; },
    call: async (a: Record<string, unknown>) => { calls.push(a); return {}; },
    getBlockNumber: async () => 7n,
  } as unknown as PublicClient;

  it('adds the pinned block to state reads and leaves other actions alone', async () => {
    const pinned = pinClient(fake, 99n);
    await pinned.multicall({ contracts: [] });
    await pinned.call({ to: '0x0000000000000000000000000000000000000001' });
    expect(calls.map((c) => c.blockNumber)).toEqual([99n, 99n]);
    expect(await pinned.getBlockNumber()).toBe(7n);
  });
  it('an explicit block on a call wins', async () => {
    calls.length = 0;
    const pinned = pinClient(fake, 99n);
    await pinned.multicall({ contracts: [], blockNumber: 5n });
    await pinned.call({ blockTag: 'latest' });
    expect(calls[0].blockNumber).toBe(5n);
    expect(calls[1].blockNumber).toBeUndefined();
  });
});

describe('Collector', () => {
  it('stores a tick atomically and marks it complete', async () => {
    const store = new MemoryStore();
    const source = new SimDataSource();
    const collector = new Collector(source, store);
    const ts = tickFloor(Date.parse('2026-11-25T16:20:00Z'));
    expect(await collector.runTick(ts, true)).toBe(true);
    const tick = await store.tick(ts);
    expect(tick?.complete).toBe(true);
    const rows = await store.rows(ts);
    expect(rows.length).toBeGreaterThan(0);
    // buy and sell are two rows of one venue × market × size
    const one = rows.filter((r) => r.venueId === rows[0].venueId && r.market === rows[0].market && r.sizeUsd === rows[0].sizeUsd);
    expect(one.map((r) => r.side).sort()).toEqual(['buy', 'sell']);
    // a failed quote is a row with a reason, not a hole
    expect(rows.some((r) => r.status !== 'ok' && !!r.reason)).toBe(true);
    expect((await store.chains(ts)).length).toBeGreaterThan(0);
  });

  it('a source that throws does not kill the schedule — the tick is just not complete', async () => {
    const store = new MemoryStore();
    const raised: string[] = [];
    const source = { mode: 'live', collectTick: async () => { throw new Error('boom'); }, raise: (c: string) => raised.push(c) } as never;
    const collector = new Collector(source, store);
    expect(await collector.runTick(900_000)).toBe(false);
    expect((await store.tick(900_000))?.complete).toBe(false);
    expect(await store.latestCompleteTick()).toBeNull();
    expect(raised).toEqual(['tick.failed']);
  });

  it('the simulator boots with 7 days of ticks, in memory, with no database or network', async () => {
    const store = new MemoryStore();
    const now = Date.parse('2026-11-25T16:20:00Z');
    const collector = new Collector(new SimDataSource(), store, { tickOnBoot: false, now: () => now });
    await collector.start();
    collector.stop();
    const last = await store.latestCompleteTick();
    expect(last?.tickTs).toBe(tickFloor(now));
    const ticks = await store.ticks(0, now);
    expect(ticks).toHaveLength(7 * 96 + 2);
    expect(await store.hasCompleteTick(tickFloor(now) - 7 * 96 * TICK_INTERVAL_MS)).toBe(true); // the 7-days-before tick
    const hist = await store.history(['ETH/USDC', 'ETH/USDG'], 1000, now - 3_600_000, now);
    expect(new Set(hist.map((r) => r.tickTs)).size).toBe(4); // 15:30, 15:45, 16:00, 16:15
  });
});
