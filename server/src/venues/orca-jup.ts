import type { VenueAdapter } from './adapter.js';
import { createJupiterVenueAdapter } from './jupiter.js';

/** Orca (Whirlpool CLMM) via the shared Jupiter quote client — replaces the
 *  SDK-simulation adapter (orca.ts) so every Solana venue is measured through
 *  the same lens. Quote semantics + honesty caveat: see jupiter.ts. */

/** Jupiter's label for Orca Whirlpools (verified vs /swap/v1/program-id-to-label;
 *  'Orca V1'/'Orca V2' are the legacy constant-product pools, not this). */
export const ORCA_JUP_LABEL = 'Whirlpool';

export function createOrcaJupAdapter(): VenueAdapter {
  return createJupiterVenueAdapter({
    id: 'orca-solana',
    name: 'Orca',
    dexLabel: ORCA_JUP_LABEL,
    kind: 'amm',
    color: { light: '#B58A00', dark: '#FFD54F' },
    sinceUtc: '2022-03-15',
  });
}
