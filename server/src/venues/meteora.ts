import type { VenueAdapter } from './adapter.js';
import { createJupiterVenueAdapter } from './jupiter.js';

/** Meteora DLMM (bin-based liquidity, dynamic fees) via the shared Jupiter
 *  quote client. Quote semantics + honesty caveat: see jupiter.ts. */

/** Jupiter's label for the DLMM (verified vs /swap/v1/program-id-to-label;
 *  plain 'Meteora'/'Meteora DAMM v2' are the vault-AMM programs, not this). */
export const METEORA_DLMM_JUP_LABEL = 'Meteora DLMM';

export function createMeteoraAdapter(): VenueAdapter {
  return createJupiterVenueAdapter({
    id: 'meteora-solana',
    name: 'Meteora DLMM',
    dexLabel: METEORA_DLMM_JUP_LABEL,
    kind: 'amm',
    color: { light: '#00695C', dark: '#4DB6AC' },
    sinceUtc: '2023-11-01',
  });
}
