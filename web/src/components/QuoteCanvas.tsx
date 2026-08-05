import { useEffect, useRef } from 'react';
import { useDashboard } from '../store';
import { hexA, CH, KIND_DASH } from '../theme';
import type { Combo } from '../tabs/Execution';

const N = 120;

/**
 * Streaming DELTA-vs-CEX chart — a STEP (staircase) chart of each combo's
 * bid/ask in bps relative to its pair's CEX reference mid (0 = CEX fair
 * price; asks step above, bids below). Because the axis is bps, every
 * selected pair overlays comparably on one plot.
 *
 * Styling modes:
 *  - default: color = venue color; ask solid, bid dashed (house encoding).
 *  - grouped: color = CHAIN color (CEX reference keeps its own gold) and the
 *    line TYPE encodes the venue KIND (AMM solid · PropAMM dashed · CLOB
 *    dotted · vault dash-dot); side is implied by sign, so both lines of one
 *    venue share the kind's dash pattern.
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
      for (const p of s.bid) { if (p < mn) mn = p; if (p > mx) mx = p; }
      for (const p of s.ask) { if (p < mn) mn = p; if (p > mx) mx = p; }
    }
    if (!isFinite(mn) || mn === mx) return;
    // always include 0 (the CEX mid) in the scale — it's the chart's anchor.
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
    // the ZERO line — the CEX reference mid — drawn emphasized.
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

    const stepPath = (arr: number[]) => {
      ctx.beginPath();
      arr.forEach((p, i) => {
        const x = X(i), y = Y(p);
        if (!i) ctx.moveTo(x, y);
        else { ctx.lineTo(x, Y(arr[i - 1])); ctx.lineTo(x, y); } // hold, then step
      });
    };

    // FILLS first — widest-spread band underneath so tighter combos stay legible.
    const spreadOf = (c: Combo) => {
      const r = d.quotes?.rows.find((x) => x.venueId === c.v.id && x.market === c.pair && x.sizeUsd === d.size);
      return r ? Math.abs(r.spreadBps) : Infinity;
    };
    const byW = [...combos].sort((a, b) => spreadOf(b) - spreadOf(a));
    for (const c of byW) {
      const s = d.series[c.key];
      if (!s) continue;
      const n = Math.min(s.ask.length, s.bid.length);
      if (n < 2) continue;
      ctx.beginPath();
      ctx.moveTo(X(0), Y(s.ask[0]));
      for (let i = 1; i < n; i++) { ctx.lineTo(X(i), Y(s.ask[i - 1])); ctx.lineTo(X(i), Y(s.ask[i])); }
      ctx.lineTo(X(n - 1), Y(s.bid[n - 1]));
      for (let i = n - 1; i > 0; i--) { ctx.lineTo(X(i - 1), Y(s.bid[i])); ctx.lineTo(X(i - 1), Y(s.bid[i - 1])); }
      ctx.closePath();
      ctx.fillStyle = hexA(colorOf(c), c.v.role === 'baseline' ? ch.ribbonB : ch.ribbon); ctx.fill();
    }

    // STROKES on top.
    for (const c of combos) {
      const s = d.series[c.key];
      if (!s) continue;
      const bench = c.v.role === 'baseline';
      ctx.strokeStyle = colorOf(c);
      if (d.grouped) {
        // grouped: kind dash on BOTH sides (side implied by sign vs the 0 line);
        // the CEX reference keeps solid gold.
        const dash = c.v.role === 'reference' ? [] : (KIND_DASH[c.v.kind] ?? []);
        ctx.setLineDash(dash);
        if (s.ask.length >= 2) { ctx.lineWidth = bench ? 1.9 : 1.5; stepPath(s.ask); ctx.stroke(); }
        if (s.bid.length >= 2) { ctx.lineWidth = bench ? 1.4 : 1.2; stepPath(s.bid); ctx.stroke(); }
        ctx.setLineDash([]);
      } else {
        // default: solid ask, dashed bid (house encoding).
        if (s.ask.length >= 2) { ctx.lineWidth = bench ? 1.9 : 1.5; ctx.setLineDash([]); stepPath(s.ask); ctx.stroke(); }
        if (s.bid.length >= 2) { ctx.lineWidth = bench ? 1.4 : 1.1; ctx.setLineDash([3, 3]); stepPath(s.bid); ctx.stroke(); ctx.setLineDash([]); }
      }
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
