import type { QuoteRow } from '@shared';
import type { AdapterContext } from './adapter.js';

/**
 * Quote-fidelity verification — shared bookkeeping for API-quoted venues.
 *
 * The on-chain quoter adapters ARE simulations (a QuoterV2 call executes the
 * pool's swap code), so their quotes cannot lie about current state. The
 * API-quoted venues (Jupiter-routed Solana prop-AMMs, Rialto) are promises
 * from an off-chain engine — the one class of venue whose quote can diverge
 * from what the chain would actually fill. This module holds the divergence
 * samples those adapters collect by SIMULATING the actual swap transaction
 * behind a live quote (see verify-solana.ts / rialto.ts) and turns them into
 * the two surfaces the repo already has: `verifyBps` stamped onto the venue's
 * QuoteRows, and threshold-crossing state notes.
 *
 * Divergence is signed: positive = the simulated fill delivered LESS than the
 * quote promised (the quote is optimistic — the dishonest direction). Only
 * that direction alerts; a venue filling better than quoted is not a fidelity
 * problem. A quote whose transaction REVERTS in simulation is the loudest
 * possible divergence and gets its own alert path.
 */

/** one simulated execution: the realized output, or why there wasn't one. */
/** `infra` = the simulation could not run at all (the node refused it) —
 *  nothing was learned about the swap. */
export type SimOutcome = { out: bigint } | { failure: string; infra?: boolean };

/** (quoted − simulated) / quoted in bps, to 0.01bps. Positive = shortfall. */
export function divergenceBps(quotedOut: bigint, simOut: bigint): number {
  if (quotedOut <= 0n) return 0;
  return Number(((quotedOut - simOut) * 1_000_000n) / quotedOut) / 100;
}

export interface FidelitySample {
  market: string;
  sizeUsd: number;
  /** 'buy' | 'sell' — which side's leg was simulated. */
  side: 'buy' | 'sell';
  /** signed divergence; undefined when the simulation itself failed. */
  bps?: number;
  /** why the simulation failed (revert reason / error), when it did. */
  failure?: string;
}

/**
 * Per-venue fidelity ledger. Adapters `record()` samples from their background
 * verification pass and `stamp()` rows on the way out of quote(). Notes follow
 * the announce-recovery discipline (an adapter can only append): a crossing
 * into divergence/failure warns once, and healing is announced, never silent.
 */
export function createFidelityLedger(venueName: string, warnBps: number) {
  /** last sample per market|size — the row stamp. Worst side of the sample. */
  const last = new Map<string, { bps: number; ts: number }>();
  let alerting: 'ok' | 'diverging' | 'failed' = 'ok';

  return {
    record(ctx: AdapterContext, samples: readonly FidelitySample[], now = Date.now()): void {
      if (!samples.length) return;
      const failed = samples.find((s) => s.failure !== undefined);
      const measured = samples.filter((s): s is FidelitySample & { bps: number } => s.bps !== undefined);
      // the row stamp is the WORST side of this pass per market|size
      const byKey = new Map<string, number>();
      for (const s of measured) {
        const k = `${s.market}|${s.sizeUsd}`;
        byKey.set(k, Math.max(byKey.get(k) ?? -Infinity, s.bps));
      }
      for (const [k, bps] of byKey) last.set(k, { bps, ts: now });

      if (failed) {
        if (alerting !== 'failed') {
          alerting = 'failed';
          ctx.note('venue.verify.divergence',
            `${venueName}: quoted swap FAILED in simulation (${failed.side} ${failed.market} $${failed.sizeUsd}: ${failed.failure}) — the quote may not be executable`);
        }
        return;
      }
      if (!measured.length) return;
      const worst = measured.reduce((a, b) => (b.bps > a.bps ? b : a));
      if (worst.bps >= warnBps) {
        if (alerting !== 'diverging') {
          alerting = 'diverging';
          ctx.note('venue.verify.divergence',
            `${venueName}: simulated fill is ${worst.bps.toFixed(2)}bps WORSE than its quote (${worst.side} ${worst.market} $${worst.sizeUsd}) — quotes are optimistic vs execution`);
        }
      } else if (alerting !== 'ok') {
        const was = alerting;
        alerting = 'ok';
        ctx.note('venue.verify.recovered',
          `${venueName}: quote fidelity restored (worst side now ${worst.bps.toFixed(2)}bps${was === 'failed' ? '; simulation executing again' : ''})`);
      }
    },

    /** stamp the venue's outgoing rows with the last sample for their market|size. */
    stamp(rows: QuoteRow[]): void {
      for (const r of rows) {
        const s = last.get(`${r.market}|${r.sizeUsd}`);
        if (s) { r.verifyBps = s.bps; r.verifyTs = s.ts; }
      }
    },
  };
}

export type FidelityLedger = ReturnType<typeof createFidelityLedger>;
