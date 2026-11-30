// Direct propAMM adapters: the pure pricing pieces.
import { describe, expect, it } from 'vitest';
import { fillFromLevels } from '../elfomofi.js';

describe('fillFromLevels (ElfomoFi cumulative depth)', () => {
  // 1,000 in → 10 out, then 3,000 in → 28 out (the second 2,000 buys only 18)
  const levels = [{ amountIn: 1000n, amountOut: 10n * 10n ** 6n }, { amountIn: 3000n, amountOut: 28n * 10n ** 6n }];
  it('prices a size inside the first level from the origin', () => {
    expect(fillFromLevels(levels, 500n)).toBe(5n * 10n ** 6n);
  });
  it('returns a level exactly at its break', () => {
    expect(fillFromLevels(levels, 1000n)).toBe(10n * 10n ** 6n);
    expect(fillFromLevels(levels, 3000n)).toBe(28n * 10n ** 6n);
  });
  it('interpolates between two breaks at that segment\'s own price', () => {
    expect(fillFromLevels(levels, 2000n)).toBe(19n * 10n ** 6n);
  });
  it('does not fill past the last level, or with no depth', () => {
    expect(fillFromLevels(levels, 3001n)).toBeNull();
    expect(fillFromLevels([], 1n)).toBeNull();
    expect(fillFromLevels(levels, 0n)).toBeNull();
  });
});
