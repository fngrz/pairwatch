import { describe, it, expect } from 'vitest';
import { swapFeesInBlock, median } from '../chain/solana-fee.js';
import { gasUsdOf, medianEffectiveGasPrice, TX_INTRINSIC_GAS, type GasPricing } from '../chain/gas.js';

describe('medianEffectiveGasPrice', () => {
  it('a fee-market transaction pays base fee + tip, capped at its max fee', () => {
    const block = { baseFeePerGas: 100n, transactions: [
      { maxFeePerGas: 500n, maxPriorityFeePerGas: 10n },  // 110
      { maxFeePerGas: 105n, maxPriorityFeePerGas: 50n },  // capped: 105
      { maxFeePerGas: 900n, maxPriorityFeePerGas: 300n }, // 400
    ] };
    expect(medianEffectiveGasPrice(block)).toBe(110n);
  });
  it('a legacy transaction pays its gas price; system transactions that pay nothing are left out', () => {
    const block = { baseFeePerGas: 0n, transactions: [{ gasPrice: 0n }, { gasPrice: 1_000n }, { gasPrice: 3_000n }] };
    expect(medianEffectiveGasPrice(block)).toBe(2_000n);
  });
  it('no paying transaction (or hashes only) gives null — the caller falls back to the base fee', () => {
    expect(medianEffectiveGasPrice({ baseFeePerGas: 7n, transactions: [] })).toBeNull();
    expect(medianEffectiveGasPrice({ baseFeePerGas: 7n, transactions: ['0xabc'] })).toBeNull();
  });
});

describe('gasUsdOf', () => {
  const p: GasPricing = { weiPerGas: 10n ** 9n, priceMethod: 'block_median', calldataGas: 1_000, l1Gas: 0n, l1FeeWei: 0n, opFeeConstWei: 0n, opFeePerMGasWei: 0n, nativeUsd: 2_000 };
  it('execution + intrinsic + calldata, priced at the effective gas price', () => {
    const g = gasUsdOf(p, 78_000);
    expect(g.gasUsed).toBe(78_000 + TX_INTRINSIC_GAS + 1_000);
    expect(g.gasUsd).toBeCloseTo(100_000 * 1e-9 * 2_000, 12);
  });
  it('adds the L1 data fee and the operator fee (constant + per gas)', () => {
    const g = gasUsdOf({ ...p, l1FeeWei: 5n * 10n ** 13n, opFeeConstWei: 10n ** 13n, opFeePerMGasWei: 10n ** 14n }, 78_000);
    // 1e14 (execution) + 5e13 (L1) + 1e13 (constant) + 1e14 × 0.1 (per gas) = 1.7e14 wei
    expect(g.gasUsd).toBeCloseTo(1.7e14 / 1e18 * 2_000, 12);
  });
});

describe('Solana swap fee', () => {
  const JUP = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
  const TIP = '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5';
  const tx = (keys: string[], fee: number, over: object = {}) => ({ transaction: { message: { accountKeys: keys } }, meta: { err: null, fee, preBalances: keys.map(() => 100), postBalances: keys.map(() => 100), ...over } });
  it('counts successful Jupiter swaps only: fee plus any Jito tip', () => {
    const block = { transactions: [
      tx(['payer', JUP], 5_000),
      tx(['payer', 'other-program'], 9_999),                                   // not a swap
      tx(['payer', JUP], 7_000, { err: { InstructionError: [0, 'Custom'] } }), // failed
      tx(['payer', TIP, JUP], 6_000, { preBalances: [100, 100, 100], postBalances: [50, 10_100, 100] }), // + 10,000 tip
    ] };
    expect(swapFeesInBlock(block)).toEqual([5_000, 16_000]);
  });
  it('finds a tip account loaded through a lookup table (balances follow the static keys)', () => {
    const block = { transactions: [tx(['payer', JUP], 5_000, { loadedAddresses: { writable: [TIP], readonly: [] }, preBalances: [100, 100, 0], postBalances: [100, 100, 2_000] })] };
    expect(swapFeesInBlock(block)).toEqual([7_000]);
  });
  it('a missing block is no swaps; the median is the middle', () => {
    expect(swapFeesInBlock(null)).toEqual([]);
    expect(median([9, 1, 5])).toBe(5);
    expect(median([1, 3])).toBe(2);
  });
});
