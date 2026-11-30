// Aggregator engine: the pure pieces (units, price, route shares) and the
// KyberSwap source's reading of a real response shape.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { legPx, toRaw } from '../aggregator/engine.js';
import { mergeShares, sharesFromPlan } from '../aggregator/source.js';
import { kyberswap } from '../aggregator/kyberswap.js';

describe('toRaw', () => {
  it('scales a human amount to raw units without a float tail', () => {
    expect(toRaw(10000, 6)).toBe(10_000_000_000n);
    expect(toRaw(5.5, 18)).toBe(5_500_000_000_000_000_000n);
    // never a fraction of one raw unit, whatever the float looks like
    expect(toRaw(5.87, 18) / 10n ** 6n).toBe(5_870_000_000_000n);
    expect(toRaw(0.1 + 0.2, 6)).toBe(300_000n);
    expect(toRaw(0, 6)).toBe(0n);
  });
});

describe('legPx', () => {
  const m = { base: { dec: 18 }, quote: { dec: 6 } };
  it('is quote per base on both sides', () => {
    // BUY: 10,000 USDC in → 5 WETH out = 2000
    expect(legPx('buy', 10_000_000_000n, 5n * 10n ** 18n, m)).toBeCloseTo(2000, 9);
    // SELL: 5 WETH in → 9,990 USDC out = 1998
    expect(legPx('sell', 5n * 10n ** 18n, 9_990_000_000n, m)).toBeCloseTo(1998, 9);
  });
  it('handles an 18-decimal stable against an 18-decimal base (BSC)', () => {
    const bsc = { base: { dec: 18 }, quote: { dec: 18 } };
    expect(legPx('buy', 1700n * 10n ** 18n, 10n ** 18n, bsc)).toBeCloseTo(1700, 9);
  });
});

describe('mergeShares', () => {
  it('folds repeated paths, normalises, and sorts largest first', () => {
    expect(mergeShares([{ venue: 'a', share: 0.2 }, { venue: 'b', share: 0.5 }, { venue: 'a', share: 0.3 }]))
      .toEqual([{ venue: 'a', share: 0.5 }, { venue: 'b', share: 0.5 }]);
    expect(mergeShares([{ venue: 'a', share: 3 }, { venue: 'b', share: 1 }])).toEqual([{ venue: 'a', share: 0.75 }, { venue: 'b', share: 0.25 }]);
    expect(mergeShares([])).toEqual([]);
  });
});

describe('sharesFromPlan (Jupiter / DFlow route plans)', () => {
  const USDC = 'USDC', USD1 = 'USD1', SOL = 'SOL';
  it('gives each path its share of the input, following a multi-hop path to its end', () => {
    // the DFlow answer seen live on 2026-11-30: 62% direct, 38% via a stable hop
    const shares = sharesFromPlan([
      { venue: 'BisonFi', inputMint: USDC, outputMint: SOL, inAmount: '62350000000', outAmount: '883036000655' },
      { venue: 'Raydium CLMM', inputMint: USDC, outputMint: USD1, inAmount: '37650000000', outAmount: '37690404940' },
      { venue: 'Scorch', inputMint: USD1, outputMint: SOL, inAmount: '37690404940', outAmount: '533150440000' },
    ], USDC, 100_000_000_000n);
    expect(shares).toEqual([{ venue: 'BisonFi', share: 0.6235 }, { venue: 'Raydium CLMM → Scorch', share: 0.3765 }]);
  });
  it('is empty for an empty plan', () => {
    expect(sharesFromPlan([], USDC, 1n)).toEqual([]);
  });
});

describe('kyberswap.route', () => {
  afterEach(() => vi.unstubAllGlobals());
  const req = { chain: 'arbitrum' as const, tokenIn: '0xaaaa' as const, tokenOut: '0xbbbb' as const, amountIn: 100_000_000_000n, taker: '0xdead' as const };
  const reply = (body: unknown, status = 200) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it('reads amount, gas and per-path shares from a route summary', async () => {
    reply({ code: 0, data: { routeSummary: { amountOut: '58737144925704083023', gas: '5177592', route: [
      [{ exchange: 'kipseli-prop', swapAmount: '60000000000' }],
      [{ exchange: 'uniswapv3', swapAmount: '30000000000' }, { exchange: 'pmm-13', swapAmount: '1' }],
      [{ exchange: 'kipseli-prop', swapAmount: '10000000000' }],
    ] } } });
    const r = await kyberswap.route(req);
    expect(r).toMatchObject({ amountOut: 58737144925704083023n, gas: 5177592 });
    expect('shares' in r && r.shares).toEqual([{ venue: 'kipseli-prop', share: 0.7 }, { venue: 'uniswapv3 → pmm-13', share: 0.3 }]);
  });
  it('reports the API\'s own reason when there is no route', async () => {
    reply({ code: 4008, message: 'route not found' }, 400);
    expect(await kyberswap.route(req)).toMatchObject({ failure: expect.stringContaining('route not found') });
  });
  it('flags a rate limit so the queue pauses', async () => {
    reply({}, 429);
    expect(await kyberswap.route(req)).toMatchObject({ rateLimited: true });
  });
});
