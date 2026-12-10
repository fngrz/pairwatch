import { encodeFunctionData, parseAbi, serializeTransaction, type Address, type Hex, type PublicClient } from 'viem';
import { TOKENS, type ChainId } from '@shared';

/**
 * What a swap's gas costs on a chain at one block — read at the tick's pinned
 * block, so gas is priced at the same block as the quotes it is added to. The
 * PRICE per gas is one figure per chain; the DATA a transaction posts is read
 * per swap wherever the swap's own transaction was simulated.
 *
 * gas_usd(leg) = (execGas + 21,000 + calldataGas + l1Gas) × weiPerGas × nativeUsd
 *              + (l1FeeWei + operatorFee(gas)) × nativeUsd
 *
 * `weiPerGas` is what the block's users ACTUALLY PAID per gas — the median
 * `effectiveGasPrice` of its transaction RECEIPTS, i.e. what each chain itself
 * says it charged (base fee + whatever tip it collected). It is read the same
 * way on every chain: nothing here assumes which chains charge a priority fee
 * (a chain that turns a priority auction on is picked up with no change), and
 * the base fee alone is only the fallback for a block with no paying
 * transaction or a node that will not serve receipts.
 *
 * `execGas` is the gas the swap burned when it was actually EXECUTED in the
 * tick's simulation (chain/swap-sim.ts). When a leg could not be simulated it
 * falls back to the venue quoter's own estimate of the pool swap (which stops
 * before the token transfers) and the row keeps method 'quoter'.
 *
 * The data cost (`calldataGas`, `l1Gas`, `l1FeeWei`) is chain-family specific:
 *  - Arbitrum One / Robinhood Chain (Nitro): NodeInterface reports the L1 data
 *    fee as extra L2 gas units (`l1Gas`).
 *  - Base (OP Stack): GasPriceOracle reports it in wei (`l1FeeWei`).
 * A leg whose router transaction was simulated carries ITS OWN transaction's
 * figures (`readTxDataCosts` — the calldata it would really post). Every other
 * leg — a pool-direct fallback, a quoter estimate — uses the chain's
 * representative single-hop swap (a router exactInputSingle), read once here.
 * A failed L1 read is reported (`l1Error`) and priced as zero — never guessed.
 */

/** what one transaction's DATA costs: its calldata's intrinsic gas and the L1
 *  data fee, in whichever unit the chain charges it. */
export interface TxDataCost { calldataGas: number; l1Gas: bigint; l1FeeWei: bigint }

