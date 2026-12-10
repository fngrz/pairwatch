import type { PublicClient } from 'viem';
import type { Connection } from '@solana/web3.js';
import type { ChainId, NoteCode, QuoteMethod, QuoteRow, Side, VenueMeta, RefDetail } from '@shared';
import type { UsdPricer } from '../pricer.js';
import type { Config } from '../config.js';
import type { SwapLeg } from '../chain/swap-sim.js';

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

/** A leg the adapter could NOT turn into a row, and why. The snapshot
 *  collector stores it (status + reason) so an empty dashboard cell can say
 *  what happened instead of showing nothing. */
export interface QuoteMiss {
  /** which of the adapter's venues missed, when it has more than one. */
  venueId?: string;
  market: string;
  sizeUsd: number;
  side: Side;
  status: 'reverted' | 'out_of_band' | 'no_quote';
  reason: string;
  /** the rejected price, when there was one (out_of_band). */
  px?: number;
}

/** How to EXECUTE the swap behind one quoted leg — the snapshot collector
 *  simulates it at the pinned block for the real gas and a cross-check of the
 *  quoter's output (chain/swap-sim.ts). */
export interface SwapIntent {
  market: string;
  sizeUsd: number;
  side: Side;
  leg: SwapLeg;
  /** tried when `leg` cannot be simulated — the pool-direct swap behind a
   *  router transaction, so a router that will not run still leaves a
   *  measured gas figure (without the router's own share). */
  fallback?: SwapLeg;
  /** what the quoter said this swap returns (raw units of the output token). */
  quotedOut: bigint;
}

/** Shared infrastructure handed to every adapter — use these instead of
 *  importing globals, so an adapter is a pure function of its context. The
 *  client is the adapter's OWN chain's client (adapters declare `chain`). */
export interface AdapterContext {
  /** viem public client for THIS adapter's chain (contract reads / multicall).
   *  Absent for non-EVM chains — Solana adapters use `solana` instead. */
  client?: PublicClient;
  /** @solana/web3.js Connection — present only for chain 'solana' adapters. */
  solana?: Connection;
  /** token→USD pricing (stables = $1, base assets off their CEX reference). */
  pricer: UsdPricer;
  config: Config;
  /** raise a developer-facing note (`state.notes` + stdout). The core stamps
   *  the timestamp and venue id, and drops repeats it already holds. */
  note: (code: NoteCode, msg: string) => void;
  /** set ONLY inside a 15-minute snapshot tick. `client` is then already
   *  pinned to `blockNumber` (every multicall/eth_call reads that one block —
   *  chain/rpc.ts: pinClient) and `pricer` is frozen at the tick's reference
   *  read, so an on-chain adapter needs no block logic of its own. An
   *  API-quoted adapter must AWAIT fresh legs when this is set: a tick calls
   *  quote() once, so there is no later poll to serve a background refresh. */
  snapshot?: { tickTs: number; blockNumber?: bigint;
    /** when the tick stops waiting (epoch ms). A venue that is still working
     *  then is recorded as a failure, so an adapter that gathers its answer
     *  piece by piece should return what it has shortly before. */
    deadlineAt?: number };
  /** report a leg that produced no row (revert, sanity band, no route). Absent
   *  outside a snapshot tick — call it as `ctx.miss?.(…)`. */
  miss?: (m: QuoteMiss) => void;
  /** describe the swap behind a quoted leg so the tick can simulate it. Absent
   *  outside a snapshot tick — call it as `ctx.swap?.(…)`. */
  swap?: (s: SwapIntent) => void;
}

/** the EVM client from a ctx, asserted — for adapters on EVM chains, where the
 *  core always routes one in (a missing client is a wiring bug, fail loud). */
export function evmClient(ctx: AdapterContext): PublicClient {
  if (!ctx.client) throw new Error('EVM adapter run without an EVM client (core wiring bug)');
  return ctx.client;
}

export interface VenueAdapter {
  /** which chain this adapter reads. The core routes the right client into ctx. */
  readonly chain: ChainId;
  /** how prices are obtained — 'quoter' (on-chain call, the default) or
   *  'api_quote' (HTTP API: cannot be pinned to a block). */
  readonly method?: Extract<QuoteMethod, 'quoter' | 'api_quote'>;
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
  /** the same anchor with its provenance (per-source mids + status), read AT
   *  `atTs` from the per-second record — a chain's block timestamp, or an API
   *  quote's own. Omit `atTs` (or ask outside the record) for the live value.
   *  null = no source has a mid. */
  refForPair(market: string, atTs?: number): RefDetail | null;
  /** `assetUsd` at a moment (same record). */
  assetUsdAt(base: string, atTs?: number): number;
  /** taker-walk benchmark rows for every tracked pair, prices converted into
   *  the pair's quote terms (wrap basis + stable cross). */
  quote(sizesUsd: readonly number[]): QuoteRow[];
}
