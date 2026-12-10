import {
  decodeAbiParameters, decodeErrorResult, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, pad, parseAbi, toHex,
  type Address, type Hex, type PublicClient,
} from 'viem';
import { MULTICALL3 } from '@shared';
import { SWAP_EXECUTOR, SWAP_EXECUTOR_CODE } from './swap-executor.js';
import { findAllowanceSlotByAccessList, findBalanceSlotByAccessList } from '../venues/verify-evm.js';
import type { TxDataCost } from './gas.js';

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
 * What the gas figure is: wherever an adapter can describe it, THE TRANSACTION
 * A USER WOULD SEND — the venue's own router called with the swap's calldata
 * (a `tx` leg), so the router's dispatch, its transferFrom and its checks are
 * in the figure. The executor stands in for the user's wallet: its input
 * balance and its allowance to the router are both state overrides, so
 * nothing is warmed up before the measured call, and the one thing a real
 * transaction gets cheaper — its `to` address is warm from the start — is
 * taken off (COLD_TO_SURCHARGE). The pool-direct legs (`v3`, `v4`, `call`)
 * remain as the fallback when a router leg cannot run, and for venues with no
 * router described. The transaction intrinsic, calldata and L1 data fee are
 * added by chain/gas.ts.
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
  | { kind: 'call'; tokenIn: Address; tokenOut: Address; amountIn: bigint; fund: Address; approve: boolean; target: Address; data: Hex }
  /** the transaction a user would send: `to` (the venue's router) called with
   *  `data`, which must direct the output to SWAP_EXECUTOR. The router pulls
   *  tokenIn through an allowance — given straight to `to`, or, with
   *  `pull: 'permit2'`, to Permit2 and from there to `to` (Uniswap's Universal
   *  Router). The zero address is native ETH on either side (sent as value). */
  | { kind: 'tx'; tokenIn: Address; tokenOut: Address; amountIn: bigint; to: Address; data: Hex; pull?: 'permit2';
      /** who pulls tokenIn when it is neither `to` nor Permit2 (an aggregator's allowance contract). */
      spender?: Address; value?: bigint };

export type SwapSimResult =
  | { out: bigint; gas: number;
      /** the transaction that was simulated, when the leg was one (a `tx` leg)
       *  — what the swap's calldata and L1 data cost are read from. */
      tx?: { to: Address; data: Hex };
      /** that transaction's own data cost, once read (chain/gas.ts). */
      txCost?: TxDataCost }
  /** `infra` = the simulation itself could not run (the node refused the call,
   *  a balance or allowance could not be faked) — nothing was learned about
   *  the swap, so it must never be read as the swap reverting. */
  | { failure: string; infra?: boolean };

const ZERO = '0x0000000000000000000000000000000000000000';
/** Uniswap's Permit2 — one address on every chain. */
const PERMIT2: Address = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const MAX_UINT = 2n ** 256n - 1n;
/** an account's first touch costs 2,600 gas and later ones 100 (EIP-2929). A
 *  transaction's own `to` starts warm; the executor's call to it does not. */
const COLD_TO_SURCHARGE = 2_500;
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
  'function simTx(address tokenOut, address target, uint256 value, bytes data) returns (uint256 amountOut, uint256 gasUsed)',
]);
const permit2Abi = parseAbi(['function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)']);
const multicallAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)']);
const erc20AllowanceAbi = parseAbi(['function allowance(address, address) view returns (uint256)']);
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

/** a slot that was not found is looked for again after this long: under a
 *  rate-limited node every probe fails, and that must not stick. */
const NOT_FOUND_RETRY_MS = 10 * 60_000;
/** balance slot per `${chainId}:${token}` for the executor; null = undiscoverable. */
const slotCache = new Map<string, Hex | null>();
const balanceMissAt = new Map<string, number>();

