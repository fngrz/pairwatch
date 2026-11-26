import { BaseSource, type TickCapture } from './index.js';
import {
  MARKETS, SIZES_USD, CHAINS, CHAIN_IDS, pairOf, pairsOnChain,
  type ChainId, type DataSourceMode, type MarketState, type NoteCode, type QuoteSnapshot, type QuoteRow, type SnapshotQuote, type VenueMeta,
} from '@shared';
import { config } from '../config.js';
import { NoteBuffer } from '../notes.js';
import { clamp, annotateCex } from '../util.js';
import { venueMeta, validateRegistry } from '../venues/registry.js';

/**
 * SimDataSource — a venue-agnostic simulator for offline/dev (`DATA_SOURCE=sim`).
 * It reads the venue registry (so the same adapters appear, chains included)
 * and produces the exact same generic contract the live source does.
 */

/** Rough synthetic USD prices per base asset (dev only). */
const ASSET_PX: Record<string, number> = { BTC: 98000, ETH: 3500, BNB: 620, SOL: 150 };

interface Param { offset: number; half: number; slip: number }

function rnd(): number { return Math.random() * 2 - 1; }

export class SimDataSource extends BaseSource {
  readonly mode: DataSourceMode = 'sim';

  private venues: VenueMeta[] = venueMeta();
  private display: VenueMeta[] = this.venues.filter((v) => v.role === 'venue' || v.role === 'baseline');
  private references: VenueMeta[] = this.venues.filter((v) => v.role === 'reference');
  private param: Record<string, Param> = {};
  private notes = new NoteBuffer();

  private px: Record<string, number> = { ...ASSET_PX };
  private blocks: Record<string, number> = { arbitrum: 393_000_000, base: 36_500_000, bsc: 55_400_000, solana: 300_000_000, robinhood: 30_000_000 };
  private timer?: ReturnType<typeof setInterval>;

  constructor() {
    super();
    // deterministic per-venue params by registry order (venue 0 = tightest).
    this.display.forEach((v, i) => {
      this.param[v.id] = { offset: -0.4 - i * 0.7, half: 1.2 + i * 0.9, slip: 1.0 + i * 1.3 };
    });
    this.notes.note('source.sim', 'simulated data — set DATA_SOURCE=live for on-chain quotes');
  }

  async start(): Promise<void> {
    validateRegistry(); // fail loud on a duplicate/invalid venue id (dev parity with live)
    for (let i = 0; i < 220; i++) this.mutate(); // warm the walk so opening quotes look settled
    this.timer = setInterval(() => this.tick(), config.quoteIntervalMs);
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }

  // ── reads ─────────────────────────────────────────────────────────────────
  getState(): MarketState {
    return {
      chains: CHAIN_IDS.map((id) => ({ id, name: CHAINS[id].name, block: this.blocks[id] ?? 0 })),
      takerBps: config.binanceTakerBps,
      markets: [...MARKETS], sizesUsd: [...SIZES_USD],
      quoteCadenceMs: config.quoteIntervalMs, source: 'sim', venues: this.venues,
      notes: this.notes.list(),
    };
  }
  getQuotes(): QuoteSnapshot { return { ts: Date.now(), rows: this.buildMatrix() }; }

  // ── quote model ───────────────────────────────────────────────────────────
  private basePx(market: string): number {
    const b = pairOf(market)?.base;
    return (b && this.px[b]) || 1;
  }

  private quoteAt(id: string, market: string, size: number): { bidBps: number; askBps: number; bidPx: number; askPx: number } {
    const mid = this.basePx(market);
    const p = this.param[id];
    const sizeStep = Math.log10(size / 10);
    const hsz = p.half + p.slip * sizeStep;
    const o = p.offset;
    const bid = o - hsz, ask = o + hsz;
    return { bidBps: bid, askBps: ask, bidPx: mid * (1 + bid / 1e4), askPx: mid * (1 + ask / 1e4) };
  }

  /** which markets a sim venue quotes: on-chain venues only quote pairs whose
   *  tokens exist on their chain — mirror that with a simple split so the sim
   *  shows honest per-chain coverage. */
  private marketsFor(v: VenueMeta): string[] {
    return v.chain ? pairsOnChain(v.chain) : [...MARKETS];
  }

  // ── snapshot tick ─────────────────────────────────────────────────────────
  raise(code: NoteCode, msg: string, venue?: string): void { this.notes.note(code, msg, venue); }

  /** synthetic gas cost of one swap per chain (USD) — dev only. */
  private static GAS_USD: Partial<Record<ChainId, number>> = { arbitrum: 0.03, base: 0.015, bsc: 0.08, robinhood: 0.006, solana: 0.0008 };

