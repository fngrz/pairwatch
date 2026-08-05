import { TOKENS, assetForTokenKey } from '@shared';

/**
 * UsdPricer — shared by the poller (USD→token notional sizing) and adapters.
 * Stables peg to $1; a base asset (ETH/BTC/BNB) is priced by its CEX via
 * `assetUsd(assetKey)`. Fully asset-generic: it maps a token KEY → its base
 * asset → USD price, so a new asset needs no pricer change.
 */
export class UsdPricer {
  constructor(
    private readonly assetUsd: (assetKey: string) => number,
    /** the CEX reference mid for a PAIR in the pair's own terms (wrap basis +
     *  stable cross applied) — the bps anchor adapters quote against. */
    private readonly pairMidFn?: (market: string) => number,
  ) {}

  /** pair-terms reference mid (0 when unavailable). Use for bps anchoring;
   *  use usdPerToken/tokenForUsd for USD notional sizing. */
  pairMid(market: string): number {
    return this.pairMidFn?.(market) ?? 0;
  }

  /** USD price for a TOKENS key (WETH/WBTC/USDC/…). */
  usdPerToken(tokenKey: string): number {
    const t = TOKENS[tokenKey];
    if (!t) return 0;
    if (t.stable) return 1;
    const asset = assetForTokenKey(tokenKey);
    return asset ? this.assetUsd(asset.key) : 0;
  }

  /** token amount (human units) for a USD notional. */
  tokenForUsd(tokenKey: string, usd: number): number {
    const px = this.usdPerToken(tokenKey);
    return px > 0 ? usd / px : 0;
  }

  usdForToken(tokenKey: string, amount: number): number {
    return amount * this.usdPerToken(tokenKey);
  }
}
