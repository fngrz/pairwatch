import type { ChainId, QuoteMethod, QuoteRow, Side, SnapshotQuote, VenueMeta } from '@shared';
import type { QuoteMiss } from '../venues/adapter.js';
import { gasUsdOf, type GasPricing } from '../chain/gas.js';
import type { SwapSimResult } from '../chain/swap-sim.js';

/**
 * QuoteRow[] (an adapter's answer) → SnapshotQuote[] (what a tick stores).
 *
 * The stored grid is COMPLETE: every venue × market it is expected to quote ×
 * size × side gets a row, and a leg with no price carries the status and the
 * reason. That is what lets the dashboard leave a cell empty AND say why —
 * a missing row would be indistinguishable from a venue nobody asked.
 *
 * Pure (no clock, no I/O) so the status ladder is unit-tested.
 */

export interface VenueOutcome {
  venue: VenueMeta;
  chain: ChainId;
  method: QuoteMethod;
  /** the markets this venue is expected to quote (pairs deployed on its chain). */
  markets: readonly string[];
  sizes: readonly number[];
  /** the adapter's rows for THIS venue. */
  rows: readonly QuoteRow[];
  /** legs the adapter reported as failed. */
  misses: readonly QuoteMiss[];
  /** set when nothing could be asked or the adapter threw / timed out. */
  error?: string;
  /** why the venue is dark, when it has said so (its standing
   *  venue.quote.unavailable note). */
  darkReason?: string;
  /** frozen pair-terms reference mid per market (≤0 / absent = unavailable). */
  mids: ReadonlyMap<string, number>;
  /** API-quoted venues only: the reference at a quote's OWN timestamp (it has
   *  no block to share one with). ≤0 = not on record, keep the chain's mid. */
  midAt?: (market: string, ts: number) => number;
  /** the pinned block; null for API-quoted venues and Solana. */
  blockNumber: number | null;
  /** the chain's gas price at the tick — turns a quoter gas estimate into USD. */
  gas?: GasPricing;
  /** the tick's swap simulations for this venue, keyed `${market}|${size}|${side}`.
   *  A simulated leg takes its gas from the simulation and is stored as
   *  method 'swap_sim'. */
  sims?: ReadonlyMap<string, SwapSimResult>;
  /** a flat per-swap network fee in USD, for venues with no gas estimate of
   *  their own on a flat-fee chain (Solana's signature fee). */
  flatGasUsd?: number;
}

const SIDES: readonly Side[] = ['buy', 'sell'];

/** cost in bps, signed so lower is better on both sides. */
export function costBps(side: Side, px: number, mid: number): number {
  return side === 'buy' ? (px / mid - 1) * 1e4 : (1 - px / mid) * 1e4;
}

/** (quoted − simulated) / quoted in bps: positive = the executed swap returned
 *  LESS than the quoter said. */
export function simDivergenceBps(quotedOut: bigint, simOut: bigint): number {
  if (quotedOut <= 0n) return 0;
  return Number(((quotedOut - simOut) * 100_000_000n) / quotedOut) / 10_000;
}

/**
 * A quote-vs-simulation gap with the market's own movement taken out. Between
 * the quote and the simulation the pair's reference moved from `midAtQuote`
 * to `midAtSim`; a price that ROSE makes a buy return less (a gap that is not
 * the router's doing) and a sell return more, so the move is subtracted from
 * a buy's gap and added to a sell's. null when either reference is missing.
 */
export function netOfReference(side: Side, gapBps: number, midAtQuote: number, midAtSim: number): number | null {
  if (!(midAtQuote > 0) || !(midAtSim > 0)) return null;
  const moveBps = (midAtSim / midAtQuote - 1) * 1e4;
  return side === 'buy' ? gapBps - moveBps : gapBps + moveBps;
}

