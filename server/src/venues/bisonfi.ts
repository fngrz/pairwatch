import type { VenueAdapter } from './adapter.js';
import { createJupiterVenueAdapter } from './jupiter.js';

/** BisonFi — closed-source Solana prop-AMM. No public quoting interface
 *  exists, so Jupiter's routing view is the only window into it. Quote
 *  semantics + honesty caveat: see jupiter.ts. */

/** Jupiter's label (verified vs /swap/v1/program-id-to-label; 'BisonFi
 *  Predict' is their separate prediction-market program, not spot). */
export const BISONFI_JUP_LABEL = 'BisonFi';

export function createBisonFiAdapter(): VenueAdapter {
  return createJupiterVenueAdapter({
    id: 'bisonfi-solana',
    name: 'BisonFi',
    dexLabel: BISONFI_JUP_LABEL,
    kind: 'propamm',
    color: { light: '#4E342E', dark: '#A1887F' },
    sinceUtc: '2025-12-01',
  });
}