  /**
   * One fabricated tick with the same shape a live tick stores, including the
   * failure rows a dashboard must cope with: venues that cannot fill the
   * larger sizes ('partial') and one quoter revert. Spreads still come from
   * registry order — fine for UI wiring, meaningless as a venue ranking.
   */
  async collectTick(_tickTs: number, _deadlineAt: number): Promise<TickCapture> {
    for (let i = 0; i < 8; i++) this.mutate();
    for (const id of CHAIN_IDS) this.blocks[id] += id === 'robinhood' ? 9000 : id === 'arbitrum' ? 3600 : 450;
    const rows: SnapshotQuote[] = [];
    const depthCaps = [100000, 100000, 50000, 25000];
    this.display.forEach((v, i) => {
      if (!v.chain) return;
      const gasUsd = SimDataSource.GAS_USD[v.chain] ?? null;
      for (const market of this.marketsFor(v)) {
        const mid = this.basePx(market);
        for (const size of SIZES_USD) {
          const q = this.quoteAt(v.id, market, size);
          const full = size <= depthCaps[i % depthCaps.length];
          const reverted = i === 2 && size === 100000;
          for (const side of ['buy', 'sell'] as const) {
            const px = side === 'buy' ? q.askPx : q.bidPx;
            rows.push({
              chain: v.chain, venueId: v.id, venueKind: v.kind, market, sizeUsd: size, side,
              px: reverted ? null : px, refMid: mid,
              costBps: reverted ? null : side === 'buy' ? q.askBps : -q.bidBps,
              filledFull: reverted ? null : full, feeBps: reverted ? null : v.kind === 'amm' ? 5 : 0,
              gasUsed: gasUsd == null || reverted || v.chain === 'solana' ? null : 120_000 + i * 15_000,
              gasUsd: reverted ? null : gasUsd, gasBps: gasUsd == null || reverted ? null : (gasUsd / size) * 1e4,
              blockNumber: v.chain === 'solana' ? null : this.blocks[v.chain],
              method: v.chain === 'solana' ? 'api_quote' : 'swap_sim',
              status: reverted ? 'reverted' : full ? 'ok' : 'partial',
              reason: reverted ? 'quoter reverted: SPL (simulated)' : full ? null : 'liquidity exhausts before the full size',
            });
          }
        }
      }
    });
    const chains = [...new Set(this.display.map((v) => v.chain).filter((c): c is ChainId => !!c))];
    return {
      refReadAt: _tickTs,
      chains: chains.map((chain) => ({ chain, blockNumber: this.blocks[chain] ?? null, blockTs: _tickTs, status: 'ok' as const, reason: null, rpcCalls: 0 })),
      rows,
    };
  }

  private buildMatrix(): QuoteRow[] {
    const ts = Date.now();
    const rows: QuoteRow[] = [];
    for (const v of this.display) {
      for (const market of this.marketsFor(v)) {
        for (const size of SIZES_USD) {
          const q = this.quoteAt(v.id, market, size);
          rows.push({
            venueId: v.id, market, sizeUsd: size,
            bidBps: q.bidBps, askBps: q.askBps, bidPx: q.bidPx, askPx: q.askPx,
            spreadBps: q.askBps - q.bidBps,
            filledFull: size < 100000,
            feeBps: v.kind === 'amm' ? 5 : 0,
            ts,
          });
        }
      }
    }
    // reference (CEX) taker rows: a tight symmetric band + the taker fee.
    const refRows: QuoteRow[] = [];
    for (const ref of this.references) {
      const takerBps = config.binanceTakerBps;
      const half = 0.15 + takerBps;
      for (const market of MARKETS) {
        const mid = this.basePx(market);
        for (const size of SIZES_USD) {
          refRows.push({
            venueId: ref.id, market, sizeUsd: size,
            bidBps: -half, askBps: half, bidPx: mid * (1 - half / 1e4), askPx: mid * (1 + half / 1e4),
            spreadBps: 2 * half, filledFull: true, feeBps: takerBps, ts,
          });
        }
      }
    }
    annotateCex(rows, refRows);
    return [...rows, ...refRows];
  }

  private mutate(): void {
    for (const key of Object.keys(ASSET_PX)) {
      const anchor = ASSET_PX[key];
      this.px[key] = clamp((this.px[key] ?? anchor) * (1 + rnd() * 0.0006), anchor * 0.95, anchor * 1.05);
    }
    for (const v of this.display) {
      const p = this.param[v.id];
      p.offset += rnd() * 0.15; p.half += rnd() * 0.08;
      if (Math.random() < 0.05) { p.half += rnd() * 0.8; p.offset += rnd() * 0.6; }
      p.offset = clamp(p.offset, -6, 6);
      p.half = clamp(p.half, 0.5, 13);
    }
  }

  private tick(): void {
    this.mutate();
    for (const id of CHAIN_IDS) this.blocks[id] += id === 'robinhood' ? 10 : id === 'arbitrum' ? 4 : 1;
    this.emitMsg({ ch: 'state', data: this.getState() });
    this.emitMsg({ ch: 'quotes', data: this.getQuotes() });
  }
}
