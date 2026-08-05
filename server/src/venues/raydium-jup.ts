import type { VenueAdapter } from './adapter.js';
import { createJupiterVenueAdapter } from './jupiter.js';

/** Raydium CLMM via the shared Jupiter quote client — replaces the direct
 *  on-chain adapter (raydium.ts) so every Solana venue is measured through the
 *  same lens. Quote semantics + honesty caveat: see jupiter.ts. */

/** Jupiter's label for Raydium's CLMM (verified vs /swap/v1/program-id-to-label;
 *  'Raydium'/'Raydium CP' are the AMM v4 / constant-product programs). */
export const RAYDIUM_CLMM_JUP_LABEL = 'Raydium CLMM';

export function createRaydiumJupAdapter(): VenueAdapter {
  return createJupiterVenueAdapter({
    id: 'raydium-clmm-solana',
    name: 'Raydium CLMM',
    dexLabel: RAYDIUM_CLMM_JUP_LABEL,
    kind: 'amm',
    color: { light: '#4527A0', dark: '#9575CD' },
    sinceUtc: '2023-03-01',
  });
}
