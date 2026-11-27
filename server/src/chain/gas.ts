import { encodeFunctionData, parseAbi, type PublicClient } from 'viem';
import { TOKENS, type ChainId } from '@shared';

/**
 * What a swap's gas costs on a chain at one block — read ONCE per tick per
 * chain and applied to every leg, so gas is priced at the same pinned block as
 * the quotes it is added to.
 *
 * gas_usd(leg) = (execGas + 21,000 + calldataGas + l1Gas) × weiPerGas × nativeUsd
 *              + l1FeeWei × nativeUsd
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
  /** L2 execution price at the pinned block (base fee), wei per gas. */
  weiPerGas: bigint;
  /** intrinsic gas of the swap transaction's calldata (16 / 4 gas per
   *  non-zero / zero byte of a representative single-hop swap). */
  calldataGas: number;
  /** L1 data cost expressed as L2 gas units (Nitro chains). */
  l1Gas: bigint;
  /** L1 data cost in wei (OP Stack chains). */
  l1FeeWei: bigint;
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
const opOracleAbi = parseAbi(['function getL1Fee(bytes data) view returns (uint256)']);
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

/** `client` must already be pinned to the tick's block. */
export async function readGasPricing(client: PublicClient, chain: ChainId, baseFeePerGas: bigint | null | undefined, nativeUsd: number): Promise<GasPricing> {
  // BNB Chain reports a base fee of ZERO (its fee is all priority price), which
  // would price every swap as free — fall back to the node's gas price there.
  const weiPerGas = baseFeePerGas != null && baseFeePerGas > 0n ? baseFeePerGas : await client.getGasPrice();
  const data = representativeSwapCalldata(chain);
  let calldataGas = 0;
  for (let i = 2; i < data.length; i += 2) calldataGas += data.slice(i, i + 2) === '00' ? 4 : 16;
  const out: GasPricing = { weiPerGas, calldataGas, l1Gas: 0n, l1FeeWei: 0n, nativeUsd };
  try {
    if (NITRO.has(chain)) {
      const { result } = await client.simulateContract({
        address: NODE_INTERFACE, abi: nodeInterfaceAbi, functionName: 'gasEstimateL1Component',
        args: ['0x1111111111111111111111111111111111111111', false, data],
      });
      out.l1Gas = result[0];
    } else if (chain === 'base') {
      out.l1FeeWei = await client.readContract({ address: OP_GAS_ORACLE, abi: opOracleAbi, functionName: 'getL1Fee', args: [data] });
    }
  } catch (e) {
    out.l1Error = e instanceof Error ? e.message.split('\n')[0] : String(e);
  }
  return out;
}

/** USD cost of one swap whose EXECUTION measured `execGas` gas units (the
 *  simulated swap, or the quoter's estimate as a fallback): execution +
 *  transaction intrinsic + calldata + L1 data. */
export function gasUsdOf(p: GasPricing, execGas: number): { gasUsed: number; gasUsd: number } {
  const gasUsed = execGas + TX_INTRINSIC_GAS + p.calldataGas + Number(p.l1Gas);
  const wei = BigInt(Math.round(gasUsed)) * p.weiPerGas + p.l1FeeWei;
  return { gasUsed, gasUsd: (Number(wei) / 1e18) * p.nativeUsd };
}
