import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  chainMatrix,
  type CexView, type ChainCell, type ChainMatrix, type ChainRule, type HistoryResponse, type MatrixResponse, type TickInfo, type VenueCell, type VenueMatrixResponse, type WindowStat,
} from '@shared';
import { useDashboard, ARB_CHAINS, type DateRange } from '../store';
import { C, KIND_LABEL, chainColor } from '../theme';
import { Panel, SectionHead, MoreInfo, ChainLogo, MultiSelect, Pills, Select, PAGE_PAD, NextUpdate } from '../components/ui';
import { LineChart, type ChartSeries } from '../components/LineChart';
import { fetchHistory, fetchMatrix, fetchTicks, fetchVenueMatrix } from '../lib/api';
import { BenchmarkSections } from './Benchmarks';
import { fmtBps, fmtHm, fmtTick, localMs, sizeLabel, TZ } from '../lib/format';

/**
 * The whole dashboard, one long page under one filter bar:
 *
 *   1. CHAIN OVERVIEW — chain × size: the last snapshot (TIME = Latest), or
 *      the median over the selected date range.
 *   2. COST THROUGH TIME — one line per venue at the selected size, over the
 *      span (the last 24 hours, or the date range).
 *   3. COST AGAINST SIZE — one line per venue at the slider's snapshot.
 *   4. VENUE OVERVIEW — venue × size, grouped by chain, plain numbers. A
 *      slider moves it through the span one snapshot at a time; "Aggregate"
 *      replaces the slider's moment with the span's median / best / worst.
 *
 * So there are two time controls, each with one job: TIME picks the span, the
 * slider picks a moment inside it for the venue-level views.
 *
 * Lines are coloured by CHAIN; propAMMs are dashed. The legend beside each
 * chart lists chain × type only; the hover readout names every line and marks the one under the
 * pointer, so two venues of one chain are never told apart by colour alone.
 */

const DAY = 86_400_000;
/** a chain cell: the cost and its distance from the best chain (the venues are in the hover card). */
const CHAIN_CELL_H = 46;
/** the reference choices, in the order they are offered (user decision 2026-12-11):
 *  the default is the mid plus the order book's spread at that size, no fee. */
const REFERENCE_ORDER: readonly CexView[] = ['book', 'entry', 'mid', 'top', 'off'];
const CEX_VIEW_LABEL: Record<CexView, string> = { book: 'Default', entry: 'Retail trader fees', mid: 'Mid-tier trader fees', top: 'Best trader fee', off: 'Pure mid' };
/** the page's content column; wider tables scroll sideways inside their panel. */
const CONTENT_MAX = 960;

/** one "label: value" line of a hover card; values line up on the right. */
function TipRow({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14 }}>
      <span style={{ color: C.text3 }}>{label}:</span><span style={{ color: color ?? C.textStrong, fontWeight: 600 }}>{value}</span>
    </div>
  );
}

/**
 * The hover card of a cost cell, in both overviews: what was traded, then the
 * cost as a sum — price (vs the reference; it can be negative) + gas = total —
 * and the gap to the best in the column. `children` is the card's last block.
 */
function CostCard({ title, cost, gas, delta, bestText, children }: { title: string; cost: number; gas: number | null | undefined; delta: number | null; bestText: string; children?: ReactNode }) {
  const bps = (x: number | null): string => (x == null ? '—' : `${fmtBps(x)} bps`);
  return (
    <>
      <div style={{ fontSize: 15, fontWeight: 700, color: C.textStrong, marginBottom: 8 }}>{title}</div>
      <TipRow label="Price" value={bps(gas == null ? null : cost - gas)} />
      <TipRow label="Gas" value={bps(gas ?? null)} />
      <div style={{ borderTop: `1px solid ${C.line2}`, marginTop: 4, paddingTop: 4 }}><TipRow label="Total EQ" value={bps(cost)} /></div>
      {delta != null && (
        <div style={{ margin: '8px 0' }}>
          {delta > 0 ? <TipRow label="From best" value={`+${fmtBps(delta)} bps`} color={C.red} /> : <div style={{ color: C.green, fontWeight: 600 }}>{bestText}</div>}
        </div>
      )}
      {children}
    </>
  );
}

const H = 3_600_000;
/** [labelled step, unlabelled step] choices for the slider's scale, finest first. */
const SCALE_STEPS: [number, number][] = [[H, H / 4], [3 * H, H], [6 * H, 2 * H], [12 * H, 3 * H], [24 * H, 6 * H], [48 * H, 12 * H], [168 * H, 24 * H]];
/** half the native range thumb: its centre travels this far short of each end. */
const THUMB_R = 8;

/**
 * The time scale under the snapshot slider: a tick at every round moment and a
 * label at the coarser ones, in the browser's timezone. The slider moves one SNAPSHOT per step, not
 * one minute, so a tick sits at its snapshot's stop — across a gap in the
 * collection the scale is not linear in time, and a round moment with no
 * snapshot gets no tick.
 */
function SliderScale({ stops }: { stops: number[] }) {
  if (stops.length < 2) return null;
  const span = stops[stops.length - 1] - stops[0];
  const [major, minor] = SCALE_STEPS.find(([m]) => span / m <= 8) ?? SCALE_STEPS[SCALE_STEPS.length - 1];
  // round moments are judged on the LOCAL wall clock (a zone can sit 30 or 45 minutes off UTC)
  const marks = stops.map((ts, i) => ({ ts, i, lt: localMs(ts) })).filter(({ lt }) => lt % minor === 0);
  const label = (ts: number): string => (major >= 24 * H || localMs(ts) % (24 * H) === 0 ? fmtTick(ts).replace(/ \d\d:\d\d$/, '') : fmtHm(ts));
  return (
    <div aria-hidden style={{ position: 'relative', height: 26, margin: `2px ${THUMB_R}px 0`, fontSize: 10, color: C.text3 }}>
      {marks.map(({ ts, i, lt }) => {
        const big = lt % major === 0;
        return (
          <span key={ts} style={{ position: 'absolute', left: `${(i / (stops.length - 1)) * 100}%`, top: 0, transform: 'translateX(-50%)', display: 'flex', flexDirection: 'column', alignItems: 'center', whiteSpace: 'nowrap' }}>
            <span style={{ width: 1, height: big ? 7 : 4, background: big ? C.text3 : C.line }} />
            {big && <span style={{ marginTop: 2 }}>{label(ts)}</span>}
          </span>
        );
      })}
    </div>
  );
}

