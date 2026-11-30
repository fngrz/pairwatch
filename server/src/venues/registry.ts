import type { VenueMeta } from '@shared';
import type { VenueAdapter, ReferenceRegistry } from './adapter.js';
import { createUniswapV3Adapter } from './uniswap-v3.js';
import { createUniswapV4Adapter } from './uniswap-v4.js';
import { createAerodromeAdapter } from './aerodrome.js';
import { createPancakeV3Adapter } from './pancake-v3.js';
import { createWooFiAdapter } from './woofi.js';
// import { createElfomoFiAdapter } from './elfomofi.js';
import { createMetricAdapter } from './metric.js';
// import { createTesseraEvmAdapter } from './tessera-evm.js';
// import { createKipseliAdapter } from './kipseli.js';
import { createRialtoAdapter } from './rialto.js';
// disabled (kept for re-enablement): Solana venues quoted through Jupiter ONE
// exchange at a time — replaced by the unrestricted Jupiter / DFlow routes
// import { createOrcaJupAdapter } from './orca-jup.js';
// import { createRaydiumJupAdapter } from './raydium-jup.js';
// import { createMeteoraAdapter } from './meteora.js';
// import { createHumidiFiAdapter } from './humidifi.js';
// import { createSolFiAdapter } from './solfi.js';
// import { createBisonFiAdapter } from './bisonfi.js';
// import { createTesseraAdapter } from './tessera.js';
// disabled (kept for re-enablement): direct-SDK Solana adapters + Phoenix
// import { createOrcaAdapter } from './orca.js';
// import { createRaydiumAdapter } from './raydium.js';
// import { createPhoenixAdapter } from './phoenix.js';
import { createReferenceRegistry } from './reference.js';
import { createAggregatorAdapter } from './aggregator/engine.js';
import { kyberswap } from './aggregator/kyberswap.js';
import { zeroex } from './aggregator/zeroex.js';
import { jupiter } from './aggregator/jupiter.js';
import { dflow } from './aggregator/dflow.js';

/**
 * The venue registry — the ONE place venues are wired in.
 *
 * To plug in a protocol: drop an adapter file next to uniswap-v3.ts, then add
 * one line to ALL_ADAPTERS below. Nothing else in the core changes — the
 * poller, API and frontend are all venue-agnostic and read everything (name,
 * color, chain, output) from the adapter. See docs/adapters.md.
 *
 * Solana is quoted as aggregator routes (venues/aggregator/) — the old direct-SDK
 * Orca/Raydium adapters and Phoenix stay on disk, commented out here.
 */
const ALL_ADAPTERS: VenueAdapter[] = [
  // Arbitrum One
  createUniswapV3Adapter('arbitrum'),
  createUniswapV4Adapter('arbitrum'),
  // Base
  createUniswapV3Adapter('base'),
  createAerodromeAdapter(),
  // Robinhood Chain
  createUniswapV3Adapter('robinhood'),
  createUniswapV4Adapter('robinhood'),
  createRialtoAdapter(),
  // PropAMMs quoted directly on-chain at the pinned block (see woofi.ts for
  // what a direct quote does and does not say about a propAMM). Only venues
  // whose real swap is SIMULATED at the block are registered (WOOFi, Metric).
  createWooFiAdapter('arbitrum'),
  createWooFiAdapter('robinhood'),
  createWooFiAdapter('bsc'),
  createMetricAdapter('arbitrum'),
  createMetricAdapter('base'),
  createMetricAdapter('robinhood'),
  createMetricAdapter('bsc'),
  // Built but NOT registered (user decision 2026-11-30): a venue that can only
  // be QUOTED stays out until its swap can be simulated.
  //  - ElfomoFi (elfomofi.ts): priced from its helper's depth levels.
  //  - Tessera (tessera-evm.ts): quote view only; dormant since 2026-11-07.
  //  - Kipseli (kipseli.ts): its swap needs data signed by Kipseli's API for a
  //    whitelisted address.
  // createElfomoFiAdapter('base'), createElfomoFiAdapter('robinhood'), createElfomoFiAdapter('bsc'),
  // createTesseraEvmAdapter('base'), createTesseraEvmAdapter('robinhood'), createTesseraEvmAdapter('bsc'),
  // createKipseliAdapter('base'), createKipseliAdapter('robinhood'), createKipseliAdapter('bsc'),
  // Aggregators — what a trader gets by sending the size to a router. One
  // venue per source per chain (venues/aggregator/).
  createAggregatorAdapter(kyberswap, 'arbitrum'),
  createAggregatorAdapter(kyberswap, 'base'),
  createAggregatorAdapter(kyberswap, 'robinhood'),
  createAggregatorAdapter(kyberswap, 'bsc'),
  createAggregatorAdapter(zeroex, 'arbitrum'),
  createAggregatorAdapter(zeroex, 'base'),
  createAggregatorAdapter(zeroex, 'bsc'),
  // Solana — measured as its aggregators' routes (user decision 2026-11-30:
  // traders reach Solana's pools and propAMMs through a router, not one
  // exchange at a time). The route's composition says which venues fill it.
  createAggregatorAdapter(jupiter, 'solana'),
  createAggregatorAdapter(dflow, 'solana'),
  // the single-exchange Solana venues, each Jupiter restricted to one DEX:
  // createOrcaJupAdapter(), createRaydiumJupAdapter(), createMeteoraAdapter(),
  // createHumidiFiAdapter(), createSolFiAdapter(), createBisonFiAdapter(), createTesseraAdapter(),
  // BNB Chain — quoted in USDT (its USDC pools are thin: hundreds of bps at
  // $1k on 2026-11-25; the chain's depth is in USDT pairs).
  createPancakeV3Adapter('bsc'),
  // Uniswap v3 on BNB Chain is out (user decision 2026-11-27): its pools are
  // too thin to be a real venue there — hundreds of bps from $5k up, and its
  // ETH pool cannot price $25k+ at all — so it only dragged the charts' scale.
  // The adapter still supports the chain; re-enable with this line.
  // createUniswapV3Adapter('bsc'),
  // Solana direct-SDK adapters — replaced by the Jupiter-quoted ones above
  // createOrcaAdapter(),
  // createRaydiumAdapter(),
  // createPhoenixAdapter(),
];

