import type { Express, Request, Response } from 'express';
import {
  CEX_VIEWS, CHAINS, MARKETS, PRODUCTS, SIZES_USD, TICK_INTERVAL_MS, benchmarks, cexCosts, versusCex, type BenchQuote, type CexView, type SnapshotQuote, chainBest, marketsForKey, pairOf, type BenchmarksResponse, pairsOnChain, venueCells, venueWindowMatrix, windowMatrix,
  type ChainId, type ChainRule, type HistoryPoint, type HistoryResponse, type KindFilter, type MatrixResponse, type MetaResponse, type SnapshotResponse, type VenueCell,
  type VenueMatrixResponse, type WindowStat,
} from '@shared';
import type { DataSource } from './datasource/index.js';
import type { SnapshotStore, HistoryRow } from './store/index.js';
import { config } from './config.js';
import { venueMeta } from './venues/registry.js';
import { PROPAMM_LISTS, propShareOfVenue } from './venues/aggregator/propamm.js';

/**
 * The dashboard's API — every endpoint reads the snapshot store, so what the
 * page shows is exactly what a tick stored (never a live recomputation).
 *
 *   GET /api/snapshot/latest?market=      the last COMPLETE tick
 *   GET /api/snapshot?tick=&market=       one complete tick by its clock time
 *   GET /api/ticks?from=&to=              the complete ticks in a range
 *   GET /api/history?market=&size=&from=&to=
 *   GET /api/matrix?market=&(from=&to= | window=24h|7d)[&kind=][&venues=id,id][&chains=id,id]
 *       per-chain median over a date range or a rolling window, restricted to
 *       the listed venues / chains (absent = all)
 *   GET /api/venue-matrix?market=&(from=&to= | window=)[&stat=median|best|worst]
 *       the same span per venue
 *   GET /api/meta
 *
 * `market` is a product id ('ETH' = every ETH pair), an exact pair
 * ('ETH/USDC'), or absent (= everything). Times are epoch ms or ISO-8601.
 */

const DAY = 86_400_000;
/** default / maximum history span — 96 ticks a day adds up. */
const HISTORY_DEFAULT_MS = 7 * DAY;
const HISTORY_MAX_MS = 92 * DAY;
/** the matrix's rolling windows. */
const WINDOWS: Record<string, number> = { '24h': DAY, '7d': 7 * DAY };

function str(v: unknown): string | undefined {
  const raw = Array.isArray(v) ? v[0] : v;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
}
/** epoch ms from a query param (ms number or ISO string). */
function timeParam(v: unknown): number | undefined {
  const s = str(v);
  if (s === undefined) return undefined;
  const n = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  return Number.isFinite(n) ? n : undefined;
}

/** `rule=one-venue` selects the single-venue chain rule; anything else is per-side. */
/** `cex=` — what every on-chain cost is measured against: the mid ('off', the
 *  default) or the same trade on a centralised exchange. */
function cexParam(v: unknown): CexView {
  const s = str(v) as CexView | undefined;
  return s && CEX_VIEWS.includes(s) ? s : 'off';
}

function ruleParam(v: unknown): ChainRule {
  return str(v) === 'one-venue' ? 'one-venue' : 'per-side';
}

/** the span a matrix is taken over: an explicit `from`/`to` (a date range), or
 *  a ROLLING `window` ending at the last complete snapshot (24h = 96 ticks).
 *  An explicit span never reaches past the last complete snapshot. */
function spanOf(query: Request['query'], lastTs: number): { from: number; to: number } | { error: string } {
  const from = timeParam(query.from), to = timeParam(query.to);
  if (from !== undefined && to !== undefined) {
    if (to < from) return { error: '`to` is before `from`' };
    return { from: Math.max(from, lastTs - HISTORY_MAX_MS), to: Math.min(to, lastTs) };
  }
  const span = WINDOWS[str(query.window) ?? ''];
  if (!span) return { error: "give `from` and `to`, or window='24h' | '7d'" };
  return { from: lastTs - span + TICK_INTERVAL_MS, to: lastTs };
}

/** group history rows into one point per tick: chain cost + venue cell cost. */
export function historyPoints(rows: readonly HistoryRow[], rule: ChainRule = 'per-side'): HistoryPoint[] {
  const byTick = new Map<number, HistoryRow[]>();
  for (const r of rows) {
    const list = byTick.get(r.tickTs);
    if (list) list.push(r); else byTick.set(r.tickTs, [r]);
  }
  const points: HistoryPoint[] = [];
  for (const [tickTs, tickRows] of [...byTick].sort((a, b) => a[0] - b[0])) {
    const point: HistoryPoint = { tickTs, chains: {}, venues: {} };
    const byChain = new Map<ChainId, VenueCell[]>();
    for (const c of venueCells(tickRows)) {
      point.venues[`${c.venueId}|${c.market}`] = c.cellCost;
      const list = byChain.get(c.chain);
      if (list) list.push(c); else byChain.set(c.chain, [c]);
    }
    // rows are one size, so the chain's cost is taken at that size
    for (const [chain, cells] of byChain) point.chains[chain] = chainBest(cells, cells[0].sizeUsd, rule)?.cost ?? null;
    points.push(point);
  }
  return points;
}