/** x ticks for the time chart: evenly spaced back from the last snapshot, on a
 *  step that is a whole number of 15-minute snapshots and leaves ≤ 7 labels. */
const AGO_STEPS = [15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880].map((m) => m * 60_000);
function agoTicks(from: number, to: number): number[] {
  const step = AGO_STEPS.find((s) => (to - from) / s <= 6) ?? AGO_STEPS[AGO_STEPS.length - 1];
  const out: number[] = [];
  for (let t = to; t >= from; t -= step) out.push(t);
  return out.reverse();
}
/** "now", "45m ago", "6h ago", "1h 30m ago"; whole days read "3d ago" only
 *  when the axis spans more than a day (so a 24h axis starts at "24h ago"). */
function agoLabel(ms: number, days = false): string {
  const m = Math.round(ms / 60_000);
  if (m <= 0) return 'now';
  if (m < 60) return `${m}m ago`;
  if (days && m % 1440 === 0) return `${m / 1440}d ago`;
  return m % 60 === 0 ? `${m / 60}h ago` : `${Math.floor(m / 60)}h ${m % 60}m ago`;
}
const KIND_DASH: Record<string, string | undefined> = { propamm: '6 4', aggregator: '2 4', clob: '2 3', vault: '8 3 2 3' };

/** the order venue types are listed in when the venue table is grouped by type. */
const KIND_ORDER = ['amm', 'propamm', 'aggregator', 'clob', 'vault', 'cex'];
const STAT_LABEL: Record<WindowStat, string> = { median: 'Median', best: 'Best', worst: 'Worst' };
const dayOf = (ts: number): string => new Date(ts).toISOString().slice(0, 10);
const dateInput = { font: 'inherit', fontSize: 11, color: 'var(--text)', background: 'var(--panel)', border: '1px solid var(--pill-border)', borderRadius: 4, padding: '4px 6px' } as const;

/** one cell of the per-venue table, whichever view produced it. */
interface VCell { cost: number | null; buy: number | null; sell: number | null; gas: number | null; filled?: number; total?: number; reason: string | null }