/** VENUES=id[,id] runs a SUBSET of the registry — the adapter-development loop:
 *  exercise just your venue against the chain without paying for everyone
 *  else's polling. References stay on regardless. An unknown id fails loud. */
function filterAdapters(all: VenueAdapter[]): VenueAdapter[] {
  const want = (process.env.VENUES ?? '').trim();
  if (!want) return all;
  const ids = new Set(want.split(',').map((s) => s.trim()).filter(Boolean));
  const known = new Set(all.flatMap((a) => a.venues().map((v) => v.id)));
  for (const id of ids) if (!known.has(id)) throw new Error(`VENUES: unknown venue id '${id}' (known: ${[...known].join(', ')})`);
  return all.filter((a) => a.venues().some((v) => ids.has(v.id)));
}

export const ADAPTERS: VenueAdapter[] = filterAdapters(ALL_ADAPTERS);

/** The CEX reference registry — the Execution benchmark (Binance). */
export const REFERENCES: ReferenceRegistry = createReferenceRegistry();

/** Every venue's metadata (all adapters' venues + every CEX reference) — served
 *  to the frontend so it renders venues purely from this. */
export function venueMeta(): VenueMeta[] {
  return [...ADAPTERS.flatMap((a) => a.venues()), ...REFERENCES.metas()];
}

/** The set of ACTIVE venue ids (VENUES-filtered adapters + references). */
export function venueIds(): Set<string> {
  return new Set(venueMeta().map((v) => v.id));
}

/**
 * Fail loud on a misconfigured registry — a plugin whose id collides with
 * another's would silently MERGE two venues' data. Call once at startup.
 */
export function validateRegistry(): void {
  const metas = venueMeta();
  const adapterRefs = ADAPTERS.flatMap((a) => a.venues()).filter((v) => v.role === 'reference');
  if (adapterRefs.length) {
    throw new Error(`venue registry: adapter venue '${adapterRefs[0].id}' has role 'reference' — CEX benchmarks belong in the reference registry`);
  }
  for (const a of ADAPTERS) {
    for (const v of a.venues()) {
      if (v.role !== 'reference' && v.chain !== a.chain) {
        throw new Error(`venue registry: venue '${v.id}' declares chain '${v.chain}' but its adapter reads '${a.chain}'`);
      }
    }
  }
  const seen = new Set<string>();
  for (const v of metas) {
    if (!v.id || !/^[a-z0-9][a-z0-9-]*$/.test(v.id)) {
      throw new Error(`venue registry: invalid id ${JSON.stringify(v.id)} for "${v.name}" — use lowercase kebab-case`);
    }
    if (seen.has(v.id)) throw new Error(`venue registry: duplicate venue id '${v.id}' — ids must be unique across every adapter + reference`);
    seen.add(v.id);
  }
  const refs = metas.filter((v) => v.role === 'reference');
  if (refs.length < 1) throw new Error('venue registry: expected at least one reference (CEX) venue, found 0');
}