export function toSnapshotRows(o: VenueOutcome): SnapshotQuote[] {
  const rowBy = new Map<string, QuoteRow>();
  for (const r of o.rows) rowBy.set(`${r.market}|${r.sizeUsd}`, r);
  const missBy = new Map<string, QuoteMiss>();
  for (const m of o.misses) missBy.set(`${m.market}|${m.sizeUsd}|${m.side}`, m);
  const quotedMarkets = new Set(o.rows.map((r) => r.market));
  for (const m of o.misses) quotedMarkets.add(m.market);

  const out: SnapshotQuote[] = [];
  for (const market of o.markets) {
    const chainMid = o.mids.get(market) ?? 0;
    for (const sizeUsd of o.sizes) {
      const row = rowBy.get(`${market}|${sizeUsd}`);
      const own = row && o.midAt ? o.midAt(market, row.ts) : 0;
      const mid = own > 0 ? own : chainMid;
      for (const side of SIDES) {
        const base: SnapshotQuote = {
          chain: o.chain, venueId: o.venue.id, venueKind: o.venue.kind, market, sizeUsd, side,
          px: null, refMid: mid > 0 ? mid : null, costBps: null, filledFull: null, feeBps: null,
          gasUsed: null, gasUsd: null, gasBps: null, blockNumber: o.blockNumber,
          method: o.method, status: 'no_quote', reason: null,
          ...(o.venue.role === 'baseline' ? { role: 'baseline' as const } : {}),
        };
        const px = row ? (side === 'buy' ? row.askPx : row.bidPx) : 0;
        const miss = missBy.get(`${market}|${sizeUsd}|${side}`);
        if (o.error) {
          base.reason = o.error;
        } else if (mid <= 0) {
          base.status = 'no_reference';
          base.reason = `no CEX reference mid for ${market} at this tick`;
        } else if (row && px > 0) {
          base.px = px;
          base.costBps = costBps(side, px, mid);
          base.filledFull = row.filledFull;
          base.feeBps = row.feeBps;
          const route = side === 'buy' ? row.routeAsk : row.routeBid;
          if (route?.length) base.route = route;
          const verify = side === 'buy' ? row.verifyAskBps : row.verifyBidBps;
          if (verify !== undefined) {
            base.verifyBps = verify;
            const quoteTs = side === 'buy' ? row.verifyAskQuoteTs : row.verifyBidQuoteTs;
            const delay = side === 'buy' ? row.verifyAskDelayMs : row.verifyBidDelayMs;
            if (quoteTs !== undefined && delay !== undefined) {
              base.verifyDelayMs = Math.round(delay);
              const net = netOfReference(side, verify, o.midAt?.(market, quoteTs) ?? 0, o.midAt?.(market, quoteTs + delay) ?? 0);
              if (net !== null) base.verifyNetBps = net;
            }
          }
          // a filled row carries a reason only for this: its transaction did not simulate
          const verifyNote = side === 'buy' ? row.verifyAskNote : row.verifyBidNote;
          if (verifyNote) base.reason = verifyNote;
          const sim = o.sims?.get(`${market}|${sizeUsd}|${side}`);
          const simGas = sim && 'gas' in sim ? sim.gas : undefined;
          if (simGas !== undefined) base.method = 'swap_sim';
          // execution gas: the simulated swap, else the quoter's own estimate
          const execGas = simGas ?? (side === 'buy' ? row.gasAsk : row.gasBid);
          if (o.gas && execGas !== undefined && o.gas.nativeUsd > 0) {
            const g = gasUsdOf(o.gas, execGas, sim && 'gas' in sim ? sim.txCost : undefined);
            base.gasUsed = g.gasUsed;
            base.gasUsd = g.gasUsd;
          } else if (o.flatGasUsd !== undefined) {
            base.gasUsd = o.flatGasUsd;
          }
          if (base.gasUsd != null) base.gasBps = (base.gasUsd / sizeUsd) * 1e4;
          if (row.filledFull) base.status = 'ok';
          else { base.status = 'partial'; base.reason = 'liquidity exhausts before the full size'; }
        } else if (miss) {
          base.status = miss.status;
          base.reason = miss.reason;
          if (miss.px !== undefined && miss.px > 0) { base.px = miss.px; base.costBps = costBps(side, miss.px, mid); }
        } else if (o.darkReason) {
          base.reason = o.darkReason;
        } else if (!quotedMarkets.has(market)) {
          base.reason = `${o.venue.name} has no pool or market for ${market}`;
        } else {
          base.reason = 'no quote at this size';
        }
        out.push(base);
      }
    }
  }
  return out;
}
