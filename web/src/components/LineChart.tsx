import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { C } from '../theme';

/**
 * One-axis SVG line chart shared by the Cell view (cost through time) and
 * Explore (cost against size, log x). Each point is one stored value — the
 * chart never interpolates across a null (a tick/size with no fill is a GAP).
 *
 * Identity is never colour alone: the legend sits to the right of the plot
 * (it wraps underneath when the panel is narrow), the hover crosshair lists
 * every series by name with its exact value, and pointing at a legend entry
 * dims the other lines.
 */

export interface ChartSeries {
  id: string;
  label: string;
  color: string;
  /** SVG stroke-dasharray — line TYPE carries the venue class. */
  dash?: string;
  points: { x: number; y: number | null }[];
}

interface Props {
  series: ChartSeries[];
  xScale: 'time' | 'log';
  xFmt: (x: number) => string;
  /** tooltip header for an x. */
  xTitle?: (x: number) => string;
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

export function LineChart({ series, xScale, xFmt, xTitle, xTicks, height = 300, focus = false, empty = 'no data' }: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [w, setW] = useState(800);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [hot, setHot] = useState<string | null>(null);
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

  const onMove = (e: React.MouseEvent) => {
    const rect = wrapRef.current!.getBoundingClientRect();
    const px = e.clientX - rect.left;
    let best = xs[0], bd = Infinity;
    for (const x of xs) { const dd = Math.abs(tx(x) - px); if (dd < bd) { bd = dd; best = x; } }
    setHoverX(best);
  };
  const hoverRows = hoverX == null ? [] : series
    .map((s) => ({ s, y: s.points.find((p) => p.x === hoverX)?.y ?? null }))
    .sort((a, b) => (a.y ?? Infinity) - (b.y ?? Infinity));
  const tipLeft = hoverX == null ? 0 : tx(hoverX);

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start' }}>
      <div ref={wrapRef} style={{ position: 'relative', height, overflow: 'hidden', flex: '1 1 420px', minWidth: 0 }} onMouseMove={onMove} onMouseLeave={() => setHoverX(null)}>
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
            background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: '8px 10px', fontSize: 11.5,
            boxShadow: '0 6px 24px rgba(0,0,0,0.18)', whiteSpace: 'nowrap',
          }}>
            <div style={{ color: C.text, fontWeight: 600, marginBottom: 4 }}>{(xTitle ?? xFmt)(hoverX)}</div>
            {hoverRows.map(({ s, y }) => (
              <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 6, color: C.text3, lineHeight: 1.6 }}>
                <span style={{ width: 8, height: 8, borderRadius: 2, background: s.color }} />
                <span style={{ flex: 1, paddingRight: 12 }}>{s.label}</span>
                <span style={{ color: y == null ? C.faint : C.text }}>{y == null ? 'no fill' : `${fmtY(y)} bps`}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div style={{ flex: '0 0 200px', display: 'flex', flexDirection: 'column', gap: 7, padding: `${M.t}px 12px 8px 6px`, fontSize: 12, color: C.text3 }}>
        {series.map((s) => (
          <span key={s.id} onMouseEnter={() => setHot(s.id)} onMouseLeave={() => setHot(null)}
            style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'default', whiteSpace: 'nowrap', color: hot === s.id ? C.text : C.text3 }}>
            <svg width={16} height={4} aria-hidden style={{ flex: 'none' }}><line x1={0} x2={16} y1={2} y2={2} stroke={s.color} strokeWidth={2} strokeDasharray={s.dash} /></svg>{s.label}
          </span>
        ))}
      </div>
    </div>
  );
}