export function DashboardTab() {
  const d = useDashboard();
  const product = d.productObj;
  const size = d.sizes.includes(d.size) ? d.size : d.sizes[0] ?? d.size;
  const tick = d.latest?.tick ?? null;
  const tickTs = tick?.tickTs;
  const snapTick = d.snap?.tick ?? null;
  // the SPAN everything time-based covers: the last 24 hours up to the latest
  // snapshot, or the selected date range (UTC days, clipped to the latest).
  const span = useMemo(() => {
    if (tickTs == null) return null;
    if (!d.range) return { from: tickTs - DAY + 15 * 60_000, to: tickTs };
    const from = Date.parse(`${d.range.from}T00:00:00Z`), to = Math.min(Date.parse(`${d.range.to}T23:59:59Z`), tickTs);
    return Number.isFinite(from) && Number.isFinite(to) && to >= from ? { from, to } : null;
  }, [d.range, tickTs]);
  const [ticks, setTicks] = useState<TickInfo[]>([]);
  /** slider position as a tick time; null = the span's last snapshot. */
  const [pos, setPos] = useState<number | null>(null);
  const [agg, setAgg] = useState(false);
  const [groupBy, setGroupBy] = useState<'chain' | 'type'>('chain');
  const [stat, setStat] = useState<WindowStat>('median');
  const [venueWin, setVenueWin] = useState<VenueMatrixResponse | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; lines: string[]; body?: ReactNode } | null>(null);
  const [windowed, setWindowed] = useState<MatrixResponse | null>(null);
  const [hist, setHist] = useState<HistoryResponse | null>(null);
  const [histErr, setHistErr] = useState<string | null>(null);

  // ── data ──
  // two snapshots are in play: LATEST (the Chain Overview in Latest mode, and
  // the list of venues) and the SLIDER's (venue table, Cost Against Size).
  const productCells = useMemo(() => d.latestCells.filter((c) => product.markets.includes(c.market)), [d.latestCells, product]);
  const sliderCells = useMemo(() => d.cells.filter((c) => product.markets.includes(c.market)), [d.cells, product]);
  // the chains shown, and the venues of this pair on them — the Venues dropdown,
  // the chart lines, and (with the selection applied) every number on the page
  const selChains = useMemo(() => d.chainIds.filter((c) => !d.chainOff[c]), [d.chainIds, d.chainOff]);
  const venueKeys = useMemo(() => {
    const seen = new Map<string, VenueCell>();
    for (const c of productCells) if (selChains.includes(c.chain) && !seen.has(`${c.venueId}|${c.market}`)) seen.set(`${c.venueId}|${c.market}`, c);
    return [...seen.entries()]
      .map(([key, c]) => ({ key, venueId: c.venueId, chain: c.chain, kindOf: c.venueKind, name: d.venuesById[c.venueId]?.name ?? c.venueId, label: `${d.venuesById[c.venueId]?.name ?? c.venueId} · ${d.chainName(c.chain).split(' ')[0]}` }))
      .sort((a, b) => d.chainIds.indexOf(a.chain) - d.chainIds.indexOf(b.chain) || a.label.localeCompare(b.label));
  }, [productCells, selChains, d.venuesById, d.chainName, d.chainIds]);
  const shown = useMemo(() => venueKeys.filter((v) => !d.venueOff[v.venueId]), [venueKeys, d.venueOff]);
  const activeCells = useMemo(() => productCells.filter((c) => selChains.includes(c.chain) && !d.venueOff[c.venueId]), [productCells, selChains, d.venueOff]);
  // quick picks: one per venue class present, only when there is more than one
  const quick = useMemo(() => {
    const kinds = [...new Set(venueKeys.map((v) => v.kindOf))];
    return kinds.length < 2 ? [] : kinds.map((k) => ({ label: `All ${KIND_LABEL[k] ?? k}s`, values: [...new Set(venueKeys.filter((v) => v.kindOf === k).map((v) => v.venueId))] }));
  }, [venueKeys]);

  // the snapshots in the span — the slider's stops
  useEffect(() => {
    if (!span) { setTicks([]); return; }
    let live = true;
    fetchTicks(span.from, span.to).then((t) => { if (live) setTicks(t.filter((x) => x.complete).sort((a, b) => a.tickTs - b.tickTs)); }).catch(() => { if (live) setTicks([]); });
    return () => { live = false; };
  }, [span?.from, span?.to]);
  // a new span starts the slider at its last snapshot
  useEffect(() => { setPos(null); }, [span?.from, span?.to]);
  const lastStop = ticks.length ? ticks[ticks.length - 1].tickTs : null;
  const stopTs = pos != null && ticks.some((t) => t.tickTs === pos) ? pos : lastStop;
  const stopIdx = stopTs == null ? 0 : Math.max(0, ticks.findIndex((t) => t.tickTs === stopTs));
  // the slider's snapshot is fetched by the store (it is also what Cost Against Size shows)
  useEffect(() => { d.pin(stopTs); }, [stopTs]); // eslint-disable-line react-hooks/exhaustive-deps

  // Chain Overview over a date range: the median, computed by the server over
  // the stored snapshots, for the same venue and chain selection
  const venueSel = [...new Set(shown.map((v) => v.venueId))].sort().join(',');
  const chainSel = selChains.join(',');
  useEffect(() => {
    if (!d.range || !span) { setWindowed(null); return; }
    let live = true;
    setWindowed(null);
    fetchMatrix(product.id, span.from, span.to, venueSel ? venueSel.split(',') : [], chainSel ? chainSel.split(',') : [], d.chainRule, d.cex)
      .then((m) => { if (live) setWindowed(m); }).catch(() => undefined);
    return () => { live = false; };
  }, [d.range, span?.from, span?.to, product.id, venueSel, chainSel, d.chainRule, d.cex]);

  const lastMatrix = useMemo(
    () => chainMatrix(activeCells, d.latest?.chains ?? [], selChains, d.sizes, 'all', d.chainRule),
    [activeCells, d.latest, selChains, d.sizes, d.chainRule],
  );
  /** the unit factor: 1 = per trade, 2 = round trip (buy + sell). Applied where
   *  a cost leaves the shared maths for the screen, never inside it. */
  const k = d.unit === 'round' ? 2 : 1;
  const matrix: ChainMatrix | null = useMemo(() => {
    const m = !d.range ? lastMatrix : windowed?.matrix ?? null;
    if (!m || k === 1) return m;
    const x = (v: number | null): number | null => (v == null ? null : v * k);
    return Object.fromEntries(Object.entries(m).map(([chain, bySize]) => [chain,
      Object.fromEntries(Object.entries(bySize).map(([s, c]) => [s, { ...c, cost: x(c.cost), gasBps: x(c.gasBps), deltaBest: x(c.deltaBest) }]))]));
  }, [d.range, lastMatrix, windowed, k]);
  /** a chain whose venues are all switched off is empty by choice, not by the market. */
  const deselected = (chain: string): boolean => productCells.some((c) => c.chain === chain) && !activeCells.some((c) => c.chain === chain);

  // the venue table's aggregate over the span (median / best / worst per venue)
  useEffect(() => {
    if (!agg || !span) { setVenueWin(null); return; }
    let live = true;
    setVenueWin(null);
    fetchVenueMatrix(product.id, span.from, span.to, stat, d.cex).then((m) => { if (live) setVenueWin(m); }).catch(() => undefined);
    return () => { live = false; };
  }, [agg, stat, span?.from, span?.to, product.id, d.cex]);

  // per-venue history at the selected size, over the span
  useEffect(() => {
    if (!span) return;
    let live = true;
    fetchHistory(product.id, size, span.from, span.to, d.cex)
      .then((h) => { if (live) { setHist(h); setHistErr(null); } })
      .catch((e) => { if (live) setHistErr((e as Error).message); });
    return () => { live = false; };
  }, [product.id, size, span?.from, span?.to, d.cex]);

  const timeSeries: ChartSeries[] = useMemo(() => shown.map((v) => ({
    id: v.key, label: v.label, name: v.name, chain: { id: v.chain, name: d.chainName(v.chain) }, color: chainColor(v.chain, d.theme), dash: KIND_DASH[v.kindOf], kind: KIND_LABEL[v.kindOf] ?? v.kindOf, kindRank: KIND_ORDER.indexOf(v.kindOf),
    points: (hist?.points ?? []).map((p) => ({ x: p.tickTs, y: p.venues[v.key] == null ? null : p.venues[v.key]! * k })),
  })), [shown, hist, d.theme, k]);

  const xk = (v: number | null): number | null => (v == null ? null : v * k);
  const sizeSeries: ChartSeries[] = useMemo(() => shown.map((v) => ({
    id: v.key, label: v.label, name: v.name, chain: { id: v.chain, name: d.chainName(v.chain) }, color: chainColor(v.chain, d.theme), dash: KIND_DASH[v.kindOf], kind: KIND_LABEL[v.kindOf] ?? v.kindOf, kindRank: KIND_ORDER.indexOf(v.kindOf),
    points: d.sizes.map((s) => ({ x: s, y: xk(sliderCells.find((c) => `${c.venueId}|${c.market}` === v.key && c.sizeUsd === s)?.cellCost ?? null) })),
  })), [shown, sliderCells, d.sizes, d.theme, k]);

  // ── the per-venue table: venue × size at the slider's snapshot, or the span's aggregate ──
  const vtable = useMemo(() => {
    const cellOf = (key: string, s: number): VCell => {
      if (agg) {
        const w = venueWin?.venues[key]?.[s];
        if (!w) return { cost: null, buy: null, sell: null, gas: null, reason: venueWin ? 'no snapshot in this span' : 'loading…' };
        return {
          cost: xk(w.cost), buy: w.buyCost, sell: w.sellCost, gas: null, filled: w.filled, total: w.total,
          reason: w.cost != null ? null : w.filled === 0 ? `never filled ${sizeLabel(s)} in this span` : `filled ${sizeLabel(s)} in only ${w.filled} of ${w.total} snapshots — too few for a median`,
        };
      }
      const c = sliderCells.find((x) => `${x.venueId}|${x.market}` === key && x.sizeUsd === s);
      if (!c) return { cost: null, buy: null, sell: null, gas: null, reason: 'not tracked at this snapshot' };
      return { cost: xk(c.cellCost), buy: c.buyCost, sell: c.sellCost, gas: xk(c.gasBps), reason: c.cellCost == null ? c.reason ?? c.status.replace(/_/g, ' ') : null };
    };
    const rows = shown.map((v) => ({ v, market: v.key.split('|')[1], cells: new Map(d.sizes.map((s) => [s, cellOf(v.key, s)] as const)) }));
    // the cheapest venue per size column, across the whole table (not per group)
    const best = new Map(d.sizes.map((s) => {
      const costs = rows.map((r) => r.cells.get(s)!.cost).filter((c): c is number => c != null);
      return [s, costs.length > 1 ? Math.min(...costs) : null] as const;
    }));
    // the most expensive venue per size column — with `best`, the only two fills
    const worst = new Map(d.sizes.map((s) => {
      const costs = rows.map((r) => r.cells.get(s)!.cost).filter((c): c is number => c != null);
      return [s, costs.length > 1 ? Math.max(...costs) : null] as const;
    }));
    const byCost = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
      (a.cells.get(size)?.cost ?? Infinity) - (b.cells.get(size)?.cost ?? Infinity) || a.v.label.localeCompare(b.v.label);
    // every selected venue is a row; a size it has no value for shows a dash
    const live = rows;
    // grouped by chain, or by venue type; cheapest first inside a group at the selected size
    const groups = groupBy === 'chain'
      ? selChains.map((chain) => ({ key: chain as string, label: d.chainName(chain), chain: chain as string | null, rows: live.filter((r) => r.v.chain === chain).sort(byCost) }))
      : [...new Set(live.map((r) => r.v.kindOf))]
        .sort((a, b) => KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b))
        .map((kind) => ({ key: kind as string, label: `${KIND_LABEL[kind] ?? kind}s`, chain: null as string | null, rows: live.filter((r) => r.v.kindOf === kind).sort(byCost) }));
    return { groups: groups.filter((g) => g.rows.length), best, worst };
  }, [shown, sliderCells, venueWin, agg, selChains, d.sizes, size, groupBy, d.chainName, k]);

  if (!d.meta) {
    return <div style={{ padding: 40, fontSize: 11, color: d.error ? C.red : C.faint }}>{d.error ? `Cannot reach the API — ${d.error}` : 'loading…'}</div>;
  }

  /** the worst rank present in a size column (ties share a rank, so it is not the chain count). */
  const worstRank = (s: number): number => (matrix ? Math.max(0, ...selChains.map((c) => matrix[c]?.[s]?.rank ?? 0)) : 0);
  /** the selected size column is tinted top to bottom. */
  const colBg = (s: number): string => (s === size ? 'var(--col-bg)' : 'transparent');
  /** only the two ends are filled — best green, worst red, flat — so it reads
   *  the same with 3 chains or 12; a fill wins over the selected column's tint. */
  const cellBg = (cell: ChainCell, s: number): string => {
    const worst = worstRank(s);
    const sel = s === size ? '-sel' : '';
    const fill = cell.rank == null || worst < 2 ? null : cell.rank === 1 ? `var(--best-bg${sel})` : cell.rank === worst ? `var(--worst-bg${sel})` : null;
    return fill ?? colBg(s);
  };
  /** an aggregator row's route for a buy at the selected size: the top paths
   *  in the cell, every path in the hover text. */
  const routeOf = (venueId: string, market: string): { short: string; full: string } | null => {
    const route = d.snap?.rows.find((r) => r.venueId === venueId && r.market === market && r.sizeUsd === size && r.side === 'buy')?.route;
    if (!route?.length) return null;
    const fmt = (r: { venue: string; share: number }) => `${r.venue} ${Math.round(r.share * 100)}%`;
    return { short: route.slice(0, 3).map(fmt).join(' · ') + (route.length > 3 ? ` · +${route.length - 3}` : ''), full: `buy route: ${route.map(fmt).join(' · ')}` };
  };
  /** chart tooltip header: the pair and the trade size — "ETH/USD • $10K". */
  const tipHead = (s: number): string => `${product.label.replace(/\s+/g, '')} • ${sizeLabel(s).toUpperCase()}`;
  const showTip = (e: React.MouseEvent | React.FocusEvent, lines: string[], body?: ReactNode) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setTip({ x: r.left + r.width / 2, y: r.bottom + 6, lines, body });
  };

  const histFrom = hist?.points.length ? hist.points[0].tickTs : null;
  const histTo = hist?.points.length ? hist.points[hist.points.length - 1].tickTs : null;
  const longAxis = histFrom != null && histTo != null && histTo - histFrom > DAY;
  /** x-axis label: time ago in Latest mode; the date (or the time, inside one day) for a range. */
  const xLabel = (x: number): string => (!d.range ? agoLabel((histTo ?? x) - x, longAxis) : longAxis ? fmtTick(x).slice(0, -6) : fmtHm(x));
  const setRange = (r: DateRange | null) => d.set('range', r);
  const today = dayOf(Date.now());
  const selText = shown.length === venueKeys.length ? 'all venues' : `${shown.length} of ${venueKeys.length} venues selected`;
  const viewNote = !d.range
    ? (tick ? `snapshot ${fmtTick(tick.tickTs)} ${TZ}` : 'no snapshot yet')
    : windowed ? `median of ${windowed.ticks} snapshot${windowed.ticks === 1 ? '' : 's'} · ${fmtTick(windowed.from)} → ${fmtTick(windowed.to)} ${TZ}` : 'loading…';
  return (
    <div style={{ padding: `14px ${PAGE_PAD}px 0`, display: 'flex', flexDirection: 'column', gap: 12, maxWidth: CONTENT_MAX, margin: '0 auto', boxSizing: 'content-box' }}>
      {/* ── the one filter bar ── */}
      <Panel style={{ padding: '9px 12px', position: 'sticky', top: 42, zIndex: 40, background: 'var(--filter-bg)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <Select label="PAIR" value={product.id} options={d.products.map((p) => ({ value: p.id, label: p.label }))} onChange={(v) => d.set('product', v)} />
          <Select label="TIME" value={d.range ? 'range' : 'latest'} options={[{ value: 'latest', label: 'Latest' }, { value: 'range', label: 'Date range' }]}
            onChange={(v) => setRange(v === 'latest' ? null : { from: dayOf(Date.now() - 6 * DAY), to: today })} />
          {d.range && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: C.text3 }}>
              <input type="date" aria-label="range start (UTC day)" value={d.range.from} max={d.range.to} onChange={(e) => e.target.value && setRange({ from: e.target.value, to: d.range!.to })} style={dateInput} />
              to
              <input type="date" aria-label="range end (UTC day)" value={d.range.to} min={d.range.from} max={today} onChange={(e) => e.target.value && setRange({ from: d.range!.from, to: e.target.value })} style={dateInput} />
            </span>
          )}
          <Select label="SIZE" value={String(size)} options={d.sizes.map((s) => ({ value: String(s), label: sizeLabel(s) }))} onChange={(v) => d.set('size', Number(v))} />
          <MultiSelect label="CHAINS" options={d.chainIds.map((c) => ({ value: c, label: d.chainName(c), color: chainColor(c, d.theme) }))}
            isOn={(c) => !d.chainOff[c]} onToggle={d.toggleChain} onSetAll={d.setChains} />
          <MultiSelect label="VENUES" options={venueKeys.map((v) => ({ value: v.venueId, label: v.label, color: chainColor(v.chain, d.theme) }))}
            isOn={(v) => !d.venueOff[v]} onToggle={d.toggleVenue} onSetAll={d.setVenues} quick={quick} />
          <Select label="COST" value={d.unit} options={[{ value: 'trade', label: 'Per trade' }, { value: 'round', label: 'Round trip' }]} onChange={(v) => d.set('unit', v as 'trade' | 'round')} />
          <Select label="REFERENCE" value={d.cex} options={REFERENCE_ORDER.map((v) => ({ value: v, label: CEX_VIEW_LABEL[v] }))} onChange={(v) => d.set('cex', v as CexView)} />
        </div>
      </Panel>

      {/* ── 1. chain cost matrix ── */}
      <Panel>
        <SectionHead title="Chain Overview" right={<span style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          {/* both choices stay visible: which venues a chain's figure is taken from */}
          <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <span style={{ fontSize: 9, color: C.faint, letterSpacing: '.08em' }}>CHAIN COST</span>
            <Pills sm value={d.chainRule} options={[{ value: 'per-side', label: 'Best venue' }, { value: 'one-venue', label: 'Same venue' }]} onChange={(v) => d.set('chainRule', v as ChainRule)} />
          </span>
          <MoreInfo label="About the chain overview">
            <div style={{ color: C.text }}>{product.label} · {d.chainRule === 'per-side' ? 'best venue per side' : 'best single venue'} per chain, {selText} · {viewNote}</div>
            <div>Each cell is the chain's cost in bps from the reference price, gas included; under it, the distance from the best chain in the column. Lower is better.</div>
            <div>{d.chainRule === 'per-side'
              ? 'Best venue: the cheapest venue to buy on and the cheapest to sell on, each with its gas. The two can be different venues, as a router would choose, so the chain\'s figure may match no single row in the Venue Overview.'
              : 'Same venue: the one venue with the lowest cost when it fills both the buy and the sell. The chain\'s figure is then the cheapest row in the Venue Overview.'}</div>
            <div>Hover a cell to see the venue used for the buy and for the sell, with each one's cost. The chain's figure is {d.unit === 'round' ? 'their sum' : 'their average'}. Over a date range the figure is a median across snapshots, so no single venue is shown.</div>
            <div>{d.unit === 'round' ? 'Costs are shown per round trip: buying and then selling the size (twice the per-trade figure).' : 'Costs are shown per trade: the average of buying and selling the size (half a round trip).'}</div>
            <div>The reference price is the median of the Binance, Coinbase, OKX and Kraken mid prices at the moment of each chain's block, adjusted as the Reference control says (by default, plus the order-book spread at that size).</div>
            {d.range && <div>Over a date range each cell is the median: take each snapshot's chain cost and show the middle one; n/N is how many of the range's snapshots the chain filled that size in — under half and the cell stays empty.</div>}
            <div>Inside a column the best chain's cell is green and the worst chain's is red; the ones between have no fill. The red figure under a cost is its distance from the best chain. The shaded column is the selected size. An empty cell has no value — hover it for the reason.</div>
          </MoreInfo></span>} />
        <div style={{ overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 920, fontSize: 11 }}>
            <thead>
              <tr>
                <th style={{ textAlign: 'left', padding: '8px 12px', fontSize: 9, letterSpacing: '.08em', color: C.faint2, fontWeight: 400 }}>CHAIN</th>
                {d.sizes.map((s) => (
                  <th key={s} aria-current={s === size ? 'true' : undefined} style={{ textAlign: 'right', padding: '8px 10px', fontSize: 10, color: s === size ? C.accentFg : C.text3, fontWeight: s === size ? 700 : 500, background: s === size ? C.accent : 'transparent' }}>{sizeLabel(s)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {selChains.map((c) => (
                <tr key={c} style={{ borderTop: `1px solid ${C.line2}` }}>
                  <td style={{ padding: '8px 12px', color: C.text, fontWeight: ARB_CHAINS.includes(c) ? 600 : 400, whiteSpace: 'nowrap', borderLeft: `5px solid ${chainColor(c, d.theme)}` }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><ChainLogo chain={c} name={d.chainName(c)} color={chainColor(c, d.theme)} />{d.chainName(c)}</span>
                  </td>
                  {d.sizes.map((s) => {
                    const cell = matrix?.[c]?.[s];
                    if (!cell || cell.cost == null) {
                      const why = !matrix ? 'loading…' : deselected(c) ? 'no venue on this chain is selected' : cell?.reason ?? 'no value';
                      // EMPTY: no value, no colour — the overlay gives the reason.
                      return (
                        <td key={s} tabIndex={0} aria-label={`${d.chainName(c)} ${sizeLabel(s)}: empty — ${why}`}
                          onMouseEnter={(e) => showTip(e, [why])} onMouseLeave={() => setTip(null)} onFocus={(e) => showTip(e, [why])} onBlur={() => setTip(null)}
                          style={{ padding: '6px 10px', borderLeft: `1px solid ${C.line3}`, height: CHAIN_CELL_H, background: colBg(s) }} />
                      );
                    }
                    const vName = (id: string | null): string => (id ? d.venuesById[id]?.name ?? id : '—');
                    const split = cell.venueId !== cell.sellVenueId || cell.market !== cell.sellMarket;
                    const card = (
                      <CostCard title={`${split ? product.label : cell.market ?? product.label} • ${sizeLabel(s)}`} cost={cell.cost} gas={cell.gasBps} delta={cell.deltaBest ?? 0} bestText="Best chain at this size">
                        {!cell.venueId
                          ? <div style={{ color: C.text3 }}>Median of the chain's cost over {cell.filled} of {cell.total} snapshots</div>
                          : <>
                            {/* the two figures the chain's cost is made of, so it can be traced to the venue table */}
                            <TipRow label={`Buy · ${vName(cell.venueId)}${cell.market !== cell.sellMarket ? ` · ${cell.market}` : ''}`} value={cell.buyCost == null ? '—' : `${fmtBps(cell.buyCost)} bps`} />
                            <TipRow label={`Sell · ${vName(cell.sellVenueId)}${cell.market !== cell.sellMarket ? ` · ${cell.sellMarket}` : ''}`} value={cell.sellCost == null ? '—' : `${fmtBps(cell.sellCost)} bps`} />
                            <div style={{ color: C.text3, marginTop: 4 }}>{split ? 'Two venues: the cheapest for each side.' : 'One venue is cheapest on both sides.'} The chain's figure is their {d.unit === 'round' ? 'sum' : 'average'}.</div>
                          </>}
                      </CostCard>
                    );
                    return (
                      <td key={s} style={{ padding: 0, borderLeft: `1px solid ${C.line3}` }}>
                        <button type="button" onClick={() => d.set('size', s)}
                          aria-label={`${d.chainName(c)} ${sizeLabel(s)}: ${fmtBps(cell.cost)} bps, rank ${cell.rank}`}
                          onMouseEnter={(e) => showTip(e, [], card)} onMouseLeave={() => setTip(null)} onFocus={(e) => showTip(e, [], card)} onBlur={() => setTip(null)}
                          style={{ display: 'block', width: '100%', height: CHAIN_CELL_H, padding: '5px 10px', textAlign: 'right', cursor: 'pointer', background: cellBg(cell, s) }}>
                          <div style={{ fontSize: 13, fontWeight: 600, color: C.textStrong }}>{fmtBps(cell.cost)}</div>
                          <div style={{ fontSize: 9, color: C.text3, marginTop: 2, whiteSpace: 'nowrap', minHeight: 11 }}>
                            {cell.total != null && <span title="snapshots in which the chain filled this size / snapshots in the window">{cell.filled}/{cell.total}{cell.deltaBest ? ' · ' : ''}</span>}
                            {cell.deltaBest ? <span style={{ color: C.red, fontWeight: 600 }}>+{fmtBps(cell.deltaBest)}</span> : null}
                          </div>
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <NextUpdate />
      </Panel>

      {/* ── 2. venue × size, grouped by chain, plain ── */}
      <Panel>
        <SectionHead title="By Venue" right={
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Select label="GROUP BY" value={groupBy} options={[{ value: 'chain', label: 'Chain' }, { value: 'type', label: 'Type' }]} onChange={(v) => setGroupBy(v as 'chain' | 'type')} />
            <MoreInfo label="About the venue overview">
              <div style={{ color: C.text }}>{product.label} · {selText} · {agg ? `${STAT_LABEL[stat].toLowerCase()} over ${venueWin ? `${venueWin.ticks} snapshots` : 'the span'}` : snapTick ? `snapshot ${fmtTick(snapTick.tickTs)} UTC` : 'no snapshot'}</div>
              <div>Each cell is that venue's cost in bps at that size: the average of its buy and sell cost, gas included, and only when both sides fill the full size. The small figure under it is how far it is above the cheapest venue in that column; a dash means no value. In each size column the cheapest venue is green and the most expensive is red; the rest have no fill. Hover a cell for the two sides, or for why it is blank.</div>
              <div>The slider under the table moves through the span one snapshot at a time ({d.range ? 'the selected date range' : 'the last 24 hours'}). It also sets the snapshot Cost Against Size shows.</div>
              <div>Aggregate replaces the slider's moment with one figure per cell over the whole span: the median (needs the venue to have filled the size in at least half the snapshots), the best (lowest) or the worst (highest). The hover text says how many snapshots the venue filled that size in.</div>
              <div>Venues are grouped by chain or by type (AMM, propAMM, aggregator), cheapest first inside a group at the selected size. An aggregator row is what you get by sending the size to that router; hover its name for where the buy route went at the selected size. These are quotes, not fills.</div>
            </MoreInfo>
          </span>} />
        <div style={{ overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 920, fontSize: 11 }}>
            <thead>
              <tr>
                <th style={{ textAlign: 'left', padding: '8px 12px', fontSize: 9, letterSpacing: '.08em', color: C.faint2, fontWeight: 400 }}>VENUE</th>
                {d.sizes.map((s) => (
                  <th key={s} style={{ textAlign: 'right', padding: '8px 10px', fontSize: 10, color: C.text3, fontWeight: 500 }}>{sizeLabel(s)}</th>
                ))}
              </tr>
            </thead>
            {vtable.groups.map(({ key, label: groupLabel, chain, rows }) => (
              <tbody key={key}>
                <tr style={{ borderTop: `1px solid ${C.line}` }}>
                  <th colSpan={d.sizes.length + 1} scope="rowgroup" style={{ textAlign: 'left', padding: '9px 12px 7px', fontSize: 11, fontWeight: 600, color: C.text }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>{chain && <ChainLogo chain={chain} name={groupLabel} color={chainColor(chain, d.theme)} size={16} />}{groupLabel}</span>
                  </th>
                </tr>
                {rows.map(({ v, market, cells }) => {
                  const route = routeOf(v.venueId, market);
                  return (
                    <tr key={v.key} style={{ borderTop: `1px solid ${C.line2}` }}>
                      <td style={{ padding: chain ? '7px 12px 7px 36px' : '7px 12px', whiteSpace: 'nowrap' }}>
                        {/* by type, the chain is no longer in the group header: its logo leads the row */}
                        <div title={route?.full} style={{ display: 'flex', alignItems: 'center', gap: 8, color: C.text }}>
                          {!chain && <ChainLogo chain={v.chain} name={d.chainName(v.chain)} color={chainColor(v.chain, d.theme)} size={16} />}{v.name}
                        </div>
                      </td>
                      {d.sizes.map((s) => {
                        const cell = cells.get(s)!;
                        const label = `${v.name} on ${d.chainName(v.chain)}, ${sizeLabel(s)}`;
                        const colBest = vtable.best.get(s);
                        const delta = cell.cost != null && colBest != null ? cell.cost - colBest : null;
                        const colWorst = vtable.worst.get(s);
                        // only the two ends are filled; a column whose venues all cost the same has no worst
                        const fill = cell.cost == null || colBest == null ? 'transparent' : cell.cost === colBest ? 'var(--best-bg)' : cell.cost === colWorst ? 'var(--worst-bg)' : 'transparent';
                        const sides = `buy ${cell.buy == null ? '–' : fmtBps(cell.buy)} · sell ${cell.sell == null ? '–' : fmtBps(cell.sell)} bps${cell.gas != null ? ` · gas ${fmtBps(cell.gas)} bps (included)` : ''}`;
                        const lines = cell.cost == null
                          ? [cell.reason ?? 'no value', ...(cell.buy != null || cell.sell != null ? [sides] : [])]
                          : [sides, ...(delta != null ? [delta > 0 ? `+${fmtBps(delta)} bps from the cheapest venue at this size` : 'the cheapest venue at this size'] : []), ...(cell.total != null ? [`${STAT_LABEL[stat].toLowerCase()} over the span · filled in ${cell.filled} of ${cell.total} snapshots`] : [])];
                        // a priced cell gets the same card as the Chain Overview, plus its two sides
                        const card = cell.cost == null ? undefined : (
                          <CostCard title={`${v.name} • ${sizeLabel(s)}`} cost={cell.cost} gas={cell.gas} delta={delta} bestText="Cheapest venue at this size">
                            <div style={{ color: C.text3 }}>{market} on {d.chainName(v.chain)}</div>
                            <TipRow label="Buy" value={cell.buy == null ? '—' : `${fmtBps(cell.buy)} bps`} />
                            <TipRow label="Sell" value={cell.sell == null ? '—' : `${fmtBps(cell.sell)} bps`} />
                            {cell.total != null && <div style={{ color: C.text3, marginTop: 6 }}>{STAT_LABEL[stat]} over the span · filled in {cell.filled} of {cell.total}</div>}
                          </CostCard>
                        );
                        const tipIn = (e: React.MouseEvent | React.FocusEvent) => (card ? showTip(e, [], card) : showTip(e, lines));
                        return (
                          <td key={s} tabIndex={0} aria-label={`${label}: ${cell.cost == null ? `empty — ${lines[0]}` : `${fmtBps(cell.cost)} bps`}`}
                            onMouseEnter={tipIn} onMouseLeave={() => setTip(null)} onFocus={tipIn} onBlur={() => setTip(null)}
                            style={{ padding: '7px 10px', textAlign: 'right', borderLeft: `1px solid ${C.line3}`, whiteSpace: 'nowrap', background: fill }}>
                            {cell.cost == null
                              ? <div style={{ fontSize: 13, color: C.faint2 }}>–</div>
                              : <div style={{ fontSize: 13, fontWeight: 600, color: C.textStrong }}>{fmtBps(cell.cost)}</div>}
                            {/* distance from the column's cheapest venue; the cheapest itself has none */}
                            <div style={{ fontSize: 9, color: C.text3, marginTop: 2, minHeight: 11 }}>{delta != null && delta > 0 ? `+${fmtBps(delta)}` : ''}</div>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            ))}
            {!vtable.groups.length && <tbody><tr><td colSpan={d.sizes.length + 1} style={{ padding: 20, color: C.faint }}>{shown.length ? `no selected venue has a value for ${product.label} at this moment` : `no venue selected for ${product.label}`}</td></tr></tbody>}
          </table>
        </div>
        {/* the slider: one stop per snapshot in the span; Aggregate takes its place */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', padding: '10px 12px', borderTop: `1px solid ${C.line}`, fontSize: 11, color: C.text2 }}>
          <span style={{ flex: 'none', minWidth: 150, color: agg ? C.faint : C.text, fontWeight: 600 }}>
            {stopTs == null ? 'no snapshot in this span' : `${fmtTick(stopTs)} ${TZ}`}
            {!agg && stopTs != null && stopTs === lastStop && <span style={{ color: C.text3, fontWeight: 400 }}> · {d.range ? 'last in range' : 'latest'}</span>}
          </span>
          <div style={{ flex: '1 1 260px', minWidth: 0, opacity: agg ? 0.4 : 1 }}>
            <input type="range" aria-label="snapshot shown in the venue overview" min={0} max={Math.max(0, ticks.length - 1)} step={1} value={stopIdx}
              disabled={agg || ticks.length < 2} onChange={(e) => setPos(ticks[Number(e.target.value)]?.tickTs ?? null)}
              style={{ display: 'block', width: '100%', margin: 0, accentColor: 'var(--accent)' }} />
            <SliderScale stops={ticks.map((t) => t.tickTs)} />
          </div>
          <span style={{ flex: 'none', fontSize: 10, color: C.text3 }}>{ticks.length} snapshot{ticks.length === 1 ? '' : 's'}</span>
          <label style={{ flex: 'none', display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <input type="checkbox" checked={agg} onChange={(e) => setAgg(e.target.checked)} style={{ accentColor: 'var(--accent)' }} />
            Aggregate
          </label>
          <select aria-label="how to aggregate over the span" value={stat} disabled={!agg} onChange={(e) => setStat(e.target.value as WindowStat)}
            style={{ font: 'inherit', fontSize: 11, color: 'var(--text)', background: 'var(--panel)', border: '1px solid var(--pill-border)', borderRadius: 4, padding: '3px 6px', opacity: agg ? 1 : 0.5 }}>
            {(['median', 'best', 'worst'] as const).map((k) => <option key={k} value={k}>{STAT_LABEL[k]}</option>)}
          </select>
        </div>
        <NextUpdate />
      </Panel>

      {/* ── 3. cost through time, per venue ── */}
      <Panel>
        <SectionHead title="Cost Through Time" right={
          <MoreInfo label="About cost through time">
            <div>{d.range ? 'Covers the selected date range.' : 'Covers the last 24 hours.'} The marker is the snapshot the Venue Overview's slider is on.</div>
            <div>One line per venue at {sizeLabel(size)}, one point per snapshot: the venue's cost (average of buy and sell, gas included).</div>
            <div>Solid = AMM, dashed = propAMM, dotted = aggregator.</div>
            <div>A gap means the venue did not fill {sizeLabel(size)} at that snapshot.</div>
          </MoreInfo>} />
        <div style={{ padding: '12px 0 6px' }}>
          <LineChart series={timeSeries} xScale="time" focus height={460}
            markX={!agg && stopTs !== lastStop ? stopTs : null}
            xTicks={histTo != null && histFrom != null ? agoTicks(histFrom, histTo) : undefined}
            xFmt={xLabel} xTitle={() => tipHead(size)} xSub={(x) => `${!d.range ? `${agoLabel((histTo ?? x) - x, longAxis)} · ` : ''}snapshot ${fmtTick(x)} ${TZ}`}
            empty={histErr ? `history unavailable — ${histErr}` : !hist ? 'loading…' : shown.length ? 'no selected venue fills this size in the range' : 'no venue selected'} />
        </div>
        <NextUpdate />
      </Panel>

      {/* ── 4. cost against size, per venue ── */}
      <Panel>
        <SectionHead title="Cost Against Size" right={
          <MoreInfo label="About cost against size">
            <div>One line per venue at the snapshot being shown{snapTick ? ` (${fmtTick(snapTick.tickTs)} ${TZ})` : ''}. The size axis is logarithmic.</div>
            <div>A line stops where the venue no longer fills the full size — the gap is real, not interpolated.</div>
          </MoreInfo>} />
        <div style={{ padding: '12px 0 6px' }}>
          <LineChart series={sizeSeries} xScale="log" xTicks={d.sizes} focus height={460} xFmt={sizeLabel} xTitle={(x) => tipHead(x)}
            empty={shown.length ? 'no selected venue fills any size at this snapshot' : 'no venue selected'} />
        </div>
        <NextUpdate />
      </Panel>

      <BenchmarkSections product={product} span={span} k={k} />

      {tip && (
        <div role="tooltip" style={{
          position: 'fixed', left: Math.max(158, Math.min(tip.x, window.innerWidth - 166)), transform: 'translateX(-50%)',
          top: tip.y, width: 'max-content', maxWidth: 300, zIndex: 90, pointerEvents: 'none',
          background: C.panel, border: `1px solid ${C.line}`, borderRadius: 6, padding: '12px 14px', fontSize: 13, lineHeight: 1.55,
          color: C.text2, boxShadow: '0 6px 24px rgba(0,0,0,0.18)',
        }}>
          {tip.body}
          {tip.lines.map((l, i) => <div key={i} style={{ color: i === tip.lines.length - 1 && tip.lines.length > 1 ? C.faint : C.text2 }}>{l}</div>)}
        </div>
      )}
    </div>
  );
}
