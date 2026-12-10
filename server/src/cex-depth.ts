import { CEX_CHAIN, REF_SOURCES, type BenchQuote, type RefSource } from '@shared';
import { config } from './config.js';

/**
 * "The same trade on a centralised exchange" — each exchange's order book
 * WALKED at every size, once per tick (user decision 2026-12-04). The
 * reference the dashboard measures venues against is a mid price: no size, no
 * fee. These rows are what the reference is not: the average price a taker
 * would actually pay to buy the size, and receive to sell it.
 *
 *  - One REST depth snapshot per exchange × asset (public market data, no
 *    key), on the exchange's deepest dollar book for that asset — the USDT
 *    book on Binance and OKX, the USD book on Coinbase and Kraken.
 *  - cost = the walked price against THAT BOOK'S OWN MID, in bps: half the
 *    spread plus the depth the size eats. Measured against its own mid so no
 *    stable cross enters; the two-sided cost would cancel one anyway.
 *  - NO FEE is stored. The taker fee depends on the account's tier, so it is a
 *    display choice applied in the view (`CEX_TAKER_FEE_BPS` in @shared).
 *  - A size the snapshot's depth cannot fill is stored as `partial`, never as
 *    a price for less than the size.
 *
 * The rows carry role 'cex' and the pseudo-chain 'cex': stored beside the
 * venue rows, never part of a chain or venue figure.
 */

type Level = [price: number, size: number];
interface Book { bids: Level[]; asks: Level[] }

/** the assets walked, and each exchange's product for one (absent = not listed). */
export const CEX_ASSETS = ['ETH', 'BTC', 'SOL', 'BNB'] as const;
type Asset = (typeof CEX_ASSETS)[number];

interface CexSpec {
  quote: 'USDT' | 'USD';
  url(asset: Asset): string;
  parse(body: any): Book | null;
}

const levels = (rows: unknown, px = 0, sz = 1): Level[] =>
  (Array.isArray(rows) ? rows : []).map((r: any): Level => [Number(r?.[px]), Number(r?.[sz])]).filter(([p, s]) => p > 0 && s > 0);

const SPECS: Record<RefSource, CexSpec> = {
  binance: {
    quote: 'USDT',
    url: (a) => `${config.binanceRest}/api/v3/depth?symbol=${a}USDT&limit=1000`,
    parse: (b) => (b?.bids && b?.asks ? { bids: levels(b.bids), asks: levels(b.asks) } : null),
  },
  coinbase: {
    quote: 'USD',
    url: (a) => `${config.coinbaseRest}/products/${a}-USD/book?level=2`,
    parse: (b) => (b?.bids && b?.asks ? { bids: levels(b.bids), asks: levels(b.asks) } : null),
  },
  okx: {
    quote: 'USDT',
    url: (a) => `${config.okxRest}/api/v5/market/books?instId=${a}-USDT&sz=400`,
    parse: (b) => { const d = b?.data?.[0]; return d ? { bids: levels(d.bids), asks: levels(d.asks) } : null; },
  },
  kraken: {
    quote: 'USD',
    // the REST API still calls bitcoin XBT, and keys its answer by its own pair name
    url: (a) => `${config.krakenRest}/0/public/Depth?pair=${a === 'BTC' ? 'XBT' : a}USD&count=500`,
    parse: (b) => { const d: any = Object.values(b?.result ?? {})[0]; return d ? { bids: levels(d.bids), asks: levels(d.asks) } : null; },
  },
};

/** average price of taking `base` units from one side of a book (best first),
 *  and whether the book held that much. */
export function walkBook(side: Level[], base: number): { px: number; full: boolean } {
  let remaining = base, quote = 0, filled = 0;
  for (const [price, size] of side) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, size);
    quote += take * price; filled += take; remaining -= take;
  }
  return { px: filled > 0 ? quote / filled : 0, full: filled > 0 && remaining <= base * 1e-9 };
}

type Row = Omit<BenchQuote, 'tickTs'>;

/** the rows of one book: every size × side. Pure — the fetch is the caller's. */
export function cexRows(exchange: RefSource, market: string, book: Book | null, sizesUsd: readonly number[], why = 'order book unavailable'): Row[] {
  const bids = book ? [...book.bids].sort((a, b) => b[0] - a[0]) : [];
  const asks = book ? [...book.asks].sort((a, b) => a[0] - b[0]) : [];
  const mid = bids.length && asks.length && asks[0][0] >= bids[0][0] ? (bids[0][0] + asks[0][0]) / 2 : 0;
  const out: Row[] = [];
  for (const sizeUsd of sizesUsd) for (const side of ['buy', 'sell'] as const) {
    const row: Row = {
      chain: CEX_CHAIN, venueId: `cex-${exchange}`, venueKind: 'cex', market, sizeUsd, side, role: 'cex',
      px: null, refMid: mid > 0 ? mid : null, costBps: null, filledFull: null, feeBps: null,
      gasUsed: null, gasUsd: null, gasBps: null, blockNumber: null, method: 'api_quote', status: 'no_quote', reason: null,
    };
    if (!(mid > 0)) { row.reason = why; out.push(row); continue; }
    const w = walkBook(side === 'buy' ? asks : bids, sizeUsd / mid);
    if (!(w.px > 0)) { row.reason = why; out.push(row); continue; }
    row.px = w.px;
    row.costBps = (side === 'buy' ? w.px / mid - 1 : 1 - w.px / mid) * 1e4;
    row.filledFull = w.full;
    if (w.full) row.status = 'ok';
    else { row.status = 'partial'; row.reason = 'the order book snapshot holds less than the full size'; }
    out.push(row);
  }
  return out;
}

/** one snapshot of every exchange × asset. Never throws: a book that cannot be
 *  read becomes rows that say so. */
export async function collectCex(sizesUsd: readonly number[]): Promise<Row[]> {
  const jobs = REF_SOURCES.flatMap((ex) => CEX_ASSETS.map((asset) => ({ ex, asset })));
  const done = await Promise.all(jobs.map(async ({ ex, asset }) => {
    const spec = SPECS[ex];
    const market = `${asset}/${spec.quote}`;
    try {
      const res = await fetch(spec.url(asset), { signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'pairwatch' } });
      if (!res.ok) return { listed: res.status !== 400 && res.status !== 404, rows: cexRows(ex, market, null, sizesUsd, `order book unavailable (HTTP ${res.status})`) };
      const book = spec.parse(await res.json());
      return { listed: true, rows: cexRows(ex, market, book, sizesUsd) };
    } catch (e) {
      return { listed: true, rows: cexRows(ex, market, null, sizesUsd, `order book unavailable (${e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network error'})`) };
    }
  }));
  // an asset the exchange does not list is not a missing quote: no rows at all
  return done.filter((d) => d.listed).flatMap((d) => d.rows);
}
