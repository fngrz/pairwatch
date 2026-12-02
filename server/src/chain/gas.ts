import { encodeFunctionData, parseAbi, serializeTransaction, type PublicClient } from 'viem';
import { TOKENS, type ChainId } from '@shared';

/**
 * What a swap's gas costs on a chain at one block — read ONCE per tick per
 * chain and applied to every leg, so gas is priced at the same pinned block as
 * the quotes it is added to.
 *
 * gas_usd(leg) = (execGas + 21,000 + calldataGas + l1Gas) × weiPerGas × nativeUsd
 *              + (l1FeeWei + operatorFee(gas)) × nativeUsd
 *
 * `weiPerGas` is what the block's users ACTUALLY PAID per gas — the median
 * effective gas price of its transactions (base fee + the tip each one paid),
 * not the base fee alone, which leaves out the tip a swap needs to be included
 * on Base and is zero on BNB Chain. Nitro chains (Arbitrum One, Robinhood
 * Chain) do not charge tips: everyone pays the base fee, so it IS the
 * effective price there.
 *
 * `execGas` is the gas the swap burned when it was actually EXECUTED in the
 * tick's simulation (chain/swap-sim.ts). When a leg could not be simulated it
 * falls back to the venue quoter's own estimate of the pool swap (which stops
 * before the token transfers) and the row keeps method 'quoter'.
 *
 * The L1 data fee is chain-family specific and is estimated for a
 * representative single-hop swap calldata (a router exactInputSingle):
 *  - Arbitrum One / Robinhood Chain (Nitro): NodeInterface reports it as extra
 *    L2 gas units (`l1Gas`).
 *  - Base (OP Stack): GasPriceOracle reports it in wei (`l1FeeWei`).
 * A failed L1 read is reported (`l1Error`) and priced as zero — never guessed.
 */

export interface GasPricing {
  /** L2 execution price at the pinned block, wei per gas. */
  weiPerGas: bigint;
  /** where `weiPerGas` came from: the block's median effective gas price, its
   *  base fee (Nitro, or a block with no user transaction), or the node's own
   *  gas price (no base fee and no transaction to read). */
  priceMethod: 'block_median' | 'base_fee' | 'node_gas_price';
  /** intrinsic gas of the swap transaction's calldata (16 / 4 gas per
   *  non-zero / zero byte of a representative single-hop swap). */
  calldataGas: number;
  /** L1 data cost expressed as L2 gas units (Nitro chains). */
  l1Gas: bigint;
  /** L1 data cost in wei (OP Stack chains). */
  l1FeeWei: bigint;
  /** OP Stack operator fee, linear in the gas used: `opFeeConstWei` per
   *  transaction + `opFeePerMGasWei` per million gas. Zero where there is none. */
  opFeeConstWei: bigint;
  opFeePerMGasWei: bigint;
  /** USD price of the native gas token (frozen tick reference). */
  nativeUsd: number;
  l1Error?: string;
}

/** added to every quoter gas estimate: the base cost of any transaction. */
export const TX_INTRINSIC_GAS = 21_000;

const NITRO: ReadonlySet<ChainId> = new Set(['arbitrum', 'robinhood']);
const NODE_INTERFACE = '0x00000000000000000000000000000000000000C8' as const;
const OP_GAS_ORACLE = '0x420000000000000000000000000000000000000F' as const;

const nodeInterfaceAbi = parseAbi([
  'function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)',
]);
const opOracleAbi = parseAbi(['function getL1Fee(bytes data) view returns (uint256)', 'function getOperatorFee(uint256 gasUsed) view returns (uint256)']);
const routerAbi = parseAbi([
  'struct P { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(P params) payable returns (uint256)',
]);

/** calldata of a typical single-hop swap on this chain (real token addresses,
 *  a 5-figure amount) — what the L1 data fee is estimated for. */
function representativeSwapCalldata(chain: ChainId): `0x${string}` {
  const addr = (key: string) => (TOKENS[key]?.deployments[chain]?.address ?? '0x0000000000000000000000000000000000000001') as `0x${string}`;
  const stable = Object.keys(TOKENS).find((k) => TOKENS[k].stable && TOKENS[k].deployments[chain]) ?? 'USDC';
  return encodeFunctionData({
    abi: routerAbi, functionName: 'exactInputSingle',
    args: [{
      tokenIn: addr(stable), tokenOut: addr('WETH'), fee: 500, recipient: '0x1111111111111111111111111111111111111111',
      amountIn: 12_345_678_901n, amountOutMinimum: 7_654_321_098_765_432n, sqrtPriceLimitX96: 0n,
    }],
  });
}

/** true when the chain's gas price is read from the block's transactions (so
 *  the tick must fetch the block WITH them). Nitro charges the base fee only. */
export const pricedFromBlockTxs = (chain: ChainId): boolean => !NITRO.has(chain);

/** the block fields the gas price is derived from (a viem block with transactions). */
export interface GasBlock {
  baseFeePerGas?: bigint | null;
  transactions?: readonly unknown[];
}

/**
 * The median effective gas price of a block's transactions: for each one,
 * what it paid per gas — min(maxFee, baseFee + tip) for a fee-market
 * transaction, its gas price for a legacy one. System transactions (an OP
 * deposit, a zero-price validator transaction on BNB Chain) pay nothing and are
 * left out. null when the block has no paying transaction.
 */