/** the storage slot holding balanceOf(SWAP_EXECUTOR) on `token`, or null. */
export async function findBalanceSlot(client: PublicClient, token: Address): Promise<Hex | null> {
  const chainId = client.chain?.id ?? 0;
  const key = `${chainId}:${token.toLowerCase()}`;
  const cached = slotCache.get(key);
  // a slot not found is looked for again later (see NOT_FOUND_RETRY_MS)
  if (cached || (cached === null && Date.now() - (balanceMissAt.get(key) ?? 0) < NOT_FOUND_RETRY_MS)) return cached;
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
  if (found || answered) { slotCache.set(key, found); if (!found) balanceMissAt.set(key, Date.now()); }
  return found;
}

/** a token that already grants the spender an allowance from everyone (some
 *  hardcode Permit2 that way) has no slot to fake, and needs none. */
const PRESET = 'preset' as const;
/** allowance slot per `${chainId}:${token}:${spender}` for the executor. */
const allowanceCache = new Map<string, Hex | typeof PRESET | null>();

/** the storage slot holding allowance(SWAP_EXECUTOR, spender) on `token`, or
 *  null. The node's access list names the slots the view reads; when it will
 *  not serve one, the standard nested-mapping layouts are probed. */
/** discoveries in flight, so concurrent legs of one token share one. */
const allowanceInflight = new Map<string, Promise<Hex | typeof PRESET | null>>();
const allowanceMissAt = new Map<string, number>();

function findAllowanceSlot(client: PublicClient, token: Address, spender: Address): Promise<Hex | typeof PRESET | null> {
  const key = `${client.chain?.id ?? 0}:${token.toLowerCase()}:${spender.toLowerCase()}`;
  const cached = allowanceCache.get(key);
  if (cached) return Promise.resolve(cached);
  if (cached === null && Date.now() - (allowanceMissAt.get(key) ?? 0) < NOT_FOUND_RETRY_MS) return Promise.resolve(null);
  let run = allowanceInflight.get(key);
  if (!run) {
    run = discoverAllowanceSlot(client, token, spender, key).finally(() => allowanceInflight.delete(key));
    allowanceInflight.set(key, run);
  }
  return run;
}

async function discoverAllowanceSlot(client: PublicClient, token: Address, spender: Address, key: string): Promise<Hex | typeof PRESET | null> {
  let found: Hex | typeof PRESET | null = null;
  let answered = false;
  try {
    const res = await withRetry(() => client.call({ to: token, data: encodeFunctionData({ abi: erc20AllowanceAbi, functionName: 'allowance', args: [SWAP_EXECUTOR, spender] }) }));
    if (res.data && BigInt(res.data) >= FAKE_BALANCE) found = PRESET;
  } catch { /* a token whose allowance view fails is found out below */ }
  if (!found) {
    try {
      found = await findAllowanceSlotByAccessList(client, token, SWAP_EXECUTOR, spender);
      answered = true;
    } catch { /* node without eth_createAccessList — guess below */ }
  }
  if (!found) {
    const data = encodeFunctionData({ abi: erc20AllowanceAbi, functionName: 'allowance', args: [SWAP_EXECUTOR, spender] });
    // mapping(owner => mapping(spender => uint)) at base i: keccak(spender ‖ keccak(owner ‖ i))
    const bases = [OZ5_ERC20_STORAGE + 1n, 10n, 4n, 52n, 1n, 2n, 3n, 5n, 6n, 7n, 8n, 9n, 11n, 102n];
    for (let i = 0; i < bases.length && !found; i += PROBES_PER_ROUND) {
      const hits = await Promise.all(bases.slice(i, i + PROBES_PER_ROUND).map(async (b) => {
        const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [spender, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [SWAP_EXECUTOR, b]))]));
        try {
          const res = await withRetry(() => client.call({ to: token, data, stateOverride: [{ address: token, stateDiff: [{ slot, value: pad(toHex(PROBE), { size: 32 }) }] }] }));
          answered = true;
          return res.data && BigInt(res.data) === PROBE ? slot : null;
        } catch { return null; }
      }));
      found = hits.find((h): h is Hex => h !== null) ?? null;
    }
  }
  if (found || answered) { allowanceCache.set(key, found); if (!found) allowanceMissAt.set(key, Date.now()); }
  return found;
}

