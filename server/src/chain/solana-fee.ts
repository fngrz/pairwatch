/**
 * What a swap costs to send on Solana — measured, not assumed.
 *
 * A Solana transaction pays the 5,000-lamport signature fee, a priority fee
 * (compute-unit price × compute-unit limit) and, very often, a tip to a Jito
 * block-engine account so it lands. None of that is in an aggregator's quote,
 * and none can be derived from a quote: the route's compute units are only
 * known once it runs. So the tick reads what swap users ACTUALLY PAID: the
 * median, over the successful Jupiter swaps in the most recent blocks, of
 *
 *     fee (signature + priority, the block's own `meta.fee`) + Jito tip
 *
 * the counterpart of the EVM chains' median effective gas price. It is one
 * figure per tick for every Solana row: it does not grow with the route's
 * hops, and a swap sent through a private channel that tips off-chain is not
 * seen. When no block can be read the row falls back to the bare signature
 * fee, and the tick says so.
 */

export const SIGNATURE_FEE_LAMPORTS = 5_000;
/** Jupiter's swap aggregator program (v6): a transaction that names it is a swap. */
const JUPITER_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
/** Jito's tip payment accounts: a transfer into one is the tip. */
const JITO_TIP_ACCOUNTS: ReadonlySet<string> = new Set([
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5', 'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY', 'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh', 'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL', '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
]);
/** enough swaps for a median that one bot cannot move. */
const MIN_SWAPS = 40;
const MAX_BLOCKS = 6;
const BLOCK_READ_MS = 8_000;

export interface SolanaSwapFee {
  /** lamports one swap pays to be sent. */
  lamports: number;
  /** swaps the median was taken over (0 for the fallback). */
  swaps: number;
  method: 'block_median' | 'signature_fee';
}

interface BlockTx {
  transaction?: { message?: { accountKeys?: unknown[] } };
  meta?: { err?: unknown; fee?: number; preBalances?: number[]; postBalances?: number[]; loadedAddresses?: { writable?: string[]; readonly?: string[] } } | null;
}

/** lamports (fee + Jito tip) paid by each SUCCESSFUL Jupiter swap in a block
 *  (the `getBlock` result with `encoding: 'json'`, `transactionDetails: 'full'`). */
export function swapFeesInBlock(block: unknown): number[] {
  const out: number[] = [];
  for (const t of ((block as { transactions?: BlockTx[] } | null)?.transactions ?? [])) {
    const meta = t.meta;
    if (!meta || meta.err != null || typeof meta.fee !== 'number') continue;
    // balances are indexed by: static keys, then loaded writable, then loaded readonly
    const keys = [...(t.transaction?.message?.accountKeys ?? []), ...(meta.loadedAddresses?.writable ?? []), ...(meta.loadedAddresses?.readonly ?? [])]
      .map((k) => (typeof k === 'string' ? k : String((k as { pubkey?: unknown })?.pubkey ?? '')));
    if (!keys.includes(JUPITER_PROGRAM)) continue;
    let tip = 0;
    for (let i = 0; i < keys.length; i++) {
      if (!JITO_TIP_ACCOUNTS.has(keys[i])) continue;
      const gained = (meta.postBalances?.[i] ?? 0) - (meta.preBalances?.[i] ?? 0);
      if (gained > 0) tip += gained;
    }
    out.push(meta.fee + tip);
  }
  return out;
}

export function median(xs: readonly number[]): number {
  const a = [...xs].sort((x, y) => x - y);
  return (a[(a.length - 1) >> 1] + a[a.length >> 1]) / 2;
}

async function getBlock(endpoint: string, slot: number): Promise<unknown> {
  const res = await fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(BLOCK_READ_MS),
    // raw JSON-RPC: the client library refuses blocks holding transaction
    // versions newer than it knows, and only the fee fields are read here
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBlock', params: [slot, { encoding: 'json', transactionDetails: 'full', rewards: false, maxSupportedTransactionVersion: 1, commitment: 'confirmed' }] }),
  });
  const body = await res.json() as { result?: unknown };
  return body.result ?? null; // a skipped slot has no block
}

/** the median swap fee over the blocks just below `slot`. Never throws. */
export async function readSolanaSwapFee(endpoint: string, slot: number): Promise<SolanaSwapFee> {
  const fees: number[] = [];
  let read = 0;
  // walk back from the slot: the newest may not be served yet, some are skipped
  for (let s = slot; s > slot - 12 && read < MAX_BLOCKS && fees.length < MIN_SWAPS; s--) {
    const block = await getBlock(endpoint, s).catch(() => null);
    if (!block) continue;
    read++;
    fees.push(...swapFeesInBlock(block));
  }
  if (fees.length < 5) return { lamports: SIGNATURE_FEE_LAMPORTS, swaps: 0, method: 'signature_fee' };
  return { lamports: median(fees), swaps: fees.length, method: 'block_median' };
}