export function medianEffectiveGasPrice(block: GasBlock): bigint | null {
  const base = block.baseFeePerGas ?? 0n;
  const paid: bigint[] = [];
  for (const t of block.transactions ?? []) {
    if (typeof t !== 'object' || t === null) continue; // hashes only: nothing to read
    const tx = t as { gasPrice?: bigint | null; maxFeePerGas?: bigint | null; maxPriorityFeePerGas?: bigint | null };
    let price: bigint | null = null;
    if (tx.maxFeePerGas != null && tx.maxPriorityFeePerGas != null) {
      const want = base + tx.maxPriorityFeePerGas;
      price = want < tx.maxFeePerGas ? want : tx.maxFeePerGas;
    } else if (tx.gasPrice != null) price = tx.gasPrice;
    if (price != null && price > 0n) paid.push(price);
  }
  if (!paid.length) return null;
  paid.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = paid.length;
  return (paid[(n - 1) >> 1] + paid[n >> 1]) / 2n;
}

/** the swap as the bytes a user would broadcast — a signed fee-market
 *  transaction (the signature is filler of the right size and entropy), which
 *  is what the OP Stack charges L1 data for, not the calldata alone. */
function signedEnvelope(chainId: number, data: `0x${string}`, weiPerGas: bigint): `0x${string}` {
  return serializeTransaction(
    { type: 'eip1559', chainId, nonce: 137, to: '0x1111111111111111111111111111111111111111', value: 0n, data, gas: 250_000n, maxFeePerGas: weiPerGas * 2n + 1n, maxPriorityFeePerGas: weiPerGas / 10n + 1n },
    { r: '0x8f3a1c5d7e9b2a4c6e8f0a1b3c5d7e9f2a4b6c8d0e1f3a5b7c9d1e2f4a6b8c0d', s: '0x3b5d7f9a1c2e4a6b8d0f1a3c5e7b9d2f4a6c8e0b1d3f5a7c9e2b4d6f8a0c1e3f', yParity: 1 },
  );
}

/** `client` must already be pinned to the tick's block; `block` is that block
 *  (with its transactions where `pricedFromBlockTxs`). */
export async function readGasPricing(client: PublicClient, chain: ChainId, block: GasBlock | null | undefined, nativeUsd: number): Promise<GasPricing> {
  const baseFee = block?.baseFeePerGas ?? null;
  const median = pricedFromBlockTxs(chain) && block ? medianEffectiveGasPrice(block) : null;
  let weiPerGas: bigint;
  let priceMethod: GasPricing['priceMethod'];
  if (median != null) { weiPerGas = median; priceMethod = 'block_median'; }
  else if (baseFee != null && baseFee > 0n) { weiPerGas = baseFee; priceMethod = 'base_fee'; }
  // BNB Chain reports a base fee of ZERO (its fee is all priority price), which
  // would price every swap as free — the node's gas price is the last resort.
  else { weiPerGas = await client.getGasPrice(); priceMethod = 'node_gas_price'; }
  const data = representativeSwapCalldata(chain);
  let calldataGas = 0;
  for (let i = 2; i < data.length; i += 2) calldataGas += data.slice(i, i + 2) === '00' ? 4 : 16;
  const out: GasPricing = { weiPerGas, priceMethod, calldataGas, l1Gas: 0n, l1FeeWei: 0n, opFeeConstWei: 0n, opFeePerMGasWei: 0n, nativeUsd };
  try {
    if (NITRO.has(chain)) {
      const { result } = await client.simulateContract({
        address: NODE_INTERFACE, abi: nodeInterfaceAbi, functionName: 'gasEstimateL1Component',
        args: ['0x1111111111111111111111111111111111111111', false, data],
      });
      out.l1Gas = result[0];
    } else if (chain === 'base') {
      out.l1FeeWei = await client.readContract({ address: OP_GAS_ORACLE, abi: opOracleAbi, functionName: 'getL1Fee', args: [signedEnvelope(client.chain?.id ?? 8453, data, weiPerGas)] });
    }
  } catch (e) {
    out.l1Error = e instanceof Error ? e.message.split('\n')[0] : String(e);
  }
  if (chain === 'base') {
    // the operator fee is linear in gas used; two readings give both terms
    // whatever the formula's scaling. A chain without one reverts: zero.
    try {
      const [at0, at1m] = await Promise.all([0n, 1_000_000n].map((g) => client.readContract({ address: OP_GAS_ORACLE, abi: opOracleAbi, functionName: 'getOperatorFee', args: [g] })));
      out.opFeeConstWei = at0;
      out.opFeePerMGasWei = at1m > at0 ? at1m - at0 : 0n;
    } catch { /* no operator fee on this chain */ }
  }
  return out;
}

/** USD cost of one swap whose EXECUTION measured `execGas` gas units (the
 *  simulated swap, or the quoter's estimate as a fallback): execution +
 *  transaction intrinsic + calldata + L1 data. */
export function gasUsdOf(p: GasPricing, execGas: number): { gasUsed: number; gasUsd: number } {
  const gasUsed = execGas + TX_INTRINSIC_GAS + p.calldataGas + Number(p.l1Gas);
  const units = BigInt(Math.round(gasUsed));
  const operatorFee = p.opFeeConstWei + (p.opFeePerMGasWei * units) / 1_000_000n;
  const wei = units * p.weiPerGas + p.l1FeeWei + operatorFee;
  return { gasUsed, gasUsd: (Number(wei) / 1e18) * p.nativeUsd };
}
