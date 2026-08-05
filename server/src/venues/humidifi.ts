import type { VenueAdapter } from './adapter.js';
import { createJupiterVenueAdapter } from './jupiter.js';

/** HumidiFi — closed-source Solana prop-AMM (oracle-priced, keeper-quoted).
 *  No public quoting interface exists, so Jupiter's routing view is the only
 *  window into it. Quote semantics + honesty caveat: see jupiter.ts. */

/** Jupiter's label (verified vs /swap/v1/program-id-to-label). */
export const HUMIDIFI_JUP_LABEL = 'HumidiFi';

export function createHumidiFiAdapter(): VenueAdapter {
  return createJupiterVenueAdapter({
    id: 'humidifi-solana',
    name: 'HumidiFi',
    dexLabel: HUMIDIFI_JUP_LABEL,
    kind: 'propamm',
    color: { light: '#1565C0', dark: '#64B5F6' },
    sinceUtc: '2025-06-01',
  });
}
