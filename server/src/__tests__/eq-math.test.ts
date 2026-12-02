import { describe, it, expect } from 'vitest';
import {
  PRODUCTS, SIZES_USD, chainMatrix, venueWindowMatrix, windowMatrix, competitionPercentile, krCells, marketsForKey, pairsOnChain, rankOf, tickFloor, venueCells,
  type ChainId, type SnapshotQuote, type TickChain, type VenueMeta,
} from '@shared';
import { historyPoints } from '../api.js';

/** one side of one venue cell; cost defaults to ok + filled. */
function q(venueId: string, chain: ChainId, side: 'buy' | 'sell', costBps: number | null, over: Partial<SnapshotQuote> = {}): SnapshotQuote {
  return {
    chain, venueId, venueKind: 'amm' as VenueMeta['kind'], market: 'ETH/USDC', sizeUsd: 1000, side,
    px: costBps == null ? null : 100, refMid: 100, costBps, filledFull: costBps == null ? null : true, feeBps: 5,
    gasUsed: null, gasUsd: null, gasBps: costBps == null ? null : 0, blockNumber: 1, method: 'quoter',
    status: costBps == null ? 'no_quote' : 'ok', reason: costBps == null ? 'no quote at this size' : null, ...over,
  };
}
const both = (venueId: string, chain: ChainId, buy: number, sell: number, over: Partial<SnapshotQuote> = {}) =>
  [q(venueId, chain, 'buy', buy, over), q(venueId, chain, 'sell', sell, over)];
const okChain = (chain: ChainId): TickChain => ({ chain, blockNumber: 1, blockTs: 0, status: 'ok', reason: null, rpcCalls: 1 });

describe('tick clock', () => {
  it('floors to the quarter hour UTC', () => {
    expect(new Date(tickFloor(Date.parse('2026-11-25T16:29:59.999Z'))).toISOString()).toBe('2026-11-25T16:15:00.000Z');
    expect(new Date(tickFloor(Date.parse('2026-11-25T16:30:00.000Z'))).toISOString()).toBe('2026-11-25T16:30:00.000Z');
  });
  it('probes the eight plan sizes', () => {
    expect([...SIZES_USD]).toEqual([10, 100, 1000, 5000, 10000, 25000, 50000, 100000]);
  });
});

describe('products and chain coverage', () => {
  it('groups pairs by base asset so chains with different pairs are comparable', () => {
    expect(PRODUCTS.find((p) => p.id === 'ETH')!.markets).toEqual(['ETH/USDC', 'ETH/USDG', 'ETH/USDT']);
    expect(PRODUCTS.find((p) => p.id === 'BTC')!.markets).toEqual(['WBTC/USDC', 'cbBTC/USDC', 'BTCB/USDT']);
    expect(marketsForKey('ETH')).toEqual(['ETH/USDC', 'ETH/USDG', 'ETH/USDT']);
    expect(marketsForKey('SOL/USDC')).toEqual(['SOL/USDC']);
    expect(marketsForKey('DOGE')).toEqual([]);
  });
  it('offers each chain\'s gas token as one product that covers every chain', () => {
    const gas = PRODUCTS.find((p) => p.id === 'GAS')!;
    // ETH on the ETH-gas chains, BNB on BNB Chain, SOL on Solana — and NOT
    // BNB Chain's ETH pair, where ETH is just another token
    expect(gas.markets).toEqual(['ETH/USDC', 'ETH/USDG', 'BNB/USDT', 'SOL/USDC']);
    expect(PRODUCTS[0].id).toBe('GAS');
  });
  it('expects a venue to quote only the pairs deployed on its chain', () => {
    expect(pairsOnChain('robinhood')).toEqual(['ETH/USDG']);
    expect(pairsOnChain('solana')).toEqual(['WBTC/USDC', 'SOL/USDC']);
    expect(pairsOnChain('arbitrum')).toEqual(['ETH/USDC', 'WBTC/USDC']);
    // BNB Chain is measured in USDT: no USDC pair is expected there
    expect(pairsOnChain('bsc')).toEqual(['ETH/USDT', 'BTCB/USDT', 'BNB/USDT']);
  });
});