/** base slot of Permit2's allowance mapping, per chain id (it is one bytecode
 *  everywhere, but it is confirmed by a probe rather than assumed). */
const permit2Base = new Map<number, bigint | null>();

/** Permit2's slot for allowance[SWAP_EXECUTOR][token][spender], or null. */
async function permit2Slot(client: PublicClient, token: Address, spender: Address): Promise<Hex | null> {
  const chainId = client.chain?.id ?? 0;
  const slotAt = (base: bigint): Hex => {
    const a = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [SWAP_EXECUTOR, base]));
    const b = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [token, a]));
    return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [spender, b]));
  };
  let base = permit2Base.get(chainId);
  if (base === undefined) {
    base = null;
    let answered = false;
    for (const b of [1n, 0n, 2n, 3n]) {
      try {
        const res = await withRetry(() => client.call({
          to: PERMIT2, data: encodeFunctionData({ abi: permit2Abi, functionName: 'allowance', args: [SWAP_EXECUTOR, token, spender] }),
          stateOverride: [{ address: PERMIT2, stateDiff: [{ slot: slotAt(b), value: pad(toHex(PROBE), { size: 32 }) }] }],
        }));
        answered = true;
        if (res.data && decodeFunctionResult({ abi: permit2Abi, functionName: 'allowance', data: res.data })[0] === PROBE) { base = b; break; }
      } catch { /* next base */ }
    }
    if (base !== null || answered) permit2Base.set(chainId, base);
  }
  return base === null ? null : slotAt(base);
}
/** Permit2's packed allowance word: every amount, never expiring, nonce 0. */
const PERMIT2_UNLIMITED = pad(toHex((2n ** 48n - 1n) << 160n | (2n ** 160n - 1n)), { size: 32 });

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
  if (l.kind === 'tx') {
    return encodeFunctionData({ abi: executorAbi, functionName: 'simTx', args: [l.tokenOut, l.to, l.value ?? (l.tokenIn.toLowerCase() === ZERO ? l.amountIn : 0n), l.data] });
  }
  return encodeFunctionData({ abi: executorAbi, functionName: 'simV4', args: [l.manager, l.key, l.zeroForOne, l.amountIn] });
}

/**
 * Execute every leg. `client` must already be pinned to the tick's block.
 * Results are index-aligned with `legs`; a leg that could not be simulated
 * carries the reason.
 */
export interface SimOptions {
  /** execute at the chain's head instead of the client's pinned block — for a
   *  transaction built from an API quote, which was priced on the head. */
  latest?: boolean;
}

