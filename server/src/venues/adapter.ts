import type { PublicClient } from 'viem';
import type { ChainId, NoteCode, QuoteRow, VenueMeta } from '@shared';
import type { UsdPricer } from '../pricer.js';
import type { Config } from '../config.js';

/**
 * Venue adapter contract — the composable unit.
 *
 * The core (poller, API, frontend) is entirely venue-agnostic: it only ever
 * sees `VenueMeta` + `QuoteRow.venueId`. A protocol is plugged in by dropping
 * ONE adapter file here and adding it to `registry.ts` — no core edits.
 *
 * Execution-only scope: adapters quote. Fill decoding (tape/volume/markouts)
 * returns in a later phase.
 */

/** Shared infrastructure handed to every adapter — use these instead of
 *  importing globals, so an adapter is a pure function of its context. The
 *  client is the adapter's OWN chain's client (adapters declare `chain`). */
export interface AdapterContext {
  /** viem public client for THIS adapter's chain (contract reads / multicall). */
  client: PublicClient;
  /** token→USD pricing (stables = $1, base assets off their CEX reference). */
  pricer: UsdPricer;
  config: Config;
  /** raise a developer-facing note (`state.notes` + stdout). The core stamps
   *  the timestamp and venue id, and drops repeats it already holds. */
  note: (code: NoteCode, msg: string) => void;
}

export interface VenueAdapter {
  /** which chain this adapter reads. The core routes the right client into ctx. */
  readonly chain: ChainId;
  /** the display venue(s) this adapter produces — usually one. Every `QuoteRow`
   *  it emits must carry a `venueId` that is one of these. */
  venues(): VenueMeta[];
  /** find the markets/pools this venue trades. The adapter holds its own state.
   *  Called at boot and periodically to refresh; must MERGE, never replace. */
  discover(ctx: AdapterContext): Promise<void>;
  /** live bid/ask per market×size for the Execution view. */
  quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]>;
}

/**
 * The CEX reference registry — the benchmark for the Execution comparison,
 * routed per base asset. Not a fill-producing venue; one registry owns every
 * CEX feed.
 */
export interface ReferenceRegistry {
  start(): Promise<void>;
  stop(): void;
  /** the CEX benchmark venue metas (role: 'reference'). */
  metas(): VenueMeta[];
  /** USD(≈USDT) price of a base asset — for notional sizing and the header,
   *  NOT for bps anchoring (that needs the pair's quote terms). */
  assetUsd(base: string): number;
  /** the CEX reference mid for a PAIR, expressed in the pair's own terms:
   *  baseUSDT mid × wrap basis ÷ the stable's USDT cross. This is the bps
   *  anchor — like-for-like with what actually trades on-chain. */
  midForPair(market: string): number;
  /** taker-walk benchmark rows for every tracked pair, prices converted into
   *  the pair's quote terms (wrap basis + stable cross). */
  quote(sizesUsd: readonly number[]): QuoteRow[];
}