describe('venueCells', () => {
  it('cell cost is the mean of buy and sell cost', () => {
    const [c] = venueCells(both('a', 'arbitrum', 8, 2));
    expect(c.cellCost).toBe(5);
    expect(c.status).toBe('ok');
  });
  it('a cell with a failed or partial side is empty and carries that side\'s reason', () => {
    const [c] = venueCells([q('a', 'arbitrum', 'buy', 4), q('a', 'arbitrum', 'sell', null, { status: 'reverted', reason: 'quoter reverted: SPL' })]);
    expect(c.cellCost).toBeNull();
    expect(c.status).toBe('reverted');
    expect(c.reason).toBe('sell: quoter reverted: SPL');
    const [p] = venueCells([q('a', 'arbitrum', 'buy', 4), q('a', 'arbitrum', 'sell', 9, { status: 'partial', filledFull: false, reason: 'liquidity exhausts before the full size' })]);
    expect(p.cellCost).toBeNull();
    expect(p.sellCost).toBe(9); // the partial price is still shown, just not ranked
  });
  it('a missing side is not silently treated as free', () => {
    const [c] = venueCells([q('a', 'arbitrum', 'buy', 4)]);
    expect(c.cellCost).toBeNull();
    expect(c.reason).toMatch(/^sell:/);
  });
  it('gas is ALWAYS in the cost: added per side, and a cell with no gas measurement is empty', () => {
    const withGas = venueCells(both('a', 'arbitrum', 8, 2, { gasBps: 1.5 }));
    expect(withGas[0]).toMatchObject({ cellCost: 6.5, buyCost: 9.5, sellCost: 3.5, gasBps: 1.5 });
    const noGas = venueCells(both('b', 'solana', 8, 2, { gasBps: null }));
    expect(noGas[0].cellCost).toBeNull();
    expect(noGas[0].reason).toBe('no gas measurement for this venue');
  });
  it('the matrix cell reports the gas part of the chain cost', () => {
    const cells = venueCells([...both('a', 'arbitrum', 2, 2, { gasBps: 0.4 }), ...both('b', 'arbitrum', 6, 4, { gasBps: 3 })]);
    expect(chainMatrix(cells, [okChain('arbitrum')], ['arbitrum'], [1000]).arbitrum[1000]).toMatchObject({ cost: 2.4, gasBps: 0.4, venueId: 'a' });
  });
});

