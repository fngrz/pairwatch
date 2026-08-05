import type { VenueAdapter } from './adapter.js';
import { createJupiterVenueAdapter } from './jupiter.js';

/** SolFi — closed-source Solana prop-AMM. No public quoting interface exists,
 *  so Jupiter's routing view is the only window into it. Quote semantics +
 *  honesty caveat: see jupiter.ts. */

/** Both SolFi generations (verified vs /swap/v1/program-id-to-label): the
 *  original 'SolFi' label routes nothing on SOL/USDC anymore — liquidity lives
 *  under 'SolFi V2' — but it stays in the filter so a V1 revival still counts
 *  as the same venue. */
export const SOLFI_JUP_LABEL = 'SolFi,SolFi V2';

export function createSolFiAdapter(): VenueAdapter {
  return createJupiterVenueAdapter({
    id: 'solfi-solana',
    name: 'SolFi',
    dexLabel: SOLFI_JUP_LABEL,
    kind: 'propamm',
    color: { light: '#6A1B9A', dark: '#BA68C8' },
    sinceUtc: '2024-10-01',
  });
}
