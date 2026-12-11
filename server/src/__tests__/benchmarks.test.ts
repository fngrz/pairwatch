import { describe, it, expect } from 'vitest';
import { CEX_TAKER_FEE_BPS, benchmarks, cexCosts, cexFeeBps, noPropId, versusCex, type BenchQuote, type SnapshotQuote } from '@shared';
import { cexRows, walkBook } from '../cex-depth.js';
import { netOfReference, toSnapshotRows } from '../collector/rows.js';
import { JUPITER_PROPAMMS, KYBERSWAP_PROPAMMS, ZEROEX_PROPAMMS, propAmmShare, propShareOfVenue } from '../venues/aggregator/propamm.js';

const SIZES = [1000, 10000];
type Row = SnapshotQuote & { tickTs: number };
const row = (over: Partial<Row>): Row => ({
  tickTs: 1, chain: 'arbitrum', venueId: 'kyberswap-arbitrum', venueKind: 'aggregator', market: 'ETH/USDC', sizeUsd: 1000, side: 'buy',
  px: 1, refMid: 1, costBps: 2, filledFull: true, feeBps: 0, gasUsed: 1, gasUsd: 0.01, gasBps: 0.1, blockNumber: null, method: 'api_quote', status: 'ok', reason: null, ...over,
});
/** both sides of one venue cell at one tick. */
const cell = (over: Partial<Row>, buy: number, sell: number): Row[] => [row({ ...over, side: 'buy', costBps: buy }), row({ ...over, side: 'sell', costBps: sell })];
const baseline = (rows: Row[]): BenchQuote[] => rows.map((r) => ({ ...r, venueId: noPropId(r.venueId), role: 'baseline' as const }));

describe('propAMM lists', () => {
  it('KyberSwap: its own -prop / propamm tags, through path and maker-prefix labels', () => {
    expect(propAmmShare([{ venue: 'kipseli-prop → pancake-v3', share: 0.4 }, { venue: 'uniswapv3', share: 0.6 }], KYBERSWAP_PROPAMMS)).toBeCloseTo(0.4);
    expect(propAmmShare([{ venue: 'pmm-21/kipseli-prop', share: 1 }], KYBERSWAP_PROPAMMS)).toBe(1);
    expect(propAmmShare([{ venue: 'lunarbase', share: 1 }], KYBERSWAP_PROPAMMS)).toBe(1);
  });
  it('signed-quote makers and order books are not propAMMs', () => {
    expect(propAmmShare([{ venue: 'pmm-13/uniswapv3', share: 1 }], KYBERSWAP_PROPAMMS)).toBe(0);
    expect(propAmmShare([{ venue: '0x_RFQ', share: 0.5 }, { venue: 'Hanji', share: 0.5 }], ZEROEX_PROPAMMS)).toBe(0);
    expect(propAmmShare([{ venue: 'JupiterRfqV2', share: 1 }], JUPITER_PROPAMMS)).toBe(0);
  });
  it('a stored route is read with the list of the router that produced it', () => {
    expect(propShareOfVenue('zeroex-base', [{ venue: 'LunarBase', share: 1 }])).toBe(1);
    expect(propShareOfVenue('jupiter-solana', [{ venue: 'HumidiFi', share: 0.7 }, { venue: 'Whirlpool', share: 0.3 }])).toBeCloseTo(0.7);
    expect(propShareOfVenue('uniswap-v3-arbitrum', [{ venue: 'LunarBase', share: 1 }])).toBe(0);
  });
});

describe('benchmarks: with and without propAMMs', () => {
  it('delta is without − with, per snapshot, then the median', () => {
    const withRows = [1, 2, 3].flatMap((t, i) => cell({ tickTs: t, route: [{ venue: 'metric-propamm', share: 0.5 }] }, [2, 2, 2][i], 2));
    const without = baseline([1, 2, 3].flatMap((t, i) => cell({ tickTs: t }, [4, 6, 2][i], 2)));
    const { propValue } = benchmarks(withRows, without, SIZES, propShareOfVenue, []);
    const c = propValue.find((p) => p.venueId === 'kyberswap-arbitrum')!.cells[1000];
    // per-trade costs with gas: with = 2.1 each tick; without = 3.1, 4.1, 2.1 → deltas 1, 2, 0
    expect(c.deltaBps).toBeCloseTo(1);
    expect(c.withBps).toBeCloseTo(2.1);
    expect(c.withoutBps).toBeCloseTo(3.1);
    expect(c.propShare).toBeCloseTo(0.5);
    expect(c.ticks).toBe(3);
  });
  it('a size one of the two quotes did not fill has no value', () => {
    const without = baseline(cell({ status: 'no_quote', costBps: null }, 0, 0));
    const { propValue } = benchmarks(cell({}, 2, 2), without, SIZES, propShareOfVenue, []);
    expect(propValue[0]?.cells[1000].deltaBps ?? null).toBeNull();
  });
  it('negative when the router was cheaper without propAMMs', () => {
    const { propValue } = benchmarks(cell({ route: [{ venue: 'lunarbase', share: 1 }] }, 60, 2), baseline(cell({}, 2, 2)), SIZES, propShareOfVenue, []);
    expect(propValue[0].cells[1000].deltaBps).toBeCloseTo(-29);
  });
});

