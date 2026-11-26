import { useEffect, useMemo, useState } from 'react';
import {
  chainMatrix, competitionPercentile, rankOf,
  type ChainCell, type ChainMatrix, type HistoryResponse, type MatrixResponse, type VenueCell,
} from '@shared';
import { useDashboard, ARB_CHAINS, VIEW_LABEL, type ViewMode } from '../store';
import { C, KIND_LABEL, chainColor, rankShade } from '../theme';
import { Panel, SectionHead, MoreInfo, ChainLogo, MultiSelect, Select, PAGE_PAD } from '../components/ui';
import { LineChart, type ChartSeries } from '../components/LineChart';
import { fetchHistory, fetchMatrix } from '../lib/api';
import { fmtBps, fmtHm, fmtTick, sizeLabel } from '../lib/format';

/**
 * The whole dashboard, one long page under one filter bar:
 *
 *   1. CHAIN OVERVIEW — chain × size matrix, at the last snapshot or as the median
 *      of a rolling window (the View).
 *   2. COST THROUGH TIME — one line per venue at the selected size.
 *   3. COST AGAINST SIZE — one line per venue at the last snapshot.
 *   4. VENUES — the table behind it all, with why a venue has no number.
 *
 * Lines are coloured by CHAIN; propAMMs are dashed; the legend sits beside the
 * plot and the hover readout names every line, so two venues of one chain are
 * never told apart by colour alone.
 */

const DAY = 86_400_000;
const VIEWS: ViewMode[] = ['last', '24h', '7d'];
const KIND_DASH: Record<string, string | undefined> = { propamm: '6 4', clob: '2 3', vault: '8 3 2 3' };

/** buy cost against sell cost on one shared axis: ▲ buy, ○ sell, the bar between. */
function BuySell({ c, lo, hi }: { c: VenueCell; lo: number; hi: number }) {
  if (c.buyCost == null && c.sellCost == null) return <span style={{ color: C.faint2 }}>–</span>;
  const W = 150;
  const x = (v: number) => 6 + ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo || 1)) * (W - 12);
  const zero = lo < 0 && hi > 0 ? x(0) : null;
  return (
    <svg width={W} height={16} role="img" aria-label={`buy ${c.buyCost == null ? 'none' : fmtBps(c.buyCost)} bps, sell ${c.sellCost == null ? 'none' : fmtBps(c.sellCost)} bps`}>
      <line x1={6} x2={W - 6} y1={8} y2={8} stroke="var(--border-soft)" />
      {zero != null && <line x1={zero} x2={zero} y1={2} y2={14} stroke="var(--border)" />}
      {c.buyCost != null && c.sellCost != null && <line x1={x(c.buyCost)} x2={x(c.sellCost)} y1={8} y2={8} stroke="var(--dim2)" strokeWidth={2} />}
      {c.sellCost != null && <circle cx={x(c.sellCost)} cy={8} r={3.5} fill="var(--panel)" stroke="var(--text2)" strokeWidth={1.5} />}
      {c.buyCost != null && <path d={`M${x(c.buyCost) - 4},12 L${x(c.buyCost) + 4},12 L${x(c.buyCost)},4 Z`} fill="var(--text2)" />}
    </svg>
  );
}

