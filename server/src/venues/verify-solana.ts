import { PublicKey, VersionedTransaction, type Connection } from '@solana/web3.js';
import type { SimOutcome } from './verify.js';

/**
 * Solana leg of quote-fidelity verification: execute the actual swap
 * transaction Jupiter builds for a live quote, via `simulateTransaction`,
 * and read the REALIZED output from the simulated token transfers.
 *
 * Simulation needs a funded sender, and we hold no keys — so the pass
 * IMPERSONATES one (`sigVerify: false` skips signature checks entirely, a
 * simulation-only capability). The taker must genuinely hold the input side:
 * USDC in its canonical ATA (Jupiter spends from the ATA) for buys, native
 * SOL for sells (`wrapAndUnwrapSol` wraps it in-tx). Candidates are known
 * long-lived exchange hot wallets, VERIFIED on-chain before use (system
 * account, enough SOL, enough ATA USDC) — a drained or wrong entry is
 * skipped, never trusted. Discovery can't be done from mint data: USDC has
 * too many holders for `getTokenLargestAccounts` (RPCs error out on it).
 * `VERIFY_TAKER_SOLANA` overrides the list.
 *
 * The realized output is summed from parsed inner-instruction transfers into
 * the taker's OUTPUT-mint ATA — exact and race-free (no pre/post balance
 * reads of an account someone else may touch between calls).
 */

const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

export function ataOf(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBytes(), TOKEN_PROGRAM.toBytes(), mint.toBytes()], ATA_PROGRAM)[0];
}

/** Exchange hot wallets that reliably hold deep native SOL + ATA USDC. Order
 *  is preference; every entry is re-verified on-chain before use. */
const CANDIDATE_TAKERS = [
  '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9', // Binance
  '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', // Binance 2
  'AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2', // Bybit
];

/** taker: null = every candidate failed verification (negative-cached too). */
let takerCache: { taker: string | null; ts: number } | undefined;
const TAKER_TTL_MS = 6 * 3600_000;

/** raw u64 amount of an SPL token account (mint 32B, owner 32B, amount u64 LE). */
function tokenAmountOf(data: Uint8Array): bigint {
  if (data.length < 72) return 0n;
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(data[64 + i]);
  return v;
}

/**
 * A wallet the simulation can impersonate, or null, cached for TAKER_TTL_MS.
 * `needLamports`/`needUsdcRaw` size the largest notional being verified.
 */
export async function findSolanaTaker(conn: Connection, needLamports: bigint, needUsdcRaw: bigint): Promise<string | null> {
  if (takerCache && Date.now() - takerCache.ts < TAKER_TTL_MS) return takerCache.taker;
  const candidates = (process.env.VERIFY_TAKER_SOLANA ? [process.env.VERIFY_TAKER_SOLANA] : CANDIDATE_TAKERS)
    .map((s) => new PublicKey(s));
  try {
    const infos = await conn.getMultipleAccountsInfo([
      ...candidates,
      ...candidates.map((o) => ataOf(o, USDC_MINT)),
    ]);
    for (let i = 0; i < candidates.length; i++) {
      const owner = infos[i];
      const usdcAta = infos[candidates.length + i];
      // fee payer must be a plain system account holding the SOL the sell
      // side wraps (plus fee headroom)…
      if (!owner || owner.owner.toBase58() !== SYSTEM_PROGRAM) continue;
      if (BigInt(owner.lamports) < needLamports + 1_000_000_000n) continue;
      // …and Jupiter spends buys from the CANONICAL USDC ATA — an auxiliary
      // account's balance is invisible to the swap.
      if (!usdcAta || tokenAmountOf(usdcAta.data) < needUsdcRaw) continue;
      takerCache = { taker: candidates[i].toBase58(), ts: Date.now() };
      return takerCache.taker;
    }
  } catch {
    // fall through to the negative cache
  }
  takerCache = { taker: null, ts: Date.now() };
  return null;
}

/**
 * Simulate a Jupiter-built swap transaction and sum the parsed transfers into
 * the taker's output-mint ATA. A revert is reported verbatim — a quote whose
 * transaction fails IS the finding, not an error to swallow.
 */
export async function simulateSolanaSwap(
  conn: Connection, swapTxBase64: string, taker: string, outputMint: string,
): Promise<SimOutcome> {
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(swapTxBase64, 'base64'));
  } catch (e) {
    return { failure: `swap transaction undecodable: ${(e as Error).message}` };
  }
  let sim: Awaited<ReturnType<Connection['simulateTransaction']>>;
  try {
    sim = await conn.simulateTransaction(tx, {
      sigVerify: false, replaceRecentBlockhash: true, innerInstructions: true, commitment: 'confirmed',
    });
  } catch (e) {
    return { failure: `simulateTransaction failed: ${(e as Error).message}`, infra: true };
  }
  if (sim.value.err) {
    const lastLog = (sim.value.logs ?? []).filter((l) => l.includes('Error') || l.includes('failed')).at(-1);
    return { failure: `${JSON.stringify(sim.value.err)}${lastLog ? ` (${lastLog})` : ''}` };
  }
  const dest = ataOf(new PublicKey(taker), new PublicKey(outputMint)).toBase58();
  const out = sumTransfersTo(dest, sim.value.innerInstructions ?? []);
  if (out <= 0n) return { failure: 'simulation succeeded but no transfer reached the output ATA (parse drift?)' };
  return { out };
}

/** minimal shape of a parsed inner-instruction group — `instructions` stays
 *  `object[]` (web3.js mixes parsed and partially-decoded entries, and the
 *  latter share no fields with the parsed shape) so the pure parse is
 *  unit-testable without web3.js fixtures. */
export interface ParsedInnerIx { instructions: readonly object[] }

interface ParsedTransfer {
  type?: string;
  info?: { destination?: string; amount?: string; tokenAmount?: { amount?: string } };
}

/** total raw amount transferred INTO `dest` across every inner instruction. */
export function sumTransfersTo(dest: string, groups: readonly ParsedInnerIx[]): bigint {
  let total = 0n;
  for (const g of groups) {
    for (const ix of g.instructions) {
      const p = (ix as { parsed?: ParsedTransfer }).parsed;
      if (!p || (p.type !== 'transfer' && p.type !== 'transferChecked')) continue;
      if (p.info?.destination !== dest) continue;
      const amt = p.type === 'transfer' ? p.info?.amount : p.info?.tokenAmount?.amount;
      if (typeof amt === 'string' && /^\d+$/.test(amt)) total += BigInt(amt);
    }
  }
  return total;
}