describe('chainMatrix', () => {
  const rows = [
    ...both('arb-1', 'arbitrum', 6, 4),   // 5
    ...both('arb-2', 'arbitrum', 3, 1),   // 2  ← arbitrum's chain cost
    ...both('base-1', 'base', 10, 6),     // 8
    q('bsc-1', 'bsc', 'buy', null), q('bsc-1', 'bsc', 'sell', null),
  ];
  const m = chainMatrix(venueCells(rows), ['arbitrum', 'base', 'bsc', 'solana'].map((c) => okChain(c as ChainId)), ['arbitrum', 'base', 'bsc', 'solana'], [1000]);

  it('chain cost is the lowest cell cost among venues that fill the size', () => {
    expect(m.arbitrum[1000]).toMatchObject({ cost: 2, venueId: 'arb-2', rank: 1, deltaBest: 0 });
    expect(m.base[1000]).toMatchObject({ cost: 8, rank: 2, deltaBest: 6 });
  });
  it('an empty cell has no value and says why', () => {
    expect(m.bsc[1000].cost).toBeNull();
    expect(m.bsc[1000].rank).toBeNull();
    expect(m.bsc[1000].reason).toBe('no venue fills $1k — buy: no quote at this size');
    expect(m.solana[1000].reason).toBe('pair not traded on this chain');
  });
  it('an RPC outage is the reason for every cell of that chain', () => {
    const down = chainMatrix([], [{ chain: 'base', blockNumber: null, blockTs: null, status: 'rpc_down', reason: 'RPC down at this tick', rpcCalls: null }], ['base'], [1000]);
    expect(down.base[1000].reason).toBe('RPC down at this tick');
  });
  it('the venue-class filter compares like with like', () => {
    const cells = venueCells([...both('amm-1', 'arbitrum', 6, 4), ...both('prop-1', 'arbitrum', 2, 2, { venueKind: 'propamm' })]);
    expect(chainMatrix(cells, [okChain('arbitrum')], ['arbitrum'], [1000], 'all').arbitrum[1000].venueId).toBe('prop-1');
    expect(chainMatrix(cells, [okChain('arbitrum')], ['arbitrum'], [1000], 'amm').arbitrum[1000].venueId).toBe('amm-1');
    expect(chainMatrix(cells, [okChain('arbitrum')], ['arbitrum'], [1000], 'clob').arbitrum[1000].reason).toBe('no clob venue is tracked for this pair on this chain');
  });
  it('ties share a rank', () => {
    expect(rankOf(2, [2, 2, 5])).toBe(1);
    expect(rankOf(5, [2, 2, 5])).toBe(3);
  });
});

describe('chain rule — best per side vs one venue', () => {
  // a is the cheapest place to BUY, b the cheapest place to SELL
  const rows = [...both('a', 'arbitrum', 1, 9), ...both('b', 'arbitrum', 5, 3)];
  const cells = venueCells(rows);
  const at = (rule?: 'per-side' | 'one-venue') => chainMatrix(cells, [okChain('arbitrum')], ['arbitrum'], [1000], 'all', rule).arbitrum[1000];

  it('per side (the default) takes the cheapest buy and the cheapest sell, which may be different venues', () => {
    expect(at()).toMatchObject({ cost: 2, venueId: 'a', sellVenueId: 'b' });
  });
  it('one venue takes the single venue with the lowest two-sided cost', () => {
    expect(at('one-venue')).toMatchObject({ cost: 4, venueId: 'b', sellVenueId: 'b' });
  });
  it('per side ranks each side WITH its gas', () => {
    // cheap-px buys at 1 bps but burns 10 bps of gas; dear-px buys at 4 with none
    const c = venueCells([
      q('cheap-px', 'arbitrum', 'buy', 1, { gasBps: 10 }), q('cheap-px', 'arbitrum', 'sell', 2),
      ...both('dear-px', 'arbitrum', 4, 6),
    ]);
    expect(chainMatrix(c, [okChain('arbitrum')], ['arbitrum'], [1000]).arbitrum[1000]).toMatchObject({ cost: 3, venueId: 'dear-px', sellVenueId: 'cheap-px', gasBps: 0 });
  });
  it('a one-sided venue can supply its side; a partial fill cannot', () => {
    const c = venueCells([
      q('buy-only', 'arbitrum', 'buy', 1), q('buy-only', 'arbitrum', 'sell', null),
      q('thin', 'arbitrum', 'buy', 5), q('thin', 'arbitrum', 'sell', 0, { status: 'partial', filledFull: false }),
      ...both('full', 'arbitrum', 6, 4),
    ]);
    expect(chainMatrix(c, [okChain('arbitrum')], ['arbitrum'], [1000]).arbitrum[1000]).toMatchObject({ cost: 2.5, venueId: 'buy-only', sellVenueId: 'full' });
  });
  it('a chain with no venue for one side stays empty', () => {
    const c = venueCells([q('buy-only', 'arbitrum', 'buy', 1), q('buy-only', 'arbitrum', 'sell', null)]);
    expect(chainMatrix(c, [okChain('arbitrum')], ['arbitrum'], [1000]).arbitrum[1000].cost).toBeNull();
  });
  it('the windowed median and the history series follow the same rule', () => {
    expect(windowMatrix([cells, cells], ['arbitrum'], [1000]).arbitrum[1000].cost).toBe(2);
    expect(windowMatrix([cells, cells], ['arbitrum'], [1000], 'all', 'one-venue').arbitrum[1000].cost).toBe(4);
    const hist = rows.map((r) => ({ ...r, tickTs: 1 }));
    expect(historyPoints(hist)[0].chains.arbitrum).toBe(2);
    expect(historyPoints(hist, 'one-venue')[0].chains.arbitrum).toBe(4);
  });
});

