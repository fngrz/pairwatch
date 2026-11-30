import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { C } from '../theme';
import { ChainLogo } from './ui';

/**
 * One-axis SVG line chart shared by the Cell view (cost through time) and
 * Explore (cost against size, log x). Each point is one stored value — the
 * chart never interpolates across a null (a tick/size with no fill is a GAP).
 *
 * The legend to the right of the plot names only what the
 * encodings mean — one entry per chain × venue type present (colour = chain,
 * line style = type; user decision 2026-11-30), never one per series. The
 * individual series are named by the hover readout — every series with its
 * line style, chain mark and exact value at the hovered x. The line nearest
 * the pointer is singled out (the others dim, its row is marked), so identity
 * is never colour alone.
 */

export interface ChartSeries {
  id: string;
  label: string;
  color: string;
  /** the series' chain: its logo is drawn before the name in the legend and
   *  the hover readout, where `name` (the venue alone) replaces `label`. */
  chain?: { id: string; name: string };
  name?: string;
  /** SVG stroke-dasharray — line TYPE carries the venue class. */
  dash?: string;
  /** the venue class in words ("AMM"), for the legend. */
  kind?: string;
  /** where that class sorts inside a chain's legend entry (lower first). */
  kindRank?: number;
  points: { x: number; y: number | null }[];
}

interface Props {
  series: ChartSeries[];
  xScale: 'time' | 'log';
  xFmt: (x: number) => string;
  /** tooltip header for an x. */
  xTitle?: (x: number) => string;
  /** a moment to mark with a vertical rule (the pinned snapshot). */
  markX?: number | null;
  /** makes the plot a control: click or drag picks the nearest x. */
  onPick?: (x: number) => void;
  /** optional second, quieter line under the tooltip header (e.g. the snapshot's time). */
  xSub?: (x: number) => string;
  /** explicit x tick positions (log axis: the sizes). */
  xTicks?: number[];
  height?: number;
  /** cap the y domain so one far-off series cannot flatten the rest; clipped
   *  lines run off the top edge and the tooltip still shows the true value. */
  focus?: boolean;
  empty?: string;
}

const M = { l: 40, r: 14, t: 18, b: 28 };
const fmtY = (v: number): string => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)).replace('-', '−');

/** share of the way from the pack's best value to its worst that leaves the
 *  amber end short of full red — red is kept for outliers. */
const PACK_RED = 0.55;

/**
 * How a hover readout colours its values. One far-off venue must not set the
 * scale for the rest (2 → 50 bps is the trend; a 346 is a different story), so
 * the values are split by Tukey's fence — upper quartile + 1.5 × the
 * interquartile range: the PACK inside it spreads green → amber by distance
 * from the best, anything beyond is an OUTLIER (solid red, marked). Under five
 * values there is too little to call anything an outlier: the whole list
 * spreads green → red on a log scale instead.
 */
export function washScale(values: readonly number[]): (y: number) => { red: number; outlier: boolean } {
  const ys = [...values].sort((a, b) => a - b);
  const lo = ys[0] ?? 0, hi = ys[ys.length - 1] ?? 0;
  if (ys.length < 5) {
    return (y) => ({ red: hi > lo ? Math.log1p(y - lo) / Math.log1p(hi - lo) : 0, outlier: false });
  }
  const q = (p: number): number => {
    const k = (ys.length - 1) * p, f = Math.floor(k);
    return ys[f] + (ys[Math.min(f + 1, ys.length - 1)] - ys[f]) * (k - f);
  };
  const fence = q(0.75) + 1.5 * (q(0.75) - q(0.25));
  const packHi = ys.filter((y) => y <= fence).pop() ?? hi;
  return (y) => (y > fence
    ? { red: 1, outlier: true }
    : { red: packHi > lo ? ((y - lo) / (packHi - lo)) * PACK_RED : 0, outlier: false });
}

