import { useEffect, useRef } from 'react';
import { useDashboard, N } from '../store';
import { CH, KIND_DASH } from '../theme';
import type { Combo } from '../tabs/Execution';

/**
 * Streaming SPREAD chart — a smoothed line chart with ONE line per
 * (venue, pair): the venue's round-trip bid/ask spread in bps of its pair's
 * CEX mid (0 = zero spread; negative = crossed quotes). Matches the legend's
 * SPREAD column. Because the axis is bps, every selected pair overlays
 * comparably on one plot.
 *
 * Styling modes:
 *  - default: color = venue color, solid lines.
 *  - grouped: color = CHAIN color (the CEX reference keeps its own gold) and
 *    the line TYPE encodes the venue KIND (AMM solid · PropAMM dashed · CLOB
 *    dotted · vault dash-dot).
 *
 * Repaint is driven by the data cadence (`d.frame`) plus a mount rAF +
 * setTimeout backup for late layout and a resize handler; the canvas ref
 * self-heals via the `data-quote` marker if it's missing or detached.
 */
export function QuoteCanvas({ combos, colorOf }: { combos: Combo[]; colorOf: (c: Combo) => string }) {
  const d = useDashboard();
  const ref = useRef<HTMLCanvasElement | null>(null);
  const paintRef = useRef<() => void>(() => {});

  // rebuilt every render so it closes over the latest series / selection
  paintRef.current = () => {
    let cv = ref.current;
    if (!cv || !cv.isConnected) cv = ref.current = document.querySelector('canvas[data-quote]');
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const padL = 52, padR = 10, padT = 12, padB = 22;
    const ch = CH[d.theme];
    if (!combos.length) return;

    let mn = Infinity, mx = -Infinity;
    for (const c of combos) {
      const s = d.series[c.key];
      if (!s) continue;
      for (const p of s.mid) { if (p < mn) mn = p; if (p > mx) mx = p; }
    }
    if (!isFinite(mn) || mn === mx) return;
    // always include 0 (zero spread) in the scale — it's the chart's anchor.
    if (mn > 0) mn = 0; if (mx < 0) mx = 0;
    const pad = (mx - mn) * 0.12; mn -= pad; mx += pad;

    const X = (i: number) => padL + (i / (N - 1)) * (w - padL - padR);
    const Y = (p: number) => padT + (1 - (p - mn) / (mx - mn)) * (h - padT - padB);

    ctx.font = '9px "JetBrains Mono", monospace';
    ctx.lineWidth = 1;
    const fmtBps = (p: number) => (p > 0 ? '+' : '') + (Math.abs(p) >= 100 ? p.toFixed(0) : Math.abs(p) >= 10 ? p.toFixed(1) : p.toFixed(2));
    for (let g = 0; g <= 4; g++) {
      const p = mn + (mx - mn) * g / 4, y = Y(p);
      ctx.strokeStyle = ch.grid;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = ch.label; ctx.textAlign = 'right'; ctx.fillText(fmtBps(p), padL - 6, y + 3);
    }
    // the ZERO line — zero spread (crossed quotes fall below) — drawn emphasized.
    {
      const y = Y(0);
      ctx.strokeStyle = ch.label;
      ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = ch.label; ctx.textAlign = 'right'; ctx.fillText('0', padL - 6, y + 3);
    }
    ctx.textAlign = 'center';
    const cadenceMs = d.state?.quoteCadenceMs ?? 500;
    const spanSec = ((N - 1) * cadenceMs) / 1000;
    const TICKS = 6;
    for (let k = 0; k <= TICKS; k++) {
      const i = (k / TICKS) * (N - 1), x = X(i);
      const secAgo = Math.round((1 - k / TICKS) * spanSec);
      ctx.strokeStyle = ch.grid2;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, h - padB); ctx.stroke();
      ctx.fillStyle = ch.label2; ctx.fillText('-' + secAgo + 's', x, h - 7);
    }

    // eased S-curve between consecutive samples — smooth, but the control
    // points are FLAT (y0/y1), so the curve never leaves the range between the
    // two real samples: no overshoot, no fabricated spread values.
    const curvePath = (arr: number[]) => {
      ctx.beginPath();
      ctx.moveTo(X(0), Y(arr[0]));
      for (let i = 1; i < arr.length; i++) {
        const mx = (X(i - 1) + X(i)) / 2;
        ctx.bezierCurveTo(mx, Y(arr[i - 1]), mx, Y(arr[i]), X(i), Y(arr[i]));
      }
    };

    for (const c of combos) {
      const s = d.series[c.key];
      if (!s || s.mid.length < 2) continue;
      ctx.strokeStyle = colorOf(c);
      // grouped: kind dash (CEX reference stays solid gold); default: solid.
      const dash = d.grouped && c.v.role !== 'reference' ? (KIND_DASH[c.v.kind] ?? []) : [];
      ctx.setLineDash(dash);
      ctx.lineWidth = c.v.role === 'baseline' ? 1.9 : 1.5;
      curvePath(s.mid);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  };

  // repaint on the data cadence + selection/theme changes (survives remount)
  useEffect(() => { paintRef.current(); }, [d.frame, combos, d.size, d.series, d.theme, d.grouped]);

  // mount: paint now + backups for late layout, and repaint on resize
  useEffect(() => {
    const p = () => paintRef.current();
    p();
    const raf = requestAnimationFrame(p);
    const t = setTimeout(p, 80);
    window.addEventListener('resize', p);
    return () => { cancelAnimationFrame(raf); clearTimeout(t); window.removeEventListener('resize', p); };
  }, []);

  return <canvas ref={ref} data-quote="1" style={{ display: 'block', width: '100%', height: 360 }} />;
}