export async function simulateSwaps(client: PublicClient, legs: readonly SwapLeg[], opts: SimOptions = {}): Promise<SwapSimResult[]> {
  const out: SwapSimResult[] = new Array(legs.length);
  // balance slots for every ERC-20 input (native ETH needs only the balance override)
  const tokens = [...new Set(legs.map((l) => l.tokenIn.toLowerCase()).filter((t) => t !== ZERO))] as Address[];
  const slots = new Map<string, Hex | null>();
  await Promise.all(tokens.map(async (t) => slots.set(t, await findBalanceSlot(client, t).catch(() => null))));

  // a router leg also needs the executor's allowance to whoever pulls the
  // input: the router itself, or Permit2 and, inside Permit2, the router
  const pulls = new Map<string, { token: Address; spender: Address; permit2For?: Address }>();
  for (const l of legs) {
    if (l.kind !== 'tx' || l.tokenIn.toLowerCase() === ZERO) continue;
    const spender = l.pull === 'permit2' ? PERMIT2 : (l.spender ?? l.to);
    pulls.set(`${l.tokenIn}:${spender}`.toLowerCase(), { token: l.tokenIn, spender });
    if (l.pull === 'permit2') pulls.set(`p2:${l.tokenIn}:${l.to}`.toLowerCase(), { token: l.tokenIn, spender: PERMIT2, permit2For: l.to });
  }
  const pullSlots = new Map<string, Hex | typeof PRESET | null>();
  await Promise.all([...pulls].map(async ([k, p]) => pullSlots.set(k, await (p.permit2For ? permit2Slot(client, p.token, p.permit2For) : findAllowanceSlot(client, p.token, p.spender)).catch(() => null))));

  const runnable: number[] = [];
  legs.forEach((l, i) => {
    const t = l.tokenIn.toLowerCase();
    if (t !== ZERO && !slots.get(t)) { out[i] = { failure: `cannot fake a balance of ${l.tokenIn} (its storage layout resisted probing)`, infra: true }; return; }
    if (l.kind === 'tx' && t !== ZERO) {
      const spender = l.pull === 'permit2' ? PERMIT2 : (l.spender ?? l.to);
      if (!pullSlots.get(`${l.tokenIn}:${spender}`.toLowerCase()) || (l.pull === 'permit2' && !pullSlots.get(`p2:${l.tokenIn}:${l.to}`.toLowerCase()))) {
        out[i] = { failure: `cannot fake an allowance of ${l.tokenIn} to the router (its storage layout resisted probing)`, infra: true };
        return;
      }
    }
    runnable.push(i);
  });

  // every faked slot, grouped by the contract that holds it
  const diffs = new Map<string, { slot: Hex; value: Hex }[]>();
  const put = (address: string, slot: Hex, value: Hex): void => { const k = address.toLowerCase(); diffs.set(k, [...(diffs.get(k) ?? []).filter((d) => d.slot !== slot), { slot, value }]); };
  for (const t of tokens) { const slot = slots.get(t); if (slot) put(t, slot, pad(toHex(FAKE_BALANCE), { size: 32 })); }
  for (const [k, p] of pulls) {
    const slot = pullSlots.get(k);
    if (!slot || slot === PRESET) continue;
    if (p.permit2For) put(PERMIT2, slot, PERMIT2_UNLIMITED);
    else put(p.token, slot, pad(toHex(MAX_UINT), { size: 32 }));
  }
  const stateOverride = [
    { address: SWAP_EXECUTOR as Address, code: SWAP_EXECUTOR_CODE as Hex, balance: FAKE_BALANCE },
    ...[...diffs].map(([address, stateDiff]) => ({ address: address as Address, stateDiff })),
  ];

  const chunks: number[][] = [];
  for (let i = 0; i < runnable.length; i += LEGS_PER_CALL) chunks.push(runnable.slice(i, i + LEGS_PER_CALL));
  await Promise.all(chunks.map(async (idxs) => {
    try {
      const data = encodeFunctionData({ abi: multicallAbi, functionName: 'aggregate3', args: [idxs.map((i) => ({ target: SWAP_EXECUTOR as Address, allowFailure: true, callData: legCalldata(legs[i]) }))] });
      // the executor is also the call's origin: routers that compare
      // msg.sender with tx.origin then see a plain wallet
      const res = await withRetry(() => client.call({ account: SWAP_EXECUTOR, to: MULTICALL3, data, stateOverride, ...(opts.latest ? { blockTag: 'latest' as const } : {}) }));
      if (!res.data) throw new Error('empty result');
      const results = decodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', data: res.data });
      idxs.forEach((i, k) => {
        const r = results[k];
        if (!r.success) { out[i] = { failure: revertText(r.returnData) }; return; }
        const [amountOut, gasUsed] = decodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], r.returnData);
        const l = legs[i];
        if (amountOut <= 0n) out[i] = { failure: 'swap produced no output' };
        else if (l.kind === 'tx') out[i] = { out: amountOut, gas: Math.max(0, Number(gasUsed) - COLD_TO_SURCHARGE), tx: { to: l.to, data: l.data } };
        else out[i] = { out: amountOut, gas: Number(gasUsed) };
      });
    } catch (e) {
      const msg = e instanceof Error ? (('shortMessage' in e && typeof e.shortMessage === 'string') ? e.shortMessage : e.message.split('\n')[0]) : String(e);
      for (const i of idxs) out[i] = { failure: `simulation call failed: ${msg}`, infra: true };
    }
  }));
  return out;
}
