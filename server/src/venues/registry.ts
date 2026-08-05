import type { VenueMeta } from '@shared';
import type { VenueAdapter, ReferenceRegistry } from './adapter.js';
import { createUniswapV3Adapter } from './uniswap-v3.js';
import { createCamelotV3Adapter } from './camelot-v3.js';
import { createAerodromeAdapter } from './aerodrome.js';
import { createPancakeV3Adapter } from './pancake-v3.js';
import { createOrcaAdapter } from './orca.js';
import { createRaydiumAdapter } from './raydium.js';
import { createPhoenixAdapter } from './phoenix.js';
import { createReferenceRegistry } from './reference.js';

/**
 * The venue registry — the ONE place venues are wired in.
 *
 * To plug in a protocol: drop an adapter file next to uniswap-v3.ts, then add
 * one line to ALL_ADAPTERS below. Nothing else in the core changes — the
 * poller, API and frontend are all venue-agnostic and read everything (name,
 * color, chain, output) from the adapter. See docs/adapters.md.
 */
const ALL_ADAPTERS: VenueAdapter[] = [
  createUniswapV3Adapter('arbitrum'),
  createUniswapV3Adapter('base'),
  createUniswapV3Adapter('bsc'),
  createCamelotV3Adapter(),
  createAerodromeAdapter(),
  createPancakeV3Adapter(),
  createOrcaAdapter(),
  createRaydiumAdapter(),
  createPhoenixAdapter(),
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