export function registerSnapshotApi(app: Express, source: DataSource, store: SnapshotStore): void {
  /** a store failure is a 503 with the reason, never an unhandled rejection. */
  const guard = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    fn(req, res).catch((e) => res.status(503).json({ error: `snapshot store unavailable: ${(e as Error).message}` }));
  };

  /** re-measure rows against the CEX cost of each one's own snapshot (the
   *  order books stored with that snapshot); 'off' returns them untouched. */
  const againstCex = async <T extends SnapshotQuote>(rows: T[], tickOf: (r: T) => number, view: CexView, from: number, to: number): Promise<T[]> => {
    if (view === 'off' || !rows.length) return rows;
    const byTick = new Map<number, BenchQuote[]>();
    for (const b of await store.bench(from, to, 'cex')) { const l = byTick.get(b.tickTs); if (l) l.push(b); else byTick.set(b.tickTs, [b]); }
    const costs = new Map<number, Map<string, number>>();
    const groups = new Map<number, T[]>();
    for (const r of rows) { const t = tickOf(r); const g = groups.get(t); if (g) g.push(r); else groups.set(t, [r]); }
    const out: T[] = [];
    for (const [t, g] of groups) {
      let c = costs.get(t);
      if (!c) { c = cexCosts(byTick.get(t) ?? [], view); costs.set(t, c); }
      out.push(...versusCex(g, c));
    }
    return out;
  };

  const snapshotOf = async (tickTs: number | null, marketKey: string | undefined, view: CexView = 'off'): Promise<SnapshotResponse> => {
    const tick = tickTs == null ? null : await store.tick(tickTs);
    if (!tick?.complete) return { tick: null, chains: [], rows: [] };
    const [chains, rows] = await Promise.all([
      store.chains(tick.tickTs),
      store.rows(tick.tickTs, marketKey ? marketsForKey(marketKey) : undefined),
    ]);
    return { tick, chains, rows: await againstCex(rows, () => tick.tickTs, view, tick.tickTs, tick.tickTs) };
  };

  app.get('/api/snapshot/latest', guard(async (req, res) => {
    const market = str(req.query.market);
    if (market && !marketsForKey(market).length) return res.status(400).json({ error: `unknown market '${market}'` });
    const last = await store.latestCompleteTick();
    res.json(await snapshotOf(last?.tickTs ?? null, market, cexParam(req.query.cex)));
  }));

  app.get('/api/snapshot', guard(async (req, res) => {
    const tick = timeParam(req.query.tick);
    const market = str(req.query.market);
    if (tick === undefined) return res.status(400).json({ error: 'tick query param required (epoch ms or ISO time)' });
    if (market && !marketsForKey(market).length) return res.status(400).json({ error: `unknown market '${market}'` });
    res.json(await snapshotOf(tick, market, cexParam(req.query.cex)));
  }));

  app.get('/api/ticks', guard(async (req, res) => {
    const to = timeParam(req.query.to) ?? Date.now();
    const from = Math.max(timeParam(req.query.from) ?? to - HISTORY_DEFAULT_MS, to - HISTORY_MAX_MS);
    res.json(await store.ticks(from, to));
  }));

  app.get('/api/history', guard(async (req, res) => {
    const market = str(req.query.market);
    const size = Number(str(req.query.size));
    const markets = marketsForKey(market);
    if (!market || !markets.length) return res.status(400).json({ error: 'market query param required (product id or pair)' });
    if (!Number.isFinite(size) || size <= 0) return res.status(400).json({ error: 'size query param required' });
    const to = timeParam(req.query.to) ?? Date.now();
    const from = Math.max(timeParam(req.query.from) ?? to - HISTORY_DEFAULT_MS, to - HISTORY_MAX_MS);
    const rows = await againstCex(await store.history(markets, size, from, to), (r) => r.tickTs, cexParam(req.query.cex), from, to);
    const body: HistoryResponse = { market, sizeUsd: size, points: historyPoints(rows, ruleParam(req.query.rule)) };
    res.json(body);
  }));

  app.get('/api/matrix', guard(async (req, res) => {
    const market = str(req.query.market);
    const markets = marketsForKey(market);
    if (!market || !markets.length) return res.status(400).json({ error: 'market query param required (product id or pair)' });
    const kindParam = str(req.query.kind);
    const kind: KindFilter = kindParam === 'amm' || kindParam === 'propamm' || kindParam === 'clob' || kindParam === 'vault' ? kindParam : 'all';
    const last = await store.latestCompleteTick();
    if (!last) return res.json({ market, from: 0, to: 0, ticks: 0, matrix: {} } satisfies MatrixResponse);
    const span = spanOf(req.query, last.tickTs);
    if ('error' in span) return res.status(400).json(span);
    const { from, to } = span;
    const [ticks, midRows] = await Promise.all([store.ticks(from, to), store.history(markets, null, from, to)]);
    const rows = await againstCex(midRows, (r) => r.tickTs, cexParam(req.query.cex), from, to);
    const byTick = new Map<number, HistoryRow[]>(ticks.map((t) => [t.tickTs, []]));
    for (const r of rows) byTick.get(r.tickTs)?.push(r);
    // the dashboard's Venues / Chains selection: the median is taken over the
    // best SELECTED venue per snapshot, and chains rank among those shown.
    const onlyVenues = str(req.query.venues)?.split(',');
    const onlyChains = str(req.query.chains)?.split(',');
    const perTick: VenueCell[][] = [...byTick.values()].map((tickRows) => venueCells(tickRows).filter((c) => !onlyVenues || onlyVenues.includes(c.venueId)));
    const chainIds = [...new Set(venueMeta().filter((v) => v.role === 'venue').map((v) => v.chain).filter((c): c is ChainId => !!c))]
      .filter((c) => !onlyChains || onlyChains.includes(c));
    const body: MatrixResponse = { market, from, to, ticks: ticks.length, matrix: windowMatrix(perTick, chainIds, [...SIZES_USD], kind, ruleParam(req.query.rule)) };
    res.json(body);
  }));

  app.get('/api/venue-matrix', guard(async (req, res) => {
    const market = str(req.query.market);
    const markets = marketsForKey(market);
    if (!market || !markets.length) return res.status(400).json({ error: 'market query param required (product id or pair)' });
    const statParam = str(req.query.stat);
    const stat: WindowStat = statParam === 'best' || statParam === 'worst' ? statParam : 'median';
    const last = await store.latestCompleteTick();
    if (!last) return res.json({ market, from: 0, to: 0, ticks: 0, venues: {} } satisfies VenueMatrixResponse);
    // the same span as /api/matrix, per venue instead of per chain
    const span = spanOf(req.query, last.tickTs);
    if ('error' in span) return res.status(400).json(span);
    const { from, to } = span;
    const [ticks, midRows] = await Promise.all([store.ticks(from, to), store.history(markets, null, from, to)]);
    const rows = await againstCex(midRows, (r) => r.tickTs, cexParam(req.query.cex), from, to);
    const byTick = new Map<number, HistoryRow[]>(ticks.map((t) => [t.tickTs, []]));
    for (const r of rows) byTick.get(r.tickTs)?.push(r);
    const perTick: VenueCell[][] = [...byTick.values()].map((tickRows) => venueCells(tickRows));
    const body: VenueMatrixResponse = { market, from, to, ticks: ticks.length, venues: venueWindowMatrix(perTick, [...SIZES_USD], stat) };
    res.json(body);
  }));

  // the comparisons that are not venues: routers with and without propAMMs,
  // router quotes against their simulated transaction, centralised exchanges
  app.get('/api/benchmarks', guard(async (req, res) => {
    const market = str(req.query.market);
    const markets = marketsForKey(market);
    if (!market || !markets.length) return res.status(400).json({ error: 'market query param required (product id or pair)' });
    const last = await store.latestCompleteTick();
    if (!last) return res.json({ market, from: 0, to: 0, ticks: 0, propValue: [], verify: [], cex: [] } satisfies BenchmarksResponse);
    const span = spanOf(req.query, last.tickTs);
    if ('error' in span) return res.status(400).json(span);
    const { from, to } = span;
    const [ticks, rows, bench] = await Promise.all([store.ticks(from, to), store.history(markets, null, from, to), store.bench(from, to)]);
    // an exchange book belongs to the selection when its asset is a selected pair's base
    const assets = new Set(markets.map((m) => pairOf(m)?.base).filter(Boolean));
    const cexMarkets = [...new Set(bench.filter((r) => r.role === 'cex' && assets.has(r.market.split('/')[0])).map((r) => r.market))];
    const body: BenchmarksResponse = {
      market, from, to, ticks: ticks.length,
      ...benchmarks(rows, bench.filter((r) => r.role === 'cex' || markets.includes(r.market)), [...SIZES_USD], propShareOfVenue, cexMarkets),
    };
    res.json(body);
  }));

  app.get('/api/meta', (_req, res) => {
    const venues = venueMeta().filter((v) => v.role === 'venue');
    const chainIds = [...new Set(venues.map((v) => v.chain).filter((c): c is ChainId => !!c))];
    const covered = new Set(chainIds.flatMap((id) => pairsOnChain(id)));
    const body: MetaResponse = {
      source: source.mode,
      chains: chainIds.map((id) => ({ id, name: CHAINS[id].name })),
      venues,
      markets: MARKETS.filter((m) => covered.has(m)),
      // only products some active chain can quote (BNB has none without BSC)
      products: PRODUCTS.map((p) => ({ ...p, markets: p.markets.filter((m) => covered.has(m)) })).filter((p) => p.markets.length),
      sizesUsd: [...SIZES_USD],
      tickIntervalMs: TICK_INTERVAL_MS,
      liveStream: config.liveStream,
      propAmmLists: PROPAMM_LISTS,
    };
    res.json(body);
  });
}
