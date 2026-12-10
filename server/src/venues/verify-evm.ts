import { encodeFunctionData, decodeFunctionResult, pad, toHex, type Address, type Hex, type PublicClient } from 'viem';
import type { SimOutcome } from './verify.js';

/**
 * EVM leg of quote-fidelity verification: execute the actual settlement
 * transaction a router API returns, via `eth_call` with STATE OVERRIDES, and
 * read the realized output.
 *
 * The synthetic taker holds nothing, so the call fakes exactly what execution
 * needs: the sell token's balance and its allowance to the router (allowance
 * settlement — no Permit2 signature to satisfy). The storage slots to
 * override are DISCOVERED, not assumed: `eth_createAccessList` on the
 * balanceOf/allowance view says which slots the token actually reads (proxies
 * and namespaced layouts included — USDG keeps its balances nowhere near slot
 * 0..n), and a probe override confirms which of them is the value. A token
 * whose views this can't crack (packed fields, shares math) reports null and
 * the venue says fidelity is unverifiable rather than faking it.
 */

const erc20 = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'allowance', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const;

/** improbable-but-small value: fits any sane balance packing, unmistakable. */
const PROBE = 1234567890123n;

/** slots of `token` read by a call — fee fields set so a zero-balance sender
 *  passes the node's upfront checks. */
async function slotsRead(client: PublicClient, from: Address, token: Address, data: Hex): Promise<Hex[]> {
  const res = (await client.request({
    method: 'eth_createAccessList',
    params: [
      { from, to: token, data, gas: '0x1e8480', maxFeePerGas: '0x3b9aca00', maxPriorityFeePerGas: '0x0' },
      'latest',
    ],
  } as never)) as { accessList?: { address: Address; storageKeys?: Hex[] }[] };
  return (res.accessList ?? [])
    .filter((e) => e.address.toLowerCase() === token.toLowerCase())
    .flatMap((e) => e.storageKeys ?? []);
}

async function readsProbe(
  client: PublicClient, token: Address, fn: 'balanceOf' | 'allowance', args: readonly Address[], slot: Hex,
): Promise<boolean> {
  try {
    const { data } = await client.call({
      to: token,
      data: encodeFunctionData({ abi: erc20, functionName: fn, args: args as [Address] & [Address, Address] }),
      stateOverride: [{ address: token, stateDiff: [{ slot, value: pad(toHex(PROBE), { size: 32 }) }] }],
    });
    if (!data) return false;
    return decodeFunctionResult({ abi: erc20, functionName: fn, data }) === PROBE;
  } catch {
    return false;
  }
}

/** the storage slot backing fn(args): an accessed slot which, overridden with
 *  the probe, makes the view return the probe. */
async function findSlot(
  client: PublicClient, token: Address, fn: 'balanceOf' | 'allowance', args: readonly Address[],
): Promise<Hex | null> {
  const calldata = encodeFunctionData({ abi: erc20, functionName: fn, args: args as [Address] & [Address, Address] });
  for (const slot of await slotsRead(client, args[0], token, calldata)) {
    if (await readsProbe(client, token, fn, args, slot)) return slot;
  }
  return null;
}

/** the balance slot of `owner` on `token` via the access list — the route for
 *  proxies and namespaced layouts that no standard-mapping guess reaches. */
export function findBalanceSlotByAccessList(client: PublicClient, token: Address, owner: Address): Promise<Hex | null> {
  return findSlot(client, token, 'balanceOf', [owner]);
}

/** the allowance slot of (owner → spender) on `token`, the same way. */
export function findAllowanceSlotByAccessList(client: PublicClient, token: Address, owner: Address, spender: Address): Promise<Hex | null> {
  return findSlot(client, token, 'allowance', [owner, spender]);
}

export interface Erc20Slots { balance: Hex; allowance: Hex }

/** balance + allowance slots for (owner → spender) on `token`, or null when
 *  the layout resists overriding. Cache per (token, spender) — slots hash the
 *  keys, so they hold as long as owner/spender don't change. */
export async function findErc20Slots(
  client: PublicClient, token: Address, owner: Address, spender: Address,
): Promise<Erc20Slots | null> {
  const balance = await findSlot(client, token, 'balanceOf', [owner]);
  if (!balance) return null;
  const allowance = await findSlot(client, token, 'allowance', [owner, spender]);
  if (!allowance) return null;
  return { balance, allowance };
}

export interface RouterSimParams {
  taker: Address;
  sellToken: Address;
  slots: Erc20Slots;
  /** raw sell amount — the faked balance/allowance are set to 2× this. */
  sellAmountRaw: bigint;
  to: Address;
  data: Hex;
  value: bigint;
  /** the API's promised buy amount — used only to sanity-check that the return
   *  data IS a buy amount (an unknown route shape must not decode as one). */
  quotedBuy: bigint;
}

/** Execute the router transaction under overrides and decode the realized buy
 *  amount from its return data (Rialto's router returns it as one uint256). */
export async function simulateRouterSwap(client: PublicClient, p: RouterSimParams): Promise<SimOutcome> {
  let data: Hex | undefined;
  try {
    const res = await client.call({
      account: p.taker,
      to: p.to,
      data: p.data,
      value: p.value,
      stateOverride: [
        { address: p.taker, balance: 10n ** 18n }, // gas headroom
        {
          address: p.sellToken,
          stateDiff: [
            { slot: p.slots.balance, value: pad(toHex(p.sellAmountRaw * 2n), { size: 32 }) },
            { slot: p.slots.allowance, value: pad(toHex(p.sellAmountRaw * 2n), { size: 32 }) },
          ],
        },
      ],
    });
    data = res.data;
  } catch (e) {
    const msg = e instanceof Error ? (('shortMessage' in e && typeof e.shortMessage === 'string') ? e.shortMessage : e.message) : String(e);
    return { failure: `settlement call reverted: ${msg}` };
  }
  if (!data || data.length < 66) return { failure: 'settlement call returned no buy amount' };
  const out = BigInt(`0x${data.slice(2, 66)}`);
  // a return word wildly off the promise is a different ABI, not a fill
  if (p.quotedBuy > 0n && (out < p.quotedBuy / 2n || out > p.quotedBuy * 2n)) {
    return { failure: `settlement return data doesn't look like a buy amount (${out} vs quoted ${p.quotedBuy})` };
  }
  return { out };
}