function niceTicks(lo: number, hi: number, n = 5): number[] {
  const span = hi - lo || 1;
  const raw = span / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  let step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  // whole-number gridlines whenever the range allows: the axis prints no decimals
  if (span >= 3) step = Math.max(1, Math.round(step));
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

export function LineChart({ series, xScale, xFmt, xTitle, xSub, markX, onPick, xTicks, height = 300, focus = false, empty = 'no data' }: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [w, setW] = useState(800);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [hot, setHot] = useState<string | null>(null);
  const dragging = useRef(false);
  // two charts share the page — a fixed clip id would resolve to the first one
  const clipId = useId();
  const hasData = series.some((s) => s.points.some((p) => p.y != null));
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
    // the wrapper node differs between the empty state and the plot
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasData]);

  const model = useMemo(() => {
    const xs = [...new Set(series.flatMap((s) => s.points.map((p) => p.x)))].sort((a, b) => a - b);
    const ys = series.flatMap((s) => s.points.map((p) => p.y)).filter((y): y is number => y != null);
    if (!xs.length || !ys.length) return null;
    const sorted = [...ys].sort((a, b) => a - b);
    let lo = Math.min(0, sorted[0]);
    let hi = sorted[sorted.length - 1];
    let clipped = false;
    if (focus) {
      // keep everything up to 4× the upper quartile; beyond that is "far off".
      const q3 = sorted[Math.floor((sorted.length - 1) * 0.75)];
      const cap = Math.max(q3 * 4, 5);
      if (hi > cap) { hi = cap; clipped = true; }
    }
    if (hi <= lo) hi = lo + 1;
    const pad = (hi - lo) * 0.06;
    hi += clipped ? 0 : pad;
    lo -= lo < 0 ? pad : 0;
    return { xs, lo, hi, clipped };
  }, [series, focus]);

  const pw = Math.max(60, w - M.l - M.r), ph = height - M.t - M.b;
  if (!model) {
    // same wrapper element as the plot below would mount a NEW node and strand
    // the ResizeObserver on the old one — so the width is re-read on the
    // series change instead (see the effect keyed on `!!model`).
    return <div ref={wrapRef} style={{ height, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, color: C.faint }}>{empty}</div>;
  }
  const { xs, lo, hi } = model;
  const x0 = xs[0], x1 = xs[xs.length - 1];
  const tx = (x: number): number => {
    if (x1 === x0) return M.l + pw / 2;
    const f = xScale === 'log' ? (Math.log(x) - Math.log(x0)) / (Math.log(x1) - Math.log(x0)) : (x - x0) / (x1 - x0);
    return M.l + f * pw;
  };
  const ty = (y: number): number => M.t + (1 - (y - lo) / (hi - lo)) * ph;
  const yTicks = niceTicks(lo, hi);
  const wholeY = yTicks.every((v) => Number.isInteger(v));
  const axisY = (v: number): string => (wholeY ? String(v).replace('-', '−') : fmtY(v));
  const ticksX = xTicks ?? (xs.length <= 8 ? xs : Array.from({ length: 6 }, (_, i) => xs[Math.round((i * (xs.length - 1)) / 5)]));

  // paths with gaps at nulls
  const paths = series.map((s) => {
    let d = '';
    let pen = false;
    const pts = [...s.points].sort((a, b) => a.x - b.x);
    for (const p of pts) {
      if (p.y == null) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${tx(p.x).toFixed(1)},${ty(p.y).toFixed(1)} `;
      pen = true;
    }
    const last = [...pts].reverse().find((p) => p.y != null);
    return { s, d, pts, last };
  });
  const showDots = xs.length <= 16;

  const nearest = (e: React.MouseEvent): number => {
    const rect = wrapRef.current!.getBoundingClientRect();
    const px = e.clientX - rect.left;
    let best = xs[0], bd = Infinity;
    for (const x of xs) { const dd = Math.abs(tx(x) - px); if (dd < bd) { bd = dd; best = x; } }
    return best;
  };
  const onMove = (e: React.MouseEvent) => {
    const x = nearest(e);
    setHoverX(x);
    // the line nearest the pointer at this x, if one is within reach
    const py = e.clientY - wrapRef.current!.getBoundingClientRect().top;
    let near: string | null = null, nd = 16;
    for (const s of series) {
      const y = s.points.find((p) => p.x === x)?.y;
      if (y == null) continue;
      const dd = Math.abs(Math.min(Math.max(ty(y), M.t), M.t + ph) - py);
      if (dd < nd) { nd = dd; near = s.id; }
    }
    setHot(near);
    if (dragging.current && onPick) onPick(x); // drag = scrub
  };
  const hoverRows = hoverX == null ? [] : series
    .map((s) => ({ s, y: s.points.find((p) => p.x === hoverX)?.y ?? null }))
    .sort((a, b) => (a.y ?? Infinity) - (b.y ?? Infinity));
  const tipScale = washScale(hoverRows.map((r) => r.y).filter((y): y is number => y != null));
  const tipLeft = hoverX == null ? 0 : tx(hoverX);
  // legend: chains in series order, each with the venue types it has
  const legend: { chain: NonNullable<ChartSeries['chain']>; color: string; kinds: { kind: string; dash?: string; rank: number }[] }[] = [];
  for (const s of series) {
    if (!s.chain || !s.kind) continue;
    let g = legend.find((l) => l.chain.id === s.chain!.id);
    if (!g) { g = { chain: s.chain, color: s.color, kinds: [] }; legend.push(g); }
    if (!g.kinds.some((k) => k.kind === s.kind)) g.kinds.push({ kind: s.kind, dash: s.dash, rank: s.kindRank ?? 0 });
  }
  for (const g of legend) g.kinds.sort((a, b) => a.rank - b.rank);

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start' }}>
      <div ref={wrapRef} style={{ position: 'relative', height, overflowX: 'clip', overflowY: 'visible', flex: '1 1 420px', minWidth: 0, cursor: onPick ? 'pointer' : 'default', userSelect: 'none' }} onMouseMove={onMove} onMouseLeave={() => { setHoverX(null); setHot(null); dragging.current = false; }}
        onMouseDown={onPick ? (e) => { dragging.current = true; onPick(nearest(e)); } : undefined} onMouseUp={() => { dragging.current = false; }}>
        <svg width={w} height={height} role="img" aria-label="line chart" style={{ display: 'block' }}>
          <defs><clipPath id={clipId}><rect x={M.l} y={M.t - 2} width={pw} height={ph + 4} /></clipPath></defs>
          {yTicks.map((v) => (
            <g key={v}>
              <line x1={M.l} x2={M.l + pw} y1={ty(v)} y2={ty(v)} stroke={v === 0 ? 'var(--border)' : 'var(--border-soft)'} />
              <text x={M.l - 6} y={ty(v) + 4} textAnchor="end" fontSize={11} fill="var(--dim)">{axisY(v)}</text>
            </g>
          ))}
          {ticksX.map((x) => (
            <text key={x} x={tx(x)} y={height - 8} textAnchor={x === x1 && x1 !== x0 ? 'end' : x === x0 && x1 !== x0 ? 'start' : 'middle'} fontSize={11} fill="var(--dim)">{xFmt(x)}</text>
          ))}
          <text x={M.l - 6} y={M.t - 4} textAnchor="end" fontSize={10} fill="var(--dim2)">bps</text>
          {model.clipped && <text x={M.l + 4} y={M.t + 9} fontSize={10} fill="var(--dim2)">↑ values above {fmtY(hi)} bps run off the top — hover for the number</text>}
          {hoverX != null && <line x1={tipLeft} x2={tipLeft} y1={M.t} y2={M.t + ph} stroke="var(--border)" />}
          {markX != null && markX >= x0 && markX <= x1 && (
            <g>
              <line x1={tx(markX)} x2={tx(markX)} y1={M.t - 6} y2={M.t + ph} stroke="var(--accent)" strokeWidth={2} />
              <path d={`M${tx(markX) - 5},${M.t - 10} L${tx(markX) + 5},${M.t - 10} L${tx(markX)},${M.t - 3} Z`} fill="var(--accent)" />
            </g>
          )}
          <g clipPath={`url(#${clipId})`}>
            {paths.map(({ s, d, pts }) => (
              <g key={s.id} opacity={hot && hot !== s.id ? 0.18 : 1}>
                <path d={d} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap={s.dash ? 'butt' : 'round'} strokeDasharray={s.dash} />
                {(showDots ? pts : pts.filter((p) => p.x === hoverX)).filter((p) => p.y != null).map((p) => (
                  <circle key={p.x} cx={tx(p.x)} cy={ty(p.y!)} r={p.x === hoverX ? 4 : 3} fill={s.color} stroke="var(--panel)" strokeWidth={2} />
                ))}
              </g>
            ))}
          </g>
        </svg>
        {hoverX != null && (
          <div style={{
            position: 'absolute', top: M.t, pointerEvents: 'none', zIndex: 5,
            ...(tipLeft > w / 2 ? { right: w - tipLeft + 10 } : { left: tipLeft + 10 }),
            background: C.panel, border: `1px solid ${C.line}`, borderRadius: 6, padding: '12px 0 8px', fontSize: 13, minWidth: 300,
            boxShadow: '0 8px 30px rgba(0,0,0,0.2)', whiteSpace: 'nowrap',
          }}>
            <div style={{ padding: '0 14px', marginBottom: 8 }}>
              <div style={{ color: C.text, fontWeight: 700, fontSize: 14 }}>{(xTitle ?? xFmt)(hoverX)}</div>
              {xSub && <div style={{ color: C.text3, fontSize: 11, marginTop: 2 }}>{xSub(hoverX)}</div>}
            </div>
            {hoverRows.map(({ s, y }) => {
              // green → amber across the pack by distance from the best value; an
              // outlier (past the fence) is solid red and carries a marker.
              const tone = y == null ? null : tipScale(y);
              const wash = !tone ? undefined
                : `linear-gradient(to right, transparent, color-mix(in srgb, color-mix(in oklch, var(--red) ${Math.round(tone.red * 100)}%, var(--green)) ${tone.outlier ? 46 : 34}%, transparent))`;
              return (
                <div key={s.id} style={{ display: 'flex', alignItems: 'stretch', color: hot === s.id ? C.textStrong : C.text2, fontWeight: hot === s.id ? 700 : 400, height: 26, boxShadow: hot === s.id ? 'inset 3px 0 0 var(--accent)' : undefined }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, padding: '0 18px 0 14px' }}>
                    <svg width={18} height={4} aria-hidden style={{ flex: 'none' }}><line x1={0} x2={18} y1={2} y2={2} stroke={s.color} strokeWidth={2} strokeDasharray={s.dash} /></svg>
                    {s.chain
                      ? <span title={s.chain.name} style={{ display: 'flex' }}><ChainLogo chain={s.chain.id} name={s.chain.name} color={s.color} size={18} /></span>
                      : <span style={{ width: 10, height: 10, borderRadius: 2, background: s.color, flex: 'none' }} />}
                    {s.chain ? s.name ?? s.label : s.label}
                    {s.chain && <span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}> on {s.chain.name}</span>}
                  </span>
                  <span style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'flex-end', minWidth: 104, padding: '0 14px 0 22px',
                    background: wash, color: y == null ? C.faint : C.textStrong, fontWeight: y == null ? 400 : 600,
                  }}>{y == null ? 'no fill' : <>{tone?.outlier && <span title="far outside the other venues' range" style={{ marginRight: 6, color: C.red }}>▲</span>}{fmtY(y)} bps</>}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {legend.length > 0 && (
        <div style={{ flex: '0 0 150px', display: 'flex', flexDirection: 'column', gap: 14, padding: `${M.t}px 12px 8px 10px`, fontSize: 12, color: C.text3 }}>
          {legend.map((g) => (
            <div key={g.chain.id} style={{ display: 'flex', flexDirection: 'column', gap: 6, whiteSpace: 'nowrap' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, color: C.text2, fontWeight: 600 }}>
                <ChainLogo chain={g.chain.id} name={g.chain.name} color={g.color} size={16} />{g.chain.name}
              </span>
              {g.kinds.map((k) => (
                <span key={k.kind} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <svg width={22} height={4} aria-hidden style={{ flex: 'none' }}><line x1={0} x2={22} y1={2} y2={2} stroke={g.color} strokeWidth={2} strokeDasharray={k.dash} /></svg>{k.kind}
                </span>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
