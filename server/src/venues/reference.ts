import type { QuoteRow, VenueMeta, Pair, RefDetail } from '@shared';
import { BboFeed, KRAKEN, OKX } from '../bbo-feed.js';
import { PAIRS, TOKENS, ASSETS, assetOf, pairOf, wrapBasisFor } from '@shared';
import { config } from '../config.js';
import { BinanceFeed } from '../binance.js';
import { CoinbaseFeed } from '../coinbase.js';
import { compositeRef, RefRecorder, type RefMids } from './ref-composite.js';
import type { ReferenceRegistry } from './adapter.js';

/** The CEX benchmark venue (role: 'reference'). The name carries its FEE TIER —
 *  an advanced-trader tier (Binance's top published spot tier), not retail. */
const BINANCE_VENUE: VenueMeta = { id: 'binance', name: 'Binance (VIP9)', color: { light: '#B58A1B', dark: '#F0B90B' }, kind: 'cex', role: 'reference', taker: true };

/** Coinbase Exchange product per base asset (USD books; USDC ≡ USD there). */
const COINBASE_PRODUCT: Record<string, string> = { ETH: 'ETH-USD', BTC: 'BTC-USD', BNB: 'BNB-USD', SOL: 'SOL-USD' };
/** Coinbase `<STABLE>-USD` product that converts a USD price into a stable's
 *  terms. Absent = the stable is treated as USD itself: USDC by Coinbase's own
 *  1:1 unified book, USDG by the same redeemability assumption the Binance
 *  path makes for it. */
const COINBASE_QUOTE_USD: Record<string, string> = { USDT: 'USDT-USD' };

/** how long the per-second record is kept: a tick may take 5 minutes and an
 *  API quote's own timestamp can be that old when its row is stored. */
const RECORD_HORIZON_MS = 15 * 60_000;

/** OKX spot instrument of a Binance symbol ('ETHUSDT' → 'ETH-USDT'): OKX's
 *  books are USDT-quoted like Binance's, so its path is the same construction. */
const okxInst = (binanceSymbol: string): string => `${binanceSymbol.slice(0, -4)}-USDT`;
/** Kraken product per base asset (USD books, like Coinbase). */
const KRAKEN_PRODUCT: Record<string, string> = { ETH: 'ETH/USD', BTC: 'BTC/USD', BNB: 'BNB/USD', SOL: 'SOL/USD' };
/** OKX `<STABLE>-USDT` book that converts a USDT price into a stable's terms.
 *  OKX lists USDG itself, so its path needs no "USDG ≈ USDC" assumption. */
const OKX_QUOTE_USDT: Record<string, string> = { USDC: 'USDC-USDT', USDG: 'USDG-USDT' };
/** Kraken `<STABLE>/USD` book that converts a USD price into a stable's terms.
 *  Unlike Coinbase, Kraken trades USDC — and USDG — against USD as real
 *  markets, so both are used (probed 2026-12-02). */
const KRAKEN_QUOTE_USD: Record<string, string> = { USDT: 'USDT/USD', USDC: 'USDC/USD', USDG: 'USDG/USD' };

interface RefSample { pair: Map<string, RefMids>; usd: Map<string, RefMids> }