describe('benchmarks: quote against its simulated transaction', () => {
  it("the median of each snapshot's worse side; reverts are counted, not averaged", () => {
    const rows = [
      row({ tickTs: 1, side: 'buy', verifyBps: 0.2 }), row({ tickTs: 1, side: 'sell', verifyBps: 1.5 }),
      row({ tickTs: 2, side: 'buy', verifyBps: -0.4 }), row({ tickTs: 2, side: 'sell', reason: 'its transaction did not execute in simulation (swap reverted)' }),
      row({ tickTs: 3, side: 'buy', reason: 'not simulated: the simulation wallet holds only USDC and SOL' }),
    ];
    const c = benchmarks(rows, [], SIZES, propShareOfVenue, []).verify[0].cells[1000];
    expect(c.legs).toBe(4);
    expect(c.failed).toBe(1);
    expect(c.gapBps).toBeCloseTo((1.5 - 0.4) / 2);
  });
  it('median delay per router, the net gap beside the raw one, and how many legs came back short', () => {
    const rows = [
      row({ tickTs: 1, side: 'buy', verifyBps: 2, verifyNetBps: 0.5, verifyDelayMs: 900 }), row({ tickTs: 1, side: 'sell', verifyBps: 1, verifyNetBps: 2.5, verifyDelayMs: 1100 }),
      row({ tickTs: 2, side: 'buy', verifyBps: -1, verifyNetBps: -0.2, verifyDelayMs: 700 }), row({ tickTs: 2, side: 'sell', verifyBps: 0, verifyDelayMs: 1300 }),
      row({ tickTs: 3, side: 'buy', reason: 'its transaction did not execute in simulation (swap reverted)' }),
    ];
    const v = benchmarks(rows, [], SIZES, propShareOfVenue, []).verify[0];
    expect(v.delayMs).toBe(1000); // median of 700, 900, 1100, 1300
    const c = v.cells[1000];
    expect(c.gapBps).toBeCloseTo(1); // worse sides: 2 and 0
    expect(c.netBps).toBeCloseTo((2.5 - 0.2) / 2); // worse net sides: 2.5 and −0.2 (the one leg that has a net)
    expect(c.short).toBe(2); // 2 and 1 are short; −1 and 0 are not; the revert is not counted
    expect(c.legs - c.failed).toBe(4);
  });
  it('no net figure and no delay when none was recorded', () => {
    const v = benchmarks([row({ verifyBps: 1 })], [], SIZES, propShareOfVenue, []).verify[0];
    expect(v.delayMs).toBeNull();
    expect(v.cells[1000].netBps).toBeNull();
  });
});

describe('a gap net of the reference', () => {
  it('a price that rose explains a buy coming back short, and hides a sell that did', () => {
    // the reference rose 3 bps between the quote and the simulation
    expect(netOfReference('buy', 3, 1000, 1000.3)).toBeCloseTo(0);
    expect(netOfReference('sell', -3, 1000, 1000.3)).toBeCloseTo(0);
    expect(netOfReference('sell', 1, 1000, 1000.3)).toBeCloseTo(4);
    // and a price that fell does the opposite
    expect(netOfReference('buy', 0, 1000, 999.5)).toBeCloseTo(5);
  });
  it('is null when the reference is not on record at either moment', () => {
    expect(netOfReference('buy', 3, 0, 1000)).toBeNull();
    expect(netOfReference('buy', 3, 1000, 0)).toBeNull();
  });
  it('a row carries the delay and the net gap, read from the reference at the quote and at the simulation', () => {
    const mids = new Map([[1_000, 2000], [2_500, 2000.4]]); // +2 bps over 1.5 s
    const rows = toSnapshotRows({
      venue: { id: 'zeroex-base', name: '0x', color: { light: '#000', dark: '#fff' }, kind: 'aggregator', role: 'venue', chain: 'base' },
      chain: 'base', method: 'api_quote', markets: ['ETH/USDC'], sizes: [1000], misses: [], mids: new Map([['ETH/USDC', 2000]]), blockNumber: null,
      midAt: (_m, ts) => mids.get(ts) ?? 0,
      rows: [{ venueId: 'zeroex-base', market: 'ETH/USDC', sizeUsd: 1000, askPx: 2001, bidPx: 1999, askBps: 5, bidBps: -5, spreadBps: 10, filledFull: true, feeBps: 0, ts: 1_000,
        verifyAskBps: 2.5, verifyAskQuoteTs: 1_000, verifyAskDelayMs: 1_500, verifyBidBps: 1 }],
    });
    const buy = rows.find((r) => r.side === 'buy')!, sell = rows.find((r) => r.side === 'sell')!;
    expect(buy.verifyDelayMs).toBe(1500);
    expect(buy.verifyNetBps).toBeCloseTo(0.5);
    // the sell was simulated, but its timing was not recorded: raw gap only
    expect(sell.verifyBps).toBe(1);
    expect(sell.verifyNetBps).toBeUndefined();
  });
});

