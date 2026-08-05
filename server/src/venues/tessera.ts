import type { VenueAdapter } from './adapter.js';
import { createJupiterVenueAdapter } from './jupiter.js';

/** Tessera — closed-source Solana prop-AMM. No public quoting interface
 *  exists, so Jupiter's routing view is the only window into it. Quote
 *  semantics + honesty caveat: see jupiter.ts. */

/** Jupiter's label is 'TesseraV' — one word, no space (verified vs
 *  /swap/v1/program-id-to-label; 'Tessera' and 'Tessera V' route nothing). */
export const TESSERA_JUP_LABEL = 'TesseraV';

export function createTesseraAdapter(): VenueAdapter {
  return createJupiterVenueAdapter({
    id: 'tessera-solana',
    name: 'Tessera',
    dexLabel: TESSERA_JUP_LABEL,
    kind: 'propamm',
    color: { light: '#37474F', dark: '#90A4AE' },
    sinceUtc: '2025-06-01',
  });
}
