import WebSocket from 'ws';
import { config } from './config.js';

/**
 * A top-of-book feed from one exchange's PUBLIC market data — best bid and
 * best ask per product, mid only, no key. The reference sources added beside
 * Binance and Coinbase (OKX, Kraken) are instances of this; only the wire
 * format differs, and that lives in a `BboSpec`.
 *
 * Two inputs keep each product current, as in coinbase.ts:
 *  - the exchange's WS ticker channel, which pushes on every change of the top;
 *  - a slow REST round-robin (one request a second) so a quiet product, or a
 *    dropped socket, never leaves a mid more than a few seconds old.
 * A product with no update inside STALE_MS reads as UNAVAILABLE (0), never as
 * its last value — a stale source must drop out of the composite, not skew it.
 */

export type Top = [product: string, bid: number, ask: number];

export interface BboSpec {
  name: string;
  wsUrl: string;
  /** the messages that subscribe to every product's ticker. */
  subscribe(products: readonly string[]): unknown[];
  /** the tops carried by one decoded WS message (none for acks and heartbeats). */
  parse(msg: any): Top[];
  /** URL of one product's ticker over REST, and how to read its top. */
  restUrl(product: string): string;
  parseRest(body: any): [bid: number, ask: number] | null;
  /** an application-level keepalive the exchange expects, if any. */
  ping?: { everyMs: number; payload: string };
}

export class BboFeed {
  private tops = new Map<string, { bid: number; ask: number; ts: number }>();
  private ws?: WebSocket;
  private backoff = 500;
  private stopped = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private cursor = 0;

  private static readonly STALE_MS = 30_000;

  constructor(private readonly spec: BboSpec, private readonly products: string[]) {}

  async start(): Promise<void> {
    await Promise.all(this.products.map((p) => this.rest(p).catch(() => undefined)));
    this.connect();
    this.timers.push(setInterval(() => {
      if (this.stopped || !this.products.length) return;
      void this.rest(this.products[this.cursor++ % this.products.length]).catch(() => undefined);
    }, 1000));
    const ping = this.spec.ping;
    if (ping) this.timers.push(setInterval(() => { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(ping.payload); }, ping.everyMs));
  }
  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.ws?.close();
  }

  /** best-bid/ask mid; 0 when the product is unknown or its top is stale. */
  mid(product: string): number {
    const t = this.tops.get(product);
    if (!t || Date.now() - t.ts > BboFeed.STALE_MS) return 0;
    return t.ask >= t.bid ? (t.bid + t.ask) / 2 : 0;
  }

  private set(product: string, bid: number, ask: number): void {
    if (!(bid > 0) || !(ask > 0) || !this.products.includes(product)) return;
    this.tops.set(product, { bid, ask, ts: Date.now() });
  }

  private async rest(product: string): Promise<void> {
    const res = await fetch(this.spec.restUrl(product), { signal: AbortSignal.timeout(6000), headers: { 'user-agent': 'pairwatch' } });
    if (!res.ok) return;
    const top = this.spec.parseRest(await res.json());
    if (top) this.set(product, top[0], top[1]);
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.spec.wsUrl);
    this.ws = ws;
    ws.on('open', () => {
      this.backoff = 500;
      for (const m of this.spec.subscribe(this.products)) ws.send(JSON.stringify(m));
    });
    ws.on('message', (buf) => {
      let m: any;
      try { m = JSON.parse(buf.toString()); } catch { return; } // a text 'pong'
      for (const [p, bid, ask] of this.spec.parse(m)) this.set(p, bid, ask);
    });
    ws.on('error', () => ws.close());
    ws.on('close', () => {
      if (this.stopped) return;
      this.backoff = Math.min(this.backoff * 2, 15_000);
      setTimeout(() => this.connect(), this.backoff);
    });
  }
}

/** OKX spot — products are instrument ids ('ETH-USDT'). */
export const OKX: BboSpec = {
  name: 'OKX',
  wsUrl: config.okxWs,
  subscribe: (products) => [{ op: 'subscribe', args: products.map((instId) => ({ channel: 'tickers', instId })) }],
  parse: (m) => (m?.arg?.channel === 'tickers' && Array.isArray(m.data)
    ? m.data.map((d: any): Top => [String(d?.instId), Number(d?.bidPx), Number(d?.askPx)]) : []),
  restUrl: (p) => `${config.okxRest}/api/v5/market/ticker?instId=${p}`,
  parseRest: (b) => { const d = b?.data?.[0]; return d ? [Number(d.bidPx), Number(d.askPx)] : null; },
  // OKX closes a socket that has been silent for 30 s
  ping: { everyMs: 20_000, payload: 'ping' },
};

/** Kraken spot — products are WS v2 symbols ('ETH/USD', 'BTC/USD'). */
export const KRAKEN: BboSpec = {
  name: 'Kraken',
  wsUrl: config.krakenWs,
  subscribe: (products) => [{ method: 'subscribe', params: { channel: 'ticker', symbol: [...products], event_trigger: 'bbo', snapshot: true } }],
  parse: (m) => (m?.channel === 'ticker' && Array.isArray(m.data)
    ? m.data.map((d: any): Top => [String(d?.symbol), Number(d?.bid), Number(d?.ask)]) : []),
  // the REST API still calls bitcoin XBT, and keys its answer by its own pair
  // name — one pair is asked at a time, so the only entry is the answer
  restUrl: (p) => `${config.krakenRest}/0/public/Ticker?pair=${p.replace('/', '').replace(/^BTC/, 'XBT')}`,
  parseRest: (b) => { const t: any = Object.values(b?.result ?? {})[0]; return t ? [Number(t.b?.[0]), Number(t.a?.[0])] : null; },
};