describe('centralised exchange order books', () => {
  const book = { bids: [[99, 5], [98, 100]] as [number, number][], asks: [[101, 5], [102, 100]] as [number, number][] };
  it('walks the book best price first, and says when it holds less than the size', () => {
    expect(walkBook(book.asks, 10)).toEqual({ px: (5 * 101 + 5 * 102) / 10, full: true });
    expect(walkBook(book.asks, 1000).full).toBe(false);
  });
  it("cost is against the book's own mid, with no fee; a short book is partial, never a price for less", () => {
    const rows = cexRows('binance', 'ETH/USDT', book, [100, 100_000]);
    const buy = rows.find((r) => r.sizeUsd === 100 && r.side === 'buy')!;
    expect(buy.refMid).toBe(100);
    expect(buy.costBps).toBeCloseTo(100); // 1 unit at 101 against a mid of 100
    expect(buy.feeBps).toBeNull();
    expect(buy.role).toBe('cex');
    expect(rows.find((r) => r.sizeUsd === 100_000 && r.side === 'buy')!.status).toBe('partial');
  });
  it('an unreadable book is rows that say why', () => {
    const rows = cexRows('kraken', 'ETH/USD', null, [100], 'order book unavailable (timeout)');
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe('no_quote');
    expect(rows[0].reason).toBe('order book unavailable (timeout)');
  });
  it('folds into a per-trade median, only for the selected books; the fee is the view\'s', () => {
    const stamp = (t: number, rs: ReturnType<typeof cexRows>): BenchQuote[] => rs.map((r) => ({ ...r, tickTs: t }));
    const bench = [...stamp(1, cexRows('binance', 'ETH/USDT', book, [100])), ...stamp(1, cexRows('binance', 'BTC/USDT', book, [100]))];
    const { cex } = benchmarks([], bench, [100], propShareOfVenue, ['ETH/USDT']);
    expect(cex).toHaveLength(1);
    expect(cex[0].exchange).toBe('binance');
    expect(cex[0].cells[100].costBps).toBeCloseTo(100);
    expect(cexFeeBps('binance', 'none')).toBe(0);
    expect(cexFeeBps('binance', 'entry')).toBe(10);
    expect(cexFeeBps('kraken', 'mid')).toBe(18);
  });
});

describe('compare with CEX', () => {
  // two exchanges with different books: the cost of 1 unit is 100 bps on one, 300 on the other
  const tight = { bids: [[99, 50]] as [number, number][], asks: [[101, 50]] as [number, number][] };
  const wide = { bids: [[97, 50]] as [number, number][], asks: [[103, 50]] as [number, number][] };
  const books = [...cexRows('binance', 'ETH/USDT', tight, [100]), ...cexRows('kraken', 'ETH/USD', wide, [100])];
  it('the order book alone: the median across exchanges of each one\'s walked cost, per side', () => {
    const c = cexCosts(books, 'book');
    expect(c.get('ETH|100|buy')).toBeCloseTo(200); // median of 100 and 300
    expect(c.get('ETH|100|sell')).toBeCloseTo(200);
  });
  it('a tier adds EACH exchange\'s own fee before the median is taken', () => {
    const c = cexCosts(books, 'entry');
    const want = (100 + CEX_TAKER_FEE_BPS.binance.entry + 300 + CEX_TAKER_FEE_BPS.kraken.entry) / 2;
    expect(c.get('ETH|100|buy')).toBeCloseTo(want);
  });
  it('a size the book could not fill does not count', () => {
    const c = cexCosts(cexRows('binance', 'ETH/USDT', tight, [1_000_000]), 'book');
    expect(c.size).toBe(0);
  });
  it('an on-chain row loses its side\'s CEX cost; negative means on-chain was cheaper; gas is untouched', () => {
    const costs = new Map([['ETH|1000|buy', 5], ['ETH|1000|sell', 7]]);
    const [buy, sell] = versusCex([row({ side: 'buy', costBps: 3, gasBps: 0.4 }), row({ side: 'sell', costBps: 9, gasBps: 0.4 })], costs);
    expect(buy.costBps).toBeCloseTo(-2);
    expect(sell.costBps).toBeCloseTo(2);
    expect(buy.gasBps).toBe(0.4);
  });
  it('a wrapped asset is compared with its underlying asset\'s book', () => {
    const [r] = versusCex([row({ market: 'WBTC/USDC', costBps: 4 })], new Map([['BTC|1000|buy', 1]]));
    expect(r.costBps).toBeCloseTo(3);
  });
  it('with no book for its asset and size, a row has no value and says why — never the mid figure', () => {
    const [r] = versusCex([row({ costBps: 3 })], new Map());
    expect(r.costBps).toBeNull();
    expect(r.status).toBe('no_reference');
    expect(r.reason).toMatch(/order book/);
  });
  it('a row that had no cost stays as it was', () => {
    const empty = row({ costBps: null, status: 'no_quote', reason: 'no route' });
    expect(versusCex([empty], new Map())[0]).toBe(empty);
  });
});