describe('venueWindowMatrix — where a VENUE usually sits', () => {
  const tick = (a1: number | null) => venueCells([
    ...(a1 == null ? [q('a1', 'arbitrum', 'buy', null), q('a1', 'arbitrum', 'sell', null)] : both('a1', 'arbitrum', a1, a1 + 2)),
    ...both('b1', 'base', 5, 5),
  ]);
  it('is the median of the venue\'s own cell cost, with the sides alongside', () => {
    const m = venueWindowMatrix([tick(1), tick(9), tick(9)], [1000]);
    const key = Object.keys(m).find((k) => k.startsWith('a1|'))!;
    expect(m[key][1000]).toMatchObject({ cost: 10, buyCost: 9, sellCost: 11, filled: 3, total: 3 });
  });
  it('best and worst take the lowest and highest cost, and need only one snapshot', () => {
    const ticks = [tick(1), tick(null), tick(null), tick(null), tick(9)];
    const key = (m: Record<string, unknown>) => Object.keys(m).find((k) => k.startsWith('a1|'))!;
    const best = venueWindowMatrix(ticks, [1000], 'best'), worst = venueWindowMatrix(ticks, [1000], 'worst');
    expect(best[key(best)][1000]).toMatchObject({ cost: 2, filled: 2, total: 5 });
    expect(worst[key(worst)][1000]).toMatchObject({ cost: 10, filled: 2, total: 5 });
  });
  it('has no value under half coverage, and still reports the coverage', () => {
    const m = venueWindowMatrix([tick(3), tick(null), tick(null), tick(null), tick(3)], [1000]);
    const key = Object.keys(m).find((k) => k.startsWith('a1|'))!;
    expect(m[key][1000]).toMatchObject({ cost: null, filled: 2, total: 5 });
    expect(m[Object.keys(m).find((k) => k.startsWith('b1|'))!][1000].cost).toBe(5);
  });
});

describe('windowMatrix — where a chain USUALLY sits', () => {
  /** one snapshot: arbitrum's best venue at `arb`, base's at `base` (null = cannot fill). */
  const tick = (arb: number | null, base: number | null) => venueCells([
    ...(arb == null ? [q('a1', 'arbitrum', 'buy', null), q('a1', 'arbitrum', 'sell', null)] : both('a1', 'arbitrum', arb, arb, { gasBps: 0.5 })),
    ...both('a2', 'arbitrum', 50, 50),
    ...(base == null ? [q('b1', 'base', 'buy', null), q('b1', 'base', 'sell', null)] : both('b1', 'base', base, base)),
  ]);

  it('is the median over snapshots of each snapshot\'s best venue — one lucky snapshot does not win', () => {
    // arbitrum: 1 once, then 9s. base: steady 5.
    const m = windowMatrix([tick(1, 5), tick(9, 5), tick(9, 5), tick(9, 5), tick(9, 5)], ['arbitrum', 'base'], [1000]);
    expect(m.arbitrum[1000]).toMatchObject({ cost: 9.5, filled: 5, total: 5, rank: 2 });
    expect(m.base[1000]).toMatchObject({ cost: 5, rank: 1, deltaBest: 0 });
    expect(m.arbitrum[1000].gasBps).toBe(0.5);
  });
  it('counts a snapshot where the chain could not fill against its coverage', () => {
    // base fills in 2 of 5 snapshots: under half → no value, with the reason
    const m = windowMatrix([tick(3, 5), tick(3, null), tick(3, null), tick(3, 5), tick(3, null)], ['arbitrum', 'base'], [1000]);
    expect(m.base[1000].cost).toBeNull();
    expect(m.base[1000]).toMatchObject({ filled: 2, total: 5, rank: null });
    expect(m.base[1000].reason).toBe('filled $1k in only 2 of 5 snapshots — too few for a median');
    expect(m.arbitrum[1000].rank).toBe(1);
  });
  it('explains chains with nothing to show', () => {
    const m = windowMatrix([tick(3, 5)], ['arbitrum', 'solana'], [1000], 'propamm');
    expect(m.solana[1000].reason).toBe('pair not traded on this chain');
    expect(m.arbitrum[1000].reason).toBe('no propamm venue is tracked for this pair on this chain');
    expect(windowMatrix([], ['arbitrum'], [1000]).arbitrum[1000].reason).toBe('no snapshot in this window');
  });
});

