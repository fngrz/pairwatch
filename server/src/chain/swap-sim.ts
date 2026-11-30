import {
  decodeAbiParameters, decodeErrorResult, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, pad, parseAbi, toHex,
  type Address, type Hex, type PublicClient,
} from 'viem';
import { MULTICALL3 } from '@shared';
import { SWAP_EXECUTOR, SWAP_EXECUTOR_CODE } from './swap-executor.js';
import { findBalanceSlotByAccessList } from '../venues/verify-evm.js';

/**
 * EVM swap simulation — execute the REAL swap behind a quote, at the tick's
 * pinned block, and read back its output and the gas it burned.
 *
 * A quoter call stops inside the pool's callback, before any token moves, so
 * its gas figure misses both transfers and it cannot notice a token that
 * taxes or blocks them. Here the swap runs to completion: SwapExecutor
 * (contracts/SwapExecutor.sol) is injected at a made-up address by state
 * override, given a faked balance of the input token, and swaps directly
 * against the pool (v3-style: pool.swap + callback payment; v4:
 * PoolManager.unlock → swap → settle → take). Each leg runs in a sub-call that
 * reverts with its result, so legs batched into one eth_call are isolated and
 * each is measured cold.
 *
 * What the gas figure is: the pool-direct swap path. A router adds its own
 * dispatch (a few thousand gas) on top; the transaction intrinsic, calldata
 * and L1 data fee are added by chain/gas.ts.
 *
 * The balance override needs the token's balance STORAGE SLOT for the executor
 * address. It is discovered, not assumed: the standard mapping layouts are
 * probed (override a candidate slot, see whether balanceOf returns the probe),
 * then the slots the node's access list says balanceOf reads, once per token. A token whose layout resists leaves its legs unsimulated —
 * reported, never faked.
 */

export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }

export type SwapLeg =
  | { kind: 'v3'; pool: Address; tokenIn: Address; tokenOut: Address; amountIn: bigint }
  /** tokenIn is the zero address for native ETH. */
  | { kind: 'v4'; manager: Address; key: PoolKey; zeroForOne: boolean; tokenIn: Address; amountIn: bigint }
  /** any other venue: the executor sends `amountIn` of tokenIn to `fund` (or
   *  approves it, when `approve`), calls `target` with `data`, and measures
   *  its own tokenOut balance change. `data` must direct the output to
   *  SWAP_EXECUTOR. */
  | { kind: 'call'; tokenIn: Address; tokenOut: Address; amountIn: bigint; fund: Address; approve: boolean; target: Address; data: Hex };

export type SwapSimResult = { out: bigint; gas: number } | { failure: string };

const ZERO = '0x0000000000000000000000000000000000000000';
/** faked input balance: 1e27 raw units — above any probed notional (a billion
 *  18-decimal tokens) yet below 2^96, because tokens pack their balance word:
 *  USDC keeps a blacklist flag in the top bit, and USDG's transfers revert when
 *  the faked value overflows its narrower balance field (2^120 did). */
const FAKE_BALANCE = 10n ** 27n;
const PROBE = 1234567890123n;
/** keccak256(abi.encode(uint256(keccak256("openzeppelin.storage.ERC20")) - 1)) & ~0xff */
const OZ5_ERC20_STORAGE = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
/** legs per eth_call — a swap is ~100–300k gas; stay well under node call caps. */
const LEGS_PER_CALL = 12;
const PROBES_PER_ROUND = 6;

const executorAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function simV3(address pool, address tokenIn, bool zeroForOne, uint256 amountIn) returns (uint256 amountOut, uint256 gasUsed)',
  'function simV4(address manager, PoolKey key, bool zeroForOne, uint256 amountIn) returns (uint256 amountOut, uint256 gasUsed)',
  'function simCall(address tokenIn, address tokenOut, uint256 amountIn, address fund, bool approve, address target, bytes data) returns (uint256 amountOut, uint256 gasUsed)',
]);
const multicallAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)']);
const errorAbi = parseAbi(['error Error(string)']);

/** Neither a balanceOf probe nor an allowFailure aggregate can legitimately
 *  revert, so ANY error from them is the endpoint's doing — and endpoints do
 *  differ here: some public RPCs refuse state-override calls outright (HTTP
 *  403), and the failover only moves off one after a few failures. Retrying
 *  rides that switch instead of reporting a layout or a swap as broken. */
async function withRetry<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) { if (i >= attempts - 1) throw e; }
  }
}

/** balance slot per `${chainId}:${token}` for the executor; null = undiscoverable. */
const slotCache = new Map<string, Hex | null>();

