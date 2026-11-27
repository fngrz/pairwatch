import WebSocket from 'ws';
import { config } from './config.js';

/**
 * Coinbase Exchange spot feed — the second CEX reference source, beside
 * Binance. Mid only (best bid / best ask per product); no depth walk.
 *
 * Why it is worth having as a SECOND source and not a copy of the first: its
 * books are quoted in USD, and Coinbase treats USDC ≡ USD (one unified book),
 * so a USDC-quoted pair is read directly — no USDT cross in the path.
 *
 * Two inputs keep each product's top of book current, both public, no key:
 *  - the WS `ticker` channel: best bid/ask on every trade. Busy products
 *    (BTC/ETH/SOL) update several times a second; a quiet one can go silent.
 *  - a slow REST round-robin over `/products/<id>/book?level=1` (one request a
 *    second, well under the public limit) so a quiet product is never older
 *    than a few seconds.
 * A product with no update inside STALE_MS reads as UNAVAILABLE (0), never as
 * its last value.
 */

interface Top { bid: number; ask: number; ts: number }

export class CoinbaseFeed {
  private tops = new Map<string, Top>(); // keyed by product id ('ETH-USD')
  private ws?: WebSocket;
  private backoff = 500;
  private stopped = false;
  private poll?: ReturnType<typeof setInterval>;
  private cursor = 0;

  private static readonly STALE_MS = 30_000;

  constructor(private readonly products: string[]) {}

  async start(): Promise<void> {
    await Promise.all(this.products.map((p) => this.rest(p).catch(() => undefined)));
    this.connect();
    this.poll = setInterval(() => {
      if (this.stopped || !this.products.length) return;
      const p = this.products[this.cursor++ % this.products.length];
      void this.rest(p).catch(() => undefined);
    }, 1000);
  }
  stop(): void {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    this.ws?.close();
  }

  has(product: string): boolean { return this.products.includes(product); }
  /** best-bid/ask mid; 0 when the product is unknown or its top is stale. */
  mid(product: string): number {
    const t = this.tops.get(product);
    if (!t || Date.now() - t.ts > CoinbaseFeed.STALE_MS) return 0;
    return t.bid > 0 && t.ask > 0 && t.ask >= t.bid ? (t.bid + t.ask) / 2 : 0;
  }

  private set(product: string, bid: number, ask: number): void {
    if (!(bid > 0) || !(ask > 0)) return;
    this.tops.set(product, { bid, ask, ts: Date.now() });
  }

  private async rest(product: string): Promise<void> {
    const res = await fetch(`${config.coinbaseRest}/products/${product}/book?level=1`, {
      signal: AbortSignal.timeout(6000), headers: { 'user-agent': 'pairwatch' },
    });
    if (!res.ok) return;
    const j: any = await res.json();
    this.set(product, Number(j?.bids?.[0]?.[0]), Number(j?.asks?.[0]?.[0]));
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(config.coinbaseWs);
    this.ws = ws;
    ws.on('open', () => {
      this.backoff = 500;
      ws.send(JSON.stringify({ type: 'subscribe', product_ids: this.products, channels: ['ticker'] }));
    });
    ws.on('message', (buf) => {
      let m: any;
      try { m = JSON.parse(buf.toString()); } catch { return; }
      if (m?.type === 'ticker' && typeof m.product_id === 'string') this.set(m.product_id, Number(m.best_bid), Number(m.best_ask));
    });
    ws.on('error', () => ws.close());
    ws.on('close', () => {
      if (this.stopped) return;
      this.backoff = Math.min(this.backoff * 2, 15_000);
      setTimeout(() => this.connect(), this.backoff);
    });
  }
}