/**
 * The CEX reference registry.
 *
 * THE REFERENCE IS A COMPOSITE of four independent sources — Binance,
 * Coinbase, OKX and Kraken (ref-composite.ts: their median when they agree, a
 * source far from the rest left out, the survivor when the others are down) —
 * and it is read AT A MOMENT: every second
 * every source's pair-terms mid is recorded, so a tick anchors each chain to
 * the reference at that chain's block timestamp (`refForPair(market, atTs)`).
 *
 * Coinbase path:  refPx(pair) = base-USD mid × wrapBasis(pair) ÷ stable-USD
 * (USDC/USDG ÷ 1; USDT ÷ USDT-USD). Coinbase lists no WBTC book, so the wrap
 * basis is Binance's WBTCBTC on both paths.
 *
 * OKX path: the Binance construction on OKX's own USDT books and its own
 * USDC-USDT / USDG-USDT cross. Kraken path: the Coinbase construction on
 * Kraken's USD books, ÷ its own USDT/USD, USDC/USD or USDG/USD book. Those two
 * price USDG from a real market; Binance and Coinbase list none and assume it. Neither lists a WBTC/BTC book
 * worth reading, so the wrap basis is Binance's on every path.
 *
 * Binance path (also the taker-walk benchmark, VIP9, for every tracked base
 * asset — all deep Binance spot books):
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
  const coinbase = new CoinbaseFeed([...new Set([
    ...Object.keys(ASSETS).map((k) => COINBASE_PRODUCT[k]).filter((s): s is string => !!s),
    ...PAIRS.map((p) => COINBASE_QUOTE_USD[p.quote]).filter((s): s is string => !!s),
  ])]);
  const okx = new BboFeed(OKX, [...new Set([
    ...baseSymbols.map(okxInst),
    ...PAIRS.map((p) => OKX_QUOTE_USDT[p.quote]).filter((s): s is string => !!s),
  ])]);
  const kraken = new BboFeed(KRAKEN, [...new Set([
    ...Object.keys(ASSETS).map((k) => KRAKEN_PRODUCT[k]).filter((s): s is string => !!s),
    ...PAIRS.map((p) => KRAKEN_QUOTE_USD[p.quote]).filter((s): s is string => !!s),
  ])]);
  const record = new RefRecorder<RefSample>(RECORD_HORIZON_MS);
  let sampler: ReturnType<typeof setInterval> | undefined;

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

  /** Binance's pair-terms mid, live (0 = unavailable). */
  const binancePairMid = (pair: Pair): number => {
    const mid = baseUsdtMid(pair.base);
    const factor = pairFactor(pair);
    return mid > 0 && factor > 0 ? mid * factor : 0;
  };
  /** Coinbase's base-asset USD mid, live. */
  const coinbaseUsd = (base: string): number => {
    const prod = COINBASE_PRODUCT[base];
    return prod ? coinbase.mid(prod) : 0;
  };
  /** Coinbase's pair-terms mid, live (0 = unavailable). */
  const coinbasePairMid = (pair: Pair): number => {
    const usd = coinbaseUsd(pair.base);
    if (usd <= 0) return 0;
    const cross = COINBASE_QUOTE_USD[pair.quote];
    const q = cross ? coinbase.mid(cross) : 1;
    return q > 0 ? (usd * wrapFactor(pair)) / q : 0;
  };
  /** OKX's base-asset USDT mid and pair-terms mid, live (0 = unavailable). */
  const okxUsdt = (base: string): number => {
    const a = assetOf(base);
    return a ? okx.mid(okxInst(a.cexSymbol)) : 0;
  };
  const okxPairMid = (pair: Pair): number => {
    const mid = okxUsdt(pair.base);
    if (mid <= 0) return 0;
    const cross = OKX_QUOTE_USDT[pair.quote];
    const q = cross ? okx.mid(cross) : 1; // no cross = a USDT pair
    return q > 0 ? (mid * wrapFactor(pair)) / q : 0;
  };
  /** Kraken's base-asset USD mid and pair-terms mid, live (0 = unavailable). */
  const krakenUsd = (base: string): number => {
    const prod = KRAKEN_PRODUCT[base];
    return prod ? kraken.mid(prod) : 0;
  };
  const krakenPairMid = (pair: Pair): number => {
    const usd = krakenUsd(pair.base);
    if (usd <= 0) return 0;
    const cross = KRAKEN_QUOTE_USD[pair.quote];
    const q = cross ? kraken.mid(cross) : 1;
    return q > 0 ? (usd * wrapFactor(pair)) / q : 0;
  };
  const sampleNow = (): RefSample => ({
    pair: new Map(PAIRS.map((p) => [p.symbol, { binance: binancePairMid(p), coinbase: coinbasePairMid(p), okx: okxPairMid(p), kraken: krakenPairMid(p) }])),
    usd: new Map(Object.keys(ASSETS).map((k) => [k, { binance: baseUsdtMid(k), coinbase: coinbaseUsd(k), okx: okxUsdt(k), kraken: krakenUsd(k) }])),
  });
  /** the recorded sample for a moment, else the live one. */
  const sampleAt = (atTs?: number): RefSample => (atTs === undefined ? undefined : record.at(atTs)) ?? sampleNow();
  const refForPair = (market: string, atTs?: number): RefDetail | null => {
    const of = (s: RefSample): RefDetail | null => {
      const v = s.pair.get(market);
      return v ? compositeRef(v, config.refDivergenceBps) : null;
    };
    // a recorded second in which NO source had a mid (the feeds were still
    // warming up after a boot) is not "no reference": use the live value.
    return of(sampleAt(atTs)) ?? (atTs === undefined ? null : of(sampleNow()));
  };
  /** sizing only (USDT ≈ USD ≈ $1): the composite when both agree, else whichever is live. */
  const assetUsdAt = (base: string, atTs?: number): number => {
    const of = (s: RefSample): number => {
      const v = s.usd.get(base);
      return v ? compositeRef(v, config.refDivergenceBps)?.mid ?? 0 : 0;
    };
    const at = of(sampleAt(atTs));
    return at > 0 || atTs === undefined ? at : of(sampleNow());
  };

  return {
    async start() {
      // only Binance may hold boot: the others degrade the composite when absent.
      await Promise.all([binance.start(), ...[coinbase, okx, kraken].map((f) => f.start().catch(() => undefined))]);
      sampler = setInterval(() => record.push(Date.now(), sampleNow()), 1000);
    },
    stop() { if (sampler) clearInterval(sampler); binance.stop(); coinbase.stop(); okx.stop(); kraken.stop(); },
    metas: () => [BINANCE_VENUE],
    assetUsd: (base) => assetUsdAt(base),
    assetUsdAt,
    midForPair: (market) => refForPair(market)?.mid ?? 0,
    refForPair,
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