/** the storage slot holding balanceOf(SWAP_EXECUTOR) on `token`, or null. */
export async function findBalanceSlot(client: PublicClient, token: Address): Promise<Hex | null> {
  const chainId = client.chain?.id ?? 0;
  const key = `${chainId}:${token.toLowerCase()}`;
  const cached = slotCache.get(key);
  if (cached !== undefined) return cached;
  // mapping(address => uint) at slot i: Solidity keccak(key ‖ i), Vyper keccak(i ‖ key)
  const candidates: Hex[] = [];
  // OpenZeppelin v5 upgradeable ERC-20 keeps its mappings at an ERC-7201
  // namespaced base instead of a small slot number — tried first.
  // most-likely layouts first (OZ upgradeable = 51, v5 namespace, FiatToken = 9,
  // WETH9 = 3, …) so the common tokens resolve in the first small batch.
  const likely = [51n, OZ5_ERC20_STORAGE, 9n, 3n, 0n, 1n, 2n, 4n, 5n, 101n];
  const bases: bigint[] = [...likely, ...Array.from({ length: 256 }, (_, i) => BigInt(i)).filter((i) => !likely.includes(i))];
  for (const i of bases) {
    candidates.push(keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [SWAP_EXECUTOR, i])));
    if (i < 64n) candidates.push(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }], [i, SWAP_EXECUTOR])));
  }
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [SWAP_EXECUTOR] });
  let found: Hex | null = null;
  let answered = false;
  // a few probes at a time: public RPCs answer a large batch of state-override
  // calls with a malformed response (seen on Robinhood Chain's public endpoint).
  for (let i = 0; i < candidates.length && !found; i += PROBES_PER_ROUND) {
    const hits = await Promise.all(candidates.slice(i, i + PROBES_PER_ROUND).map(async (slot) => {
      try {
        const res = await withRetry(() => client.call({ to: token, data, stateOverride: [{ address: token, stateDiff: [{ slot, value: pad(toHex(PROBE), { size: 32 }) }] }] }));
        answered = true;
        return res.data && decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data: res.data }) === PROBE ? slot : null;
      } catch {
        return null;
      }
    }));
    found = hits.find((h): h is Hex => h !== null) ?? null;
  }
  // proxies / namespaced layouts (USDG) sit at no guessable slot: ask the node
  // which slots balanceOf actually reads, and probe those.
  if (!found) {
    try {
      found = await findBalanceSlotByAccessList(client, token, SWAP_EXECUTOR);
      answered = true;
    } catch { /* node without eth_createAccessList — stays undiscovered */ }
  }
  // only a layout that ANSWERED and matched nothing is cached as undiscoverable;
  // an RPC that failed every probe gets another try next tick.
  if (found || answered) slotCache.set(key, found);
  return found;
}

function revertText(data: Hex): string {
  if (data === '0x') return 'swap reverted without a reason';
  try {
    const e = decodeErrorResult({ abi: errorAbi, data });
    return `swap reverted: ${String(e.args?.[0] ?? e.errorName)}`;
  } catch {
    return `swap reverted (${data.slice(0, 10)})`;
  }
}

function legCalldata(l: SwapLeg): Hex {
  if (l.kind === 'v3') {
    return encodeFunctionData({ abi: executorAbi, functionName: 'simV3', args: [l.pool, l.tokenIn, l.tokenIn.toLowerCase() < l.tokenOut.toLowerCase(), l.amountIn] });
  }
  if (l.kind === 'call') {
    return encodeFunctionData({ abi: executorAbi, functionName: 'simCall', args: [l.tokenIn, l.tokenOut, l.amountIn, l.fund, l.approve, l.target, l.data] });
  }
  return encodeFunctionData({ abi: executorAbi, functionName: 'simV4', args: [l.manager, l.key, l.zeroForOne, l.amountIn] });
}

/**
 * Execute every leg. `client` must already be pinned to the tick's block.
 * Results are index-aligned with `legs`; a leg that could not be simulated
 * carries the reason.
 */
export async function simulateSwaps(client: PublicClient, legs: readonly SwapLeg[]): Promise<SwapSimResult[]> {
  const out: SwapSimResult[] = new Array(legs.length);
  // balance slots for every ERC-20 input (native ETH needs only the balance override)
  const tokens = [...new Set(legs.map((l) => l.tokenIn.toLowerCase()).filter((t) => t !== ZERO))] as Address[];
  const slots = new Map<string, Hex | null>();
  await Promise.all(tokens.map(async (t) => slots.set(t, await findBalanceSlot(client, t).catch(() => null))));

  const runnable: number[] = [];
  legs.forEach((l, i) => {
    const t = l.tokenIn.toLowerCase();
    if (t !== ZERO && !slots.get(t)) out[i] = { failure: `cannot fake a balance of ${l.tokenIn} (its storage layout resisted probing)` };
    else runnable.push(i);
  });

  const stateOverride = [
    { address: SWAP_EXECUTOR as Address, code: SWAP_EXECUTOR_CODE as Hex, balance: FAKE_BALANCE },
    ...tokens.filter((t) => slots.get(t)).map((t) => ({ address: t, stateDiff: [{ slot: slots.get(t)!, value: pad(toHex(FAKE_BALANCE), { size: 32 }) }] })),
  ];

  const chunks: number[][] = [];
  for (let i = 0; i < runnable.length; i += LEGS_PER_CALL) chunks.push(runnable.slice(i, i + LEGS_PER_CALL));
  await Promise.all(chunks.map(async (idxs) => {
    try {
      const data = encodeFunctionData({ abi: multicallAbi, functionName: 'aggregate3', args: [idxs.map((i) => ({ target: SWAP_EXECUTOR as Address, allowFailure: true, callData: legCalldata(legs[i]) }))] });
      const res = await withRetry(() => client.call({ to: MULTICALL3, data, stateOverride }));
      if (!res.data) throw new Error('empty result');
      const results = decodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', data: res.data });
      idxs.forEach((i, k) => {
        const r = results[k];
        if (!r.success) { out[i] = { failure: revertText(r.returnData) }; return; }
        const [amountOut, gasUsed] = decodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], r.returnData);
        out[i] = amountOut > 0n ? { out: amountOut, gas: Number(gasUsed) } : { failure: 'swap produced no output' };
      });
    } catch (e) {
      const msg = e instanceof Error ? (('shortMessage' in e && typeof e.shortMessage === 'string') ? e.shortMessage : e.message.split('\n')[0]) : String(e);
      for (const i of idxs) out[i] = { failure: `simulation call failed: ${msg}` };
    }
  }));
  return out;
}