describe('KR percentile (against the competition)', () => {
  it('is the share of the OTHER venues with a strictly worse cost', () => {
    expect(competitionPercentile(1, [2, 3, 4, 5])).toBe(100);
    expect(competitionPercentile(3, [1, 2, 4, 5])).toBe(50);
    expect(competitionPercentile(9, [1, 2])).toBe(0);
  });
  it('a tie is not a win', () => {
    expect(competitionPercentile(2, [2, 3])).toBe(50);
  });
  it('has no value without competition', () => {
    expect(competitionPercentile(2, [])).toBeNull();
  });
  it('ranks the chain\'s BEST venue against every other venue on every chain, across the product\'s pairs', () => {
    const rows = [
      ...both('arb-1', 'arbitrum', 6, 4),                                  // 5
      ...both('arb-2', 'arbitrum', 3, 1),                                  // 2  ← best on arbitrum
      ...both('base-1', 'base', 2, 0),                                     // 1  (beats it)
      ...both('base-2', 'base', 10, 6),                                    // 8
      ...both('rh-1', 'robinhood', 9, 9, { market: 'ETH/USDG' }),          // 9  (same product, other pair)
      ...both('bsc-1', 'bsc', 1, 1, { status: 'partial', filledFull: false }), // does not fill → not in the population
    ];
    const kr = krCells(venueCells(rows), 'arbitrum', [1000]).find((k) => k.product === 'ETH')!;
    expect(kr).toMatchObject({ product: 'ETH', venueId: 'arb-2', cost: 2, competitors: 4 });
    expect(kr.percentile).toBe(75); // worse: arb-1, base-2, rh-1 — of 4 others
    expect(krCells(venueCells(rows), 'solana', [1000])).toEqual([]);
  });
});

describe('historyPoints', () => {
  it('gives one point per tick: chain cost + each venue\'s cell cost, never averaged across ticks', () => {
    const t1 = [...both('arb-1', 'arbitrum', 6, 4), ...both('arb-2', 'arbitrum', 3, 1)].map((r) => ({ ...r, tickTs: 1000 }));
    const t2 = [...both('arb-1', 'arbitrum', 2, 2), q('arb-2', 'arbitrum', 'buy', null), q('arb-2', 'arbitrum', 'sell', null)].map((r) => ({ ...r, tickTs: 2000 }));
    const pts = historyPoints([...t2, ...t1]);
    expect(pts.map((p) => p.tickTs)).toEqual([1000, 2000]);
    expect(pts[0].chains.arbitrum).toBe(2);
    expect(pts[1].chains.arbitrum).toBe(2);
    expect(pts[1].venues['arb-2|ETH/USDC']).toBeNull();
    expect(pts[0].venues['arb-1|ETH/USDC']).toBe(5);
  });
});