export function DashboardTab() {
  const d = useDashboard();
  const product = d.productObj;
  const size = d.sizes.includes(d.size) ? d.size : d.sizes[0] ?? d.size;
  const tick = d.latest?.tick ?? null;
  const tickTs = tick?.tickTs;
  const [tip, setTip] = useState<{ x: number; y: number; lines: string[] } | null>(null);
  // fixed-position: the venue table scrolls sideways and would clip an anchored popover
  const [legend, setLegend] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!legend) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setLegend(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [legend]);
  const [windowed, setWindowed] = useState<MatrixResponse | null>(null);
  const [hist, setHist] = useState<HistoryResponse | null>(null);
  const [histErr, setHistErr] = useState<string | null>(null);

  // ── data ──
  const productCells = useMemo(() => d.cells.filter((c) => product.markets.includes(c.market)), [d.cells, product]);
  // the chains shown, and the venues of this pair on them — the Venues dropdown,
  // the chart lines, and (with the selection applied) every number on the page
  const selChains = useMemo(() => d.chainIds.filter((c) => !d.chainOff[c]), [d.chainIds, d.chainOff]);
  const venueKeys = useMemo(() => {
    const seen = new Map<string, VenueCell>();
    for (const c of productCells) if (selChains.includes(c.chain) && !seen.has(`${c.venueId}|${c.market}`)) seen.set(`${c.venueId}|${c.market}`, c);
    return [...seen.entries()]
      .map(([key, c]) => ({ key, venueId: c.venueId, chain: c.chain, kindOf: c.venueKind, label: `${d.venuesById[c.venueId]?.name ?? c.venueId} · ${d.chainName(c.chain).split(' ')[0]}` }))
      .sort((a, b) => d.chainIds.indexOf(a.chain) - d.chainIds.indexOf(b.chain) || a.label.localeCompare(b.label));
  }, [productCells, selChains, d.venuesById, d.chainName, d.chainIds]);
  const shown = useMemo(() => venueKeys.filter((v) => !d.venueOff[v.venueId]), [venueKeys, d.venueOff]);
  const activeCells = useMemo(() => productCells.filter((c) => selChains.includes(c.chain) && !d.venueOff[c.venueId]), [productCells, selChains, d.venueOff]);
  // quick picks: one per venue class present, only when there is more than one
  const quick = useMemo(() => {
    const kinds = [...new Set(venueKeys.map((v) => v.kindOf))];
    return kinds.length < 2 ? [] : kinds.map((k) => ({ label: `All ${KIND_LABEL[k] ?? k}s`, values: [...new Set(venueKeys.filter((v) => v.kindOf === k).map((v) => v.venueId))] }));
  }, [venueKeys]);

  // windowed matrix (24h / 7d median) — computed by the server over stored
  // ticks, for the same venue and chain selection
  const venueSel = [...new Set(shown.map((v) => v.venueId))].sort().join(',');
  const chainSel = selChains.join(',');
  useEffect(() => {
    if (d.view === 'last' || tickTs == null) { setWindowed(null); return; }
    let live = true;
    setWindowed(null);
    fetchMatrix(product.id, d.view, venueSel ? venueSel.split(',') : [], chainSel ? chainSel.split(',') : [])
      .then((m) => { if (live) setWindowed(m); }).catch(() => undefined);
    return () => { live = false; };
  }, [d.view, product.id, venueSel, chainSel, tickTs]);

  const lastMatrix = useMemo(
    () => chainMatrix(activeCells, d.latest?.chains ?? [], selChains, d.sizes),
    [activeCells, d.latest, selChains, d.sizes],
  );
  const matrix: ChainMatrix | null = d.view === 'last' ? lastMatrix : windowed?.matrix ?? null;
  /** a chain whose venues are all switched off is empty by choice, not by the market. */
  const deselected = (chain: string): boolean => productCells.some((c) => c.chain === chain) && !activeCells.some((c) => c.chain === chain);

  // per-venue history at the selected size; the range follows the View
  const days = d.view === '7d' ? 7 : 1;
  useEffect(() => {
    if (tickTs == null) return;
    let live = true;
    fetchHistory(product.id, size, tickTs - days * DAY, tickTs)
      .then((h) => { if (live) { setHist(h); setHistErr(null); } })
      .catch((e) => { if (live) setHistErr((e as Error).message); });
    return () => { live = false; };
  }, [product.id, size, days, tickTs]);

  const timeSeries: ChartSeries[] = useMemo(() => shown.map((v) => ({
    id: v.key, label: v.label, color: chainColor(v.chain, d.theme), dash: KIND_DASH[v.kindOf],
    points: (hist?.points ?? []).map((p) => ({ x: p.tickTs, y: p.venues[v.key] ?? null })),
  })), [shown, hist, d.theme]);

  const sizeSeries: ChartSeries[] = useMemo(() => shown.map((v) => ({
    id: v.key, label: v.label, color: chainColor(v.chain, d.theme), dash: KIND_DASH[v.kindOf],
    points: d.sizes.map((s) => ({ x: s, y: productCells.find((c) => `${c.venueId}|${c.market}` === v.key && c.sizeUsd === s)?.cellCost ?? null })),
  })), [shown, productCells, d.sizes, d.theme]);

  // venue table at the last snapshot, selected size
  const rows = useMemo(() => {
    // a venue with no price on either side has nothing to show in this table
    const here = activeCells.filter((c) => c.sizeUsd === size && (c.buyCost != null || c.sellCost != null));
    const filled = here.filter((c) => c.cellCost != null).map((c) => c.cellCost!);
    return here
      .map((c) => ({
        c,
        rank: c.cellCost == null ? null : rankOf(c.cellCost, filled),
        pct: c.cellCost == null ? null : competitionPercentile(c.cellCost, here.filter((o) => o !== c && o.cellCost != null).map((o) => o.cellCost!)),
      }))
      .sort((a, b) => (a.c.cellCost ?? Infinity) - (b.c.cellCost ?? Infinity) || a.c.venueId.localeCompare(b.c.venueId));
  }, [activeCells, size]);
  const ranked = rows.filter((r) => r.rank != null).length;
  // shared buy/sell axis, capped at 4× the upper quartile so one far-off venue
  // does not flatten the rest (its markers pin to the edge; the numbers stand).
  const [lo, hi] = useMemo(() => {
    const vals = rows.flatMap((r) => [r.c.buyCost, r.c.sellCost]).filter((v): v is number => v != null).sort((a, b) => a - b);
    if (!vals.length) return [0, 1];
    const cap = Math.max(vals[Math.floor((vals.length - 1) * 0.75)] * 4, 5);
    return [Math.min(0, vals[0]), Math.min(vals[vals.length - 1], cap)];
  }, [rows]);

  if (!d.meta) {
    return <div style={{ padding: 40, fontSize: 11, color: d.error ? C.red : C.faint }}>{d.error ? `Cannot reach the API — ${d.error}` : 'loading…'}</div>;
  }

  /** shade by rank inside one size column (lower cost is better). */
  const cellBg = (cell: ChainCell, s: number): string => {
    if (cell.rank == null || !matrix) return 'transparent';
    return rankShade(cell.rank, selChains.filter((c) => matrix[c]?.[s]?.rank != null).length);
  };
  const showTip = (e: React.MouseEvent | React.FocusEvent, lines: string[]) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setTip({ x: r.left + r.width / 2, y: r.bottom + 6, lines });
  };

  const span = hist?.points.length ? hist.points[hist.points.length - 1].tickTs - hist.points[0].tickTs : 0;
  const selText = shown.length === venueKeys.length ? 'all venues' : `${shown.length} of ${venueKeys.length} venues selected`;
  const viewNote = d.view === 'last'
    ? (tick ? `snapshot ${fmtTick(tick.tickTs)} UTC` : 'no snapshot yet')
    : windowed ? `median of ${windowed.ticks} snapshot${windowed.ticks === 1 ? '' : 's'} · ${fmtTick(windowed.from)} → ${fmtTick(windowed.to)} UTC` : 'loading…';
  const th = { textAlign: 'left' as const, padding: '7px 10px', fontSize: 9, letterSpacing: '.08em', color: C.faint2, fontWeight: 400, whiteSpace: 'nowrap' as const };
  const td = { padding: '7px 10px', whiteSpace: 'nowrap' as const };
  const num = { ...td, textAlign: 'right' as const };

  return (
    <div style={{ padding: `14px ${PAGE_PAD}px 0`, display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* ── the one filter bar ── */}
      <Panel style={{ padding: '9px 12px', position: 'sticky', top: 42, zIndex: 40, background: 'var(--filter-bg)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <Select label="PAIR" value={product.id} options={d.products.map((p) => ({ value: p.id, label: p.label }))} onChange={(v) => d.set('product', v)} />
          <Select label="VIEW" value={d.view} options={VIEWS.map((v) => ({ value: v, label: VIEW_LABEL[v] }))} onChange={(v) => d.set('view', v as ViewMode)} />
          <Select label="SIZE" value={String(size)} options={d.sizes.map((s) => ({ value: String(s), label: sizeLabel(s) }))} onChange={(v) => d.set('size', Number(v))} />
          <MultiSelect label="CHAINS" options={d.chainIds.map((c) => ({ value: c, label: d.chainName(c), color: chainColor(c, d.theme) }))}
            isOn={(c) => !d.chainOff[c]} onToggle={d.toggleChain} onSetAll={d.setChains} />
          <MultiSelect label="VENUES" options={venueKeys.map((v) => ({ value: v.venueId, label: v.label, color: chainColor(v.chain, d.theme) }))}
            isOn={(v) => !d.venueOff[v]} onToggle={d.toggleVenue} onSetAll={d.setVenues} quick={quick} />
        </div>
      </Panel>

      {/* ── 1. chain cost matrix ── */}
      <Panel>
        <SectionHead title="Chain Overview" right={
          <MoreInfo label="About the chain overview">
            <div style={{ color: C.text }}>{product.label} · best venue per chain, {selText} · {viewNote}</div>
            <div>Each cell is the chain's best venue cost in bps from the CEX reference mid, gas included; under it, the distance from the best chain in the column; beside it, the rank (#). Lower is better.</div>
            {d.view !== 'last' && <div>Median views take each snapshot's best-venue cost and show the middle one; n/N is how many of the window's snapshots the chain filled that size in — under half and the cell stays empty.</div>}
            <div>Colour is by rank inside a column: best green, worst red, the middle neutral. An empty cell has no value — hover it for the reason.</div>
          </MoreInfo>} />
        <div style={{ overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 1040, fontSize: 11 }}>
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
                          style={{ padding: '6px 10px', borderLeft: `1px solid ${C.line3}`, height: 46 }} />
                      );
                    }
                    const v = cell.venueId ? d.venuesById[cell.venueId] : undefined;
                    const lines = [
                      cell.venueId ? `best venue: ${v?.name ?? cell.venueId} · ${cell.market}` : `median of the best venue over ${cell.filled} of ${cell.total} snapshots`,
                      `${fmtBps(cell.cost)} bps incl. ${cell.gasBps == null ? '?' : fmtBps(cell.gasBps)} bps gas · rank #${cell.rank} · ${cell.deltaBest ? `+${fmtBps(cell.deltaBest)} bps from the best chain` : 'the best chain at this size'}`,
                      'click to chart this size below',
                    ];
                    return (
                      <td key={s} style={{ padding: 0, borderLeft: `1px solid ${C.line3}` }}>
                        <button type="button" onClick={() => d.set('size', s)}
                          aria-label={`${d.chainName(c)} ${sizeLabel(s)}: ${fmtBps(cell.cost)} bps, rank ${cell.rank}`}
                          onMouseEnter={(e) => showTip(e, lines)} onMouseLeave={() => setTip(null)} onFocus={(e) => showTip(e, lines)} onBlur={() => setTip(null)}
                          style={{ display: 'block', width: '100%', height: 46, padding: '5px 10px', textAlign: 'right', cursor: 'pointer', background: cellBg(cell, s) }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 6 }}>
                            <span style={{ fontSize: 9, color: C.text3, border: `1px solid ${C.line}`, borderRadius: 3, padding: '0 3px' }}>#{cell.rank}</span>
                            <span style={{ fontSize: 13, fontWeight: 600, color: C.textStrong }}>{fmtBps(cell.cost)}</span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, fontSize: 9, color: C.text3, marginTop: 2, whiteSpace: 'nowrap' }}>
                            <span />
                            <span title={cell.total != null ? 'snapshots in which the chain filled this size / snapshots in the window' : undefined}>
                              {cell.total != null ? `${cell.filled}/${cell.total} · ` : ''}{cell.deltaBest ? `+${fmtBps(cell.deltaBest)}` : 'best'}
                            </span>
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
      </Panel>

      {/* ── 2. cost through time, per venue ── */}
      <Panel>
        <SectionHead title="Cost Through Time" right={
          <MoreInfo label="About cost through time">
            <div>One line per venue at {sizeLabel(size)}, one point per snapshot: the venue's cost (average of buy and sell, gas included).</div>
            <div>Solid = AMM, dashed = propAMM.</div>
            <div>A gap means the venue did not fill {sizeLabel(size)} at that snapshot.</div>
          </MoreInfo>} />
        <div style={{ padding: '12px 0 6px' }}>
          <LineChart series={timeSeries} xScale="time" focus height={320}
            xFmt={(x) => (span > 2 * DAY ? fmtTick(x).slice(0, -6) : fmtHm(x))} xTitle={(x) => `snapshot ${fmtTick(x)} UTC`}
            empty={histErr ? `history unavailable — ${histErr}` : !hist ? 'loading…' : shown.length ? 'no selected venue fills this size in the range' : 'no venue selected'} />
        </div>
      </Panel>

      {/* ── 3. cost against size, per venue ── */}
      <Panel>
        <SectionHead title="Cost Against Size" right={
          <MoreInfo label="About cost against size">
            <div>One line per venue at the last snapshot. The size axis is logarithmic.</div>
            <div>A line stops where the venue no longer fills the full size — the gap is real, not interpolated.</div>
          </MoreInfo>} />
        <div style={{ padding: '12px 0 6px' }}>
          <LineChart series={sizeSeries} xScale="log" xTicks={d.sizes} focus height={340} xFmt={sizeLabel} xTitle={(x) => `size ${sizeLabel(x)}`}
            empty={shown.length ? 'no selected venue fills any size at this snapshot' : 'no venue selected'} />
        </div>
      </Panel>

      {/* ── 4. the venues behind it ── */}
      <Panel>
        <SectionHead title="Venues" right={
          <MoreInfo label="About the venue table">
            <div>Buy, sell and cost include gas (GAS is the part that is gas).</div>
            <div>Cost = (buy + sell) / 2 — half the round-trip spread — only when both sides fill the full size.</div>
            <div>The logo is the venue's chain. PCTL is the share of the OTHER venues listed that are worse.</div>
          </MoreInfo>} />
        <div style={{ overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 900, fontSize: 11 }}>
            <thead>
              <tr>
                <th style={{ ...th, textAlign: 'right' }}>RANK</th><th style={th}>VENUE</th><th style={th}>CLASS</th><th style={th}>PAIR</th>
                <th style={{ ...th, textAlign: 'right' }}>BUY</th><th style={{ ...th, textAlign: 'right' }}>SELL</th><th style={{ ...th, textAlign: 'right' }}>GAS</th><th style={{ ...th, textAlign: 'right' }}>COST</th>
                <th style={th}>
                  BUY vs SELL{' '}
                  <button type="button" aria-label="what the buy vs sell markers mean" aria-expanded={!!legend}
                    onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setLegend(legend ? null : { x: r.left, y: r.bottom + 6 }); }}
                    style={{ fontSize: 11, color: legend ? C.text : C.text3, cursor: 'pointer', padding: '0 3px', verticalAlign: 'middle' }}>ⓘ</button>
                </th><th style={{ ...th, textAlign: 'right' }}>PCTL</th><th style={th}>STATUS</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ c, rank, pct }) => (
                <tr key={`${c.venueId}|${c.market}`} style={{ borderTop: `1px solid ${C.line2}` }}>
                  <td style={{ ...num, color: C.text3 }}>{rank == null ? '' : `#${rank}`}</td>
                  <td style={{ ...td, color: C.text }} title={d.chainName(c.chain)}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <ChainLogo chain={c.chain} name={d.chainName(c.chain)} color={chainColor(c.chain, d.theme)} size={16} />
                      {d.venuesById[c.venueId]?.name ?? c.venueId}<span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}> on {d.chainName(c.chain)}</span>
                    </span>
                  </td>
                  <td style={{ ...td, color: C.text3 }}>{KIND_LABEL[c.venueKind] ?? c.venueKind}</td>
                  <td style={{ ...td, color: C.text3 }}>{c.market}</td>
                  <td style={num}>{c.buyCost == null ? '' : fmtBps(c.buyCost)}</td>
                  <td style={num}>{c.sellCost == null ? '' : fmtBps(c.sellCost)}</td>
                  <td style={{ ...num, color: C.text3 }}>{c.gasBps == null ? '' : fmtBps(c.gasBps)}</td>
                  <td style={{ ...num, fontWeight: 600, color: C.textStrong, background: rank == null ? 'transparent' : rankShade(rank, ranked) }}>{c.cellCost == null ? '' : fmtBps(c.cellCost)}</td>
                  <td style={td}><BuySell c={c} lo={lo} hi={hi} /></td>
                  <td style={{ ...num, color: C.text3 }}>{pct == null ? '' : `P${Math.round(pct)}`}</td>
                  <td style={{ ...td, whiteSpace: 'normal', minWidth: 220, color: c.status === 'ok' ? C.green : C.amber, fontSize: 10 }}>
                    {c.status === 'ok' ? '✓ ok' : <>⚠ {c.status.replace(/_/g, ' ')}<span style={{ color: C.text3 }}> — {c.reason}</span></>}
                  </td>
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={11} style={{ ...td, color: C.faint, padding: 20 }}>no venue quotes {product.label} at the last snapshot</td></tr>}
            </tbody>
          </table>
        </div>
      </Panel>

      {legend && (
        <>
          <div onClick={() => setLegend(null)} style={{ position: 'fixed', inset: 0, zIndex: 60 }} />
          <div role="dialog" aria-label="Buy vs sell legend" style={{
            position: 'fixed', left: Math.max(8, Math.min(legend.x, window.innerWidth - 228)), top: legend.y, width: 220, zIndex: 61,
            background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: '10px 12px', boxShadow: '0 8px 30px rgba(0,0,0,0.2)',
            fontSize: 10.5, color: C.text3, lineHeight: 1.7,
          }}>
            <div><span style={{ color: C.text }}>▲</span> buy cost</div>
            <div><span style={{ color: C.text }}>○</span> sell cost</div>          </div>
        </>
      )}
      {tip && (
        <div role="tooltip" style={{
          position: 'fixed', left: Math.max(8, Math.min(tip.x - 150, window.innerWidth - 316)), top: tip.y, width: 300, zIndex: 90, pointerEvents: 'none',
          background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: '8px 10px', fontSize: 10, lineHeight: 1.5,
          color: C.text2, boxShadow: '0 6px 24px rgba(0,0,0,0.18)',
        }}>
          {tip.lines.map((l, i) => <div key={i} style={{ color: i === tip.lines.length - 1 && tip.lines.length > 1 ? C.faint : C.text2 }}>{l}</div>)}
        </div>
      )}
    </div>
  );
}