export interface GasPricing {
  /** L2 execution price at the pinned block, wei per gas. */
  weiPerGas: bigint;
  /** where `weiPerGas` came from: the median effective gas price of the
   *  block's receipts, its base fee (no paying transaction, or receipts not
   *  served), or the node's own gas price (neither). */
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

/** one transaction receipt, as far as the gas price needs it (JSON-RPC hex). */
export interface GasReceipt { effectiveGasPrice?: string | null; gasUsed?: string | null }

/**
 * The median effective gas price over a block's receipts. Entries that paid
 * nothing or used no gas are system transactions (an OP deposit, a Nitro
 * internal transaction, a zero-price validator transaction on BNB Chain) and
 * are left out. null when the block has no paying transaction.
 */
export function medianEffectiveGasPrice(receipts: readonly GasReceipt[]): bigint | null {
  const paid: bigint[] = [];
  for (const r of receipts) {
    if (!r?.effectiveGasPrice || !r.gasUsed) continue;
    const price = BigInt(r.effectiveGasPrice);
    if (price > 0n && BigInt(r.gasUsed) > 0n) paid.push(price);
  }
  if (!paid.length) return null;
  paid.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = paid.length;
  return (paid[(n - 1) >> 1] + paid[n >> 1]) / 2n;
}

/** the swap as the bytes a user would broadcast — a signed fee-market
 *  transaction (the signature is filler of the right size and entropy), which
 *  is what the OP Stack charges L1 data for, not the calldata alone. */
function signedEnvelope(chainId: number, data: `0x${string}`, weiPerGas: bigint, to: Address = '0x1111111111111111111111111111111111111111'): `0x${string}` {
  return serializeTransaction(
    { type: 'eip1559', chainId, nonce: 137, to, value: 0n, data, gas: 250_000n, maxFeePerGas: weiPerGas * 2n + 1n, maxPriorityFeePerGas: weiPerGas / 10n + 1n },
    { r: '0x8f3a1c5d7e9b2a4c6e8f0a1b3c5d7e9f2a4b6c8d0e1f3a5b7c9d1e2f4a6b8c0d', s: '0x3b5d7f9a1c2e4a6b8d0f1a3c5e7b9d2f4a6c8e0b1d3f5a7c9e2b4d6f8a0c1e3f', yParity: 1 },
  );
}

/** intrinsic gas of a transaction's calldata: 16 per non-zero byte, 4 per zero byte. */
export function calldataGasOf(data: Hex): number {
  let gas = 0;
  for (let i = 2; i < data.length; i += 2) gas += data.charCodeAt(i) === 48 && data.charCodeAt(i + 1) === 48 ? 4 : 16;
  return gas;
}

/** Nitro reads are one eth_call each (NodeInterface is not a contract a
 *  multicall can reach) — a few at a time, and ONE PER SHAPE of transaction
 *  (same router, same calldata length), not one per leg: the L1 figure follows
 *  the compressed size, and legs of one shape differ only in a few amount
 *  bytes. Measured on Arbitrum 2026-12-04: 1,285–1,308 gas units across the 32
 *  legs of one venue, against ~130,000 for the whole swap — under 0.02%, for a
 *  third of the tick's RPC calls. The calldata's intrinsic gas stays exact per
 *  leg (it is computed here, not read). */
const L1_READS_AT_ONCE = 6;
const L1_FEES_PER_CALL = 60;

/**
 * The data cost of each simulated transaction, index-aligned with `txs`; null
 * where the chain's L1 read failed for that transaction (the caller falls back
 * to the representative figure). `client` must be pinned to the tick's block.
 * Identical transactions are read once.
 */
export async function readTxDataCosts(client: PublicClient, chain: ChainId, p: GasPricing, txs: readonly { to: Address; data: Hex }[]): Promise<(TxDataCost | null)[]> {
  const keys = txs.map((t) => `${t.to.toLowerCase()}:${t.data}`);
  const unique = [...new Map(txs.map((t, i) => [keys[i], t])).entries()];
  const byKey = new Map<string, TxDataCost | null>();
  if (NITRO.has(chain)) {
    const shapeOf = (t: { to: Address; data: Hex }): string => `${t.to.toLowerCase()}:${t.data.length}`;
    const shapes = [...new Map(unique.map(([, t]) => [shapeOf(t), t])).entries()];
    const l1ByShape = new Map<string, bigint | null>();
    for (let i = 0; i < shapes.length; i += L1_READS_AT_ONCE) {
      await Promise.all(shapes.slice(i, i + L1_READS_AT_ONCE).map(async ([shape, t]) => {
        try {
          const { result } = await client.simulateContract({ address: NODE_INTERFACE, abi: nodeInterfaceAbi, functionName: 'gasEstimateL1Component', args: [t.to, false, t.data] });
          l1ByShape.set(shape, result[0]);
        } catch { l1ByShape.set(shape, null); }
      }));
    }
    for (const [k, t] of unique) {
      const l1Gas = l1ByShape.get(shapeOf(t));
      byKey.set(k, l1Gas == null ? null : { calldataGas: calldataGasOf(t.data), l1Gas, l1FeeWei: 0n });
    }
  } else if (chain === 'base') {
    const chainId = client.chain?.id ?? 8453;
    for (let i = 0; i < unique.length; i += L1_FEES_PER_CALL) {
      const part = unique.slice(i, i + L1_FEES_PER_CALL);
      const res = await client.multicall({
        allowFailure: true,
        contracts: part.map(([, t]) => ({ address: OP_GAS_ORACLE, abi: opOracleAbi, functionName: 'getL1Fee' as const, args: [signedEnvelope(chainId, t.data, p.weiPerGas, t.to)] as const })),
      }).catch(() => null);
      part.forEach(([k, t], j) => {
        const r = res?.[j];
        byKey.set(k, r && r.status === 'success' ? { calldataGas: calldataGasOf(t.data), l1Gas: 0n, l1FeeWei: r.result as bigint } : null);
      });
    }
  } else {
    for (const [k, t] of unique) byKey.set(k, { calldataGas: calldataGasOf(t.data), l1Gas: 0n, l1FeeWei: 0n });
  }
  return keys.map((k) => byKey.get(k) ?? null);
}

/** `client` must already be pinned to the tick's block, `blockNumber`. */
export async function readGasPricing(client: PublicClient, chain: ChainId, blockNumber: bigint, baseFeePerGas: bigint | null | undefined, nativeUsd: number): Promise<GasPricing> {
  const receipts = await (client.request as (a: { method: string; params: unknown[] }) => Promise<unknown>)({ method: 'eth_getBlockReceipts', params: [`0x${blockNumber.toString(16)}`] })
    .then((r) => (Array.isArray(r) ? r as GasReceipt[] : null)).catch(() => null);
  const median = receipts ? medianEffectiveGasPrice(receipts) : null;
  let weiPerGas: bigint;
  let priceMethod: GasPricing['priceMethod'];
  if (median != null) { weiPerGas = median; priceMethod = 'block_median'; }
  else if (baseFeePerGas != null && baseFeePerGas > 0n) { weiPerGas = baseFeePerGas; priceMethod = 'base_fee'; }
  // BNB Chain reports a base fee of ZERO (its fee is all priority price), which
  // would price every swap as free — the node's gas price is the last resort.
  else { weiPerGas = await client.getGasPrice(); priceMethod = 'node_gas_price'; }
  const data = representativeSwapCalldata(chain);
  const calldataGas = calldataGasOf(data);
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
 *  transaction intrinsic + calldata + L1 data. `tx` is the swap's own
 *  transaction data cost when it was read; otherwise the chain's
 *  representative figures apply. */
export function gasUsdOf(p: GasPricing, execGas: number, tx?: TxDataCost): { gasUsed: number; gasUsd: number } {
  const d = tx ?? p;
  const gasUsed = execGas + TX_INTRINSIC_GAS + d.calldataGas + Number(d.l1Gas);
  const units = BigInt(Math.round(gasUsed));
  const operatorFee = p.opFeeConstWei + (p.opFeePerMGasWei * units) / 1_000_000n;
  const wei = units * p.weiPerGas + d.l1FeeWei + operatorFee;
  return { gasUsed, gasUsd: (Number(wei) / 1e18) * p.nativeUsd };
}
