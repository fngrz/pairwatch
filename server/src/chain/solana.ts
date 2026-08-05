import { Connection } from '@solana/web3.js';
import { CHAINS, type RpcStatus } from '@shared';
import { config } from '../config.js';

/**
 * Solana chain context — the SVM counterpart of chain/rpc.ts's per-EVM-chain
 * viem clients. One Connection per configured endpoint with a minimal
 * primary→backup failover: `conn()` serves the primary until HEALTH_FAILS
 * consecutive slot probes fail, then serves the backup and probes the primary
 * back every PROBE_MS (same philosophy as the EVM RpcBreaker, much smaller —
 * @solana/web3.js owns its own transport, so we fail over at the caller).
 */

const HEALTH_FAILS = 3;
const PROBE_MS = 60_000;

export interface SolanaContext {
  id: 'solana';
  /** the currently-serving connection (primary unless degraded). */
  conn: () => Connection;
  /** boot sanity: reachable + reports a live slot. */
  probe: () => Promise<{ ok: boolean; block: number; reason?: string }>;
  /** report a request failure/success so the failover can act. */
  reportResult: (ok: boolean) => void;
  rpcStatus: () => RpcStatus;
  /** latest slot (cached by poll loops via getSlot). */
  getSlot: () => Promise<number>;
}

export function createSolanaContext(): SolanaContext {
  const rpc = config.chainRpc('solana');
  const primary = new Connection(rpc.http, { commitment: 'confirmed' });
  const backupUrl = rpc.backups.find((u) => u !== rpc.http) ?? CHAINS.solana.backupRpc;
  const backup = new Connection(backupUrl, { commitment: 'confirmed' });

  let fails = 0;
  let degraded = false;
  let degradedSinceTs: number | undefined;
  let lastProbe = 0;

  const conn = () => (degraded ? backup : primary);

  const reportResult = (ok: boolean) => {
    if (ok) { if (!degraded) fails = 0; return; }
    if (degraded) return;
    if (++fails >= HEALTH_FAILS) { degraded = true; degradedSinceTs = Date.now(); }
  };

  const getSlot = async (): Promise<number> => {
    // while degraded, cheaply re-probe the primary on a timer and snap back.
    if (degraded && Date.now() - lastProbe > PROBE_MS) {
      lastProbe = Date.now();
      try { await primary.getSlot(); degraded = false; degradedSinceTs = undefined; fails = 0; }
      catch { /* stay on backup */ }
    }
    try {
      const s = await conn().getSlot();
      reportResult(true);
      return s;
    } catch (e) {
      reportResult(false);
      throw e;
    }
  };

  return {
    id: 'solana',
    conn,
    getSlot,
    reportResult,
    rpcStatus: () => ({ active: degraded ? 'backup-1' : 'primary', degraded, down: false, degradedSinceTs }),
    async probe() {
      try { return { ok: true, block: await primary.getSlot() }; }
      catch (e) {
        try {
          const s = await backup.getSlot();
          degraded = true; degradedSinceTs = Date.now();
          return { ok: true, block: s };
        } catch {
          return { ok: false, block: 0, reason: (e as Error).message };
        }
      }
    },
  };
}
