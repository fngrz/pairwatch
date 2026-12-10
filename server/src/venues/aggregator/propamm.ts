/**
 * Which of an aggregator's liquidity sources are propAMMs — pools whose price
 * is set by a market maker's own model or oracle rather than by the pool's
 * reserves. This is the ONE list the "value of propAMMs" comparison rests on:
 * every router is quoted a second time with exactly these sources excluded,
 * and the difference is what propAMMs added to that quote.
 *
 * What is NOT counted as a propAMM, on purpose: signed-quote RFQ systems
 * (0x_RFQ, Bebop, Hashflow, KyberSwap's `pmm-*` makers, JupiterRfqV2) and
 * on-chain order books (Hanji, Clober, Phoenix, OpenBook). They are private
 * or professional liquidity too, but a different mechanism, and the question
 * being asked is about propAMMs specifically.
 *
 * How the lists were made (2026-12-04):
 *  - KyberSwap tags its own propAMM integrations in the source id — `-prop`,
 *    `propamm`, `pamm` (kyberswap-dex-lib, pkg/liquidity-source). That rule is
 *    applied to whatever id a route names, plus the few it leaves untagged.
 *  - 0x names sources by brand; each name below is the 0x label of a source
 *    KyberSwap tags as a propAMM, or one this repo quotes as a propAMM.
 *  - Jupiter's labels are the Solana propAMMs known by name. A label not on
 *    the list is treated as an ordinary pool, so a new propAMM is counted as
 *    an AMM until it is added here — the comparison then UNDERSTATES propAMMs.
 */

export interface PropAmmSet {
  /** does this route label (an aggregator's own source name) name a propAMM? */
  is(label: string): boolean;
  /** the value of the aggregator's exclude parameter. */
  exclude: readonly string[];
}

const set = (exclude: readonly string[], extra?: (label: string) => boolean): PropAmmSet => {
  const names = new Set(exclude.map((x) => x.toLowerCase()));
  return { exclude, is: (label) => names.has(label.toLowerCase()) || !!extra?.(label) };
};

/** KyberSwap dex ids. A route label can be a path ('kipseli-prop → pancake-v3')
 *  or carry a maker prefix ('pmm-21/kipseli-prop'); `is` is asked per part. */
const KYBER_TAGGED = /prop|pamm/i;
export const KYBERSWAP_PROPAMMS: PropAmmSet = set([
  '1010-prop', 'biconomy-prop', 'btr-prop', 'caliberprop', 'capricorn-pamm', 'daikon-prop', 'efra-prop', 'flux-prop',
  'kaliber-prop', 'kaliber-rwa-prop', 'kipseli-prop', 'liquidfi-prop', 'metric-propamm', 'nemo-prop', 'nightly-prop',
  'parityprop', 'prism-prop', 'rhamm-prop', 'spire-prop', 'thog-prop', 'tidefi-prop', 'uscore-prop', 'wasabi-prop',
  // propAMMs KyberSwap does not tag in the id
  'lunarbase', 'elfomofi', 'tessera', 'woofi-v2', 'woofi-v21',
], (label) => KYBER_TAGGED.test(label));

export const ZEROEX_PROPAMMS: PropAmmSet = set([
  'Daikon', 'Flux', 'Kaliber', 'Kipseli', 'LiquidFi', 'LunarBase', 'Metric', 'Metric_V2', 'Nightly', 'Prism',
  'TesseraSwap', 'TideFi', 'WOOFi_V2',
]);

export const JUPITER_PROPAMMS: PropAmmSet = set([
  'HumidiFi', 'SolFi', 'SolFi V2', 'TesseraV', 'ZeroFi', 'GoonFi V2', 'BisonFi', 'Obric V2', 'AlphaQ', 'Aquifer', 'Kipseli',
]);

/** the share of a route's input that crossed at least one propAMM. A path
 *  label lists every venue it crosses (' → '), possibly with a maker prefix
 *  ('pmm-21/…'); the path counts if any part is a propAMM. */
export function propAmmShare(shares: readonly { venue: string; share: number }[], p: PropAmmSet): number {
  let s = 0;
  for (const r of shares) {
    const parts = r.venue.split(/\s*→\s*|\//).map((x) => x.trim()).filter(Boolean);
    if (parts.some((x) => p.is(x))) s += r.share;
  }
  return Math.min(1, s);
}

/** by aggregator source id (`AggregatorSource.id`). */
const BY_SOURCE: Record<string, PropAmmSet> = { kyberswap: KYBERSWAP_PROPAMMS, zeroex: ZEROEX_PROPAMMS, jupiter: JUPITER_PROPAMMS };

/** the propAMM share of a stored route, for the venue (`<source>-<chain>`) that produced it. */
export function propShareOfVenue(venueId: string, route: readonly { venue: string; share: number }[]): number {
  const source = Object.keys(BY_SOURCE).find((id) => venueId.startsWith(`${id}-`));
  return source ? propAmmShare(route, BY_SOURCE[source]) : 0;
}

/** every list, for the Methodology tab. */
export const PROPAMM_LISTS: Record<string, readonly string[]> = Object.fromEntries(Object.entries(BY_SOURCE).map(([id, s]) => [id, s.exclude]));

/**
 * Sources no router is allowed to use in ANY quote here, by aggregator source
 * id (user decision 2026-12-04). LunarBase: on Base, 0x's routes through it
 * came back 20–240 bps worse than 0x's own quote without it (confirmed by
 * simulating the transaction), while KyberSwap's routes through the same
 * venue priced normally. It prices by caller and nobody here can say which
 * price a real trader gets, so it is left out everywhere rather than measured
 * wrongly. Remove an entry to measure the source again.
 */
export const NEVER_ROUTE: Record<string, readonly string[]> = { zeroex: ['LunarBase'], kyberswap: ['lunarbase'] };
