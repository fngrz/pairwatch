import type { QuoteRow, VenueMeta, Pair } from '@shared';
import { PAIRS, TOKENS, ASSETS, assetOf, pairOf, wrapBasisFor } from '@shared';
import { config } from '../config.js';
import { BinanceFeed } from '../binance.js';
import type { ReferenceRegistry } from './adapter.js';

/** The CEX benchmark venue (role: 'reference'). The name carries its FEE TIER —
 *  an advanced-trader tier (Binance's top published spot tier), not retail. */
const BINANCE_VENUE: VenueMeta = { id: 'binance', name: 'Binance (VIP9)', color: { light: '#B58A1B', dark: '#F0B90B' }, kind: 'cex', role: 'reference', taker: true };

/**
 * The CEX reference registry: Binance (VIP9 taker) for every tracked base
 * asset (ETH/BTC/BNB — all deep Binance spot books).
 *
 * The reference for a pair is expressed IN THE PAIR'S OWN TERMS — two unit
 * conversions on top of the deep `<BASE>USDT` book, both from live CEX
 * crosses (never assumed):
 *
 *   refPx(pair) = baseUSDT px × wrapBasis(pair) ÷ usdtCross(quote)
 *
 *  - wrapBasis: the on-chain asset may be a WRAPPED representation, resolved
 *    PER PAIR (wrapBasisFor): WBTC trades at a real basis to native (Binance
 *    WBTCBTC, ~−5bps live); cbBTC/BTCB have NO CEX basis pair, so their pairs
 *    override to parity (UI caveat).
 *  - usdtCross: on-chain quotes are in the pair's stable (USDC), the CEX book
 *    is USDT — USDC/USDT is a real market (~±10bps live), not 1.0000. An
 *    unwarm cross makes the pair UNAVAILABLE rather than mis-anchored.
 *
 * Taker walks stay on the deep base-asset USDT book; realized prices are
 * converted by the same factors at the leg MIDS (each leg's book is ~1bp wide,
 * so converting at mid adds <1bp — far smaller than the basis it removes).
 */
export function createReferenceRegistry(): ReferenceRegistry {
  const crossSymbols = [...new Set(PAIRS
    .map((p) => TOKENS[p.quote]?.usdtCross)
    .filter((s): s is string => !!s))];
  const wrapSymbols = [...new Set(PAIRS.map(wrapBasisFor).filter((s): s is string => !!s))];
  const baseSymbols = [...new Set(Object.values(ASSETS).map((a) => a.cexSymbol))];

  const binance = new BinanceFeed([...baseSymbols, ...crossSymbols, ...wrapSymbols]);

  /** raw USDT-terms mid of a base asset. */
  const baseUsdtMid = (base: string): number => {
    const a = assetOf(base);
    return a ? binance.mid(a.cexSymbol) : 0;
  };
  /** wrapped/native factor for a PAIR (1 when parity or not warm). */
  const wrapFactor = (pair: Pair): number => {
    const sym = wrapBasisFor(pair);
    if (!sym) return 1;
    const m = binance.mid(sym);
    return m > 0 ? m : 1;
  };
  /** the pair's stable-quote USDT cross (0 = unavailable — an unwarm cross
   *  would anchor to raw USDT, the exact ~10bps error this construction
   *  exists to remove). */
  const quoteLeg = (pair: Pair): number => {
    const sym = TOKENS[pair.quote]?.usdtCross;
    if (!sym) return 1; // ≡ USDT by design, not "unavailable"
    const m = binance.mid(sym);
    return m > 0 ? m : 0;
  };
  /** full pair conversion: USDT terms → the pair's own (wrapped, quote) terms. */
  const pairFactor = (pair: Pair): number => {
    const q = quoteLeg(pair);
    return q > 0 ? wrapFactor(pair) / q : 0;
  };

  return {
    async start() { await binance.start(); },
    stop() { binance.stop(); },
    metas: () => [BINANCE_VENUE],
    assetUsd: (base) => baseUsdtMid(base), // USDT ≈ $1 — sizing/header only
    midForPair(market) {
      const pair = pairOf(market);
      if (!pair) return 0;
      const mid = baseUsdtMid(pair.base);
      const factor = pairFactor(pair);
      return mid > 0 && factor > 0 ? mid * factor : 0;
    },
    quote(sizesUsd) {
      const rows: QuoteRow[] = [];
      const ts = Date.now();
      for (const pair of PAIRS) {
        const a = assetOf(pair.base);
        if (!a) continue;
        const usdtMid = baseUsdtMid(pair.base);
        if (usdtMid <= 0) continue; // feed not warm yet — no benchmark row
        const factor = pairFactor(pair);
        if (factor <= 0) continue;
        const pxMid = usdtMid * factor; // the pair-terms mid (bps anchor)
        const feeBps = config.binanceTakerBps;
        const fee = feeBps / 1e4;
        for (const size of sizesUsd) {
          const base = size / usdtMid; // sizing in USDT≈USD terms
          const buy = binance.walk(a.cexSymbol, 'buy', base);
          const sell = binance.walk(a.cexSymbol, 'sell', base);
          if (buy.price <= 0 || sell.price <= 0) continue;
          // realized walk prices converted into the pair's terms by the same factor
          const askPx = buy.price * factor * (1 + fee);
          const bidPx = sell.price * factor * (1 - fee);
          rows.push({
            venueId: BINANCE_VENUE.id, market: pair.symbol, sizeUsd: size,
            askPx, bidPx, askBps: (askPx / pxMid - 1) * 1e4, bidBps: (bidPx / pxMid - 1) * 1e4,
            spreadBps: ((askPx - bidPx) / pxMid) * 1e4,
            filledFull: buy.filledFull && sell.filledFull, feeBps, ts,
          });
        }
      }
      return rows;
    },
  };
}
