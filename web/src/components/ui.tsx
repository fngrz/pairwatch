import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { TICK_INTERVAL_MS, tickFloor } from '@shared';
import { C, SANS, cornerTL, cornerBR, pill } from '../theme';
import { useDashboard } from '../store';
import { fmtTick, TZ } from '../lib/format';

/** Bordered panel with the design's purple corner brackets. */
export function Panel({ children, style, both = true }: { children: ReactNode; style?: CSSProperties; both?: boolean }) {
  return (
    <div style={{ position: 'relative', border: `1px solid ${C.line}`, background: C.panel, ...style }}>
      <i style={cornerTL} />
      {both && <i style={cornerBR} />}
      {children}
    </div>
  );
}

/** Standard panel header: "<icon> TITLE  subtitle" + optional right slot. */
export function PanelHead({ icon, iconColor = C.purple, title, sub, right }: {
  icon: string; iconColor?: string; title: string; sub?: ReactNode; right?: ReactNode;
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14, flexWrap: 'wrap',
      padding: '9px 12px', borderBottom: `1px solid ${C.line2}`, fontSize: 11, letterSpacing: '.03em',
    }}>
      <div>
        <span style={{ color: iconColor }}>{icon}</span>{' '}
        <span style={{ color: C.text, fontWeight: 600 }}>{title}</span>
        {sub != null && <span style={{ color: C.faint }}> {sub}</span>}
      </div>
      {right}
    </div>
  );
}

/** Section heading: a real <h2> on its own line + optional right slot. */
export function SectionHead({ title, right }: { title: string; right?: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14, padding: '11px 12px', borderBottom: `1px solid ${C.line2}` }}>
      <h2 style={{ margin: 0, fontFamily: SANS, fontSize: 16, fontWeight: 600, letterSpacing: '.005em', color: C.text }}>{title}</h2>
      {right}
    </div>
  );
}

/** "More info" button for a section head: opens a floating overlay under the
 *  button (it never pushes the section's content down); closes on a click
 *  anywhere else, on Escape, or on the button again. Children are the lines. */
export function MoreInfo({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <span style={{ position: 'relative' }}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-haspopup="dialog"
        style={{ fontSize: 10, letterSpacing: '.06em', color: open ? C.text : C.text3, border: '1px solid var(--pill-border)', borderRadius: 4, padding: '3px 9px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
        ⓘ MORE INFO
      </button>
      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 60 }} />
          <div role="dialog" aria-label={label} style={{
            position: 'absolute', right: 0, top: 'calc(100% + 6px)', width: 'min(440px, calc(100vw - 48px))', zIndex: 61,
            background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: '12px 14px', boxShadow: '0 8px 30px rgba(0,0,0,0.2)',
            fontSize: 10.5, color: C.text3, lineHeight: 1.6, display: 'flex', flexDirection: 'column', gap: 8, textAlign: 'left',
          }}>{children}</div>
        </>
      )}
    </span>
  );
}

/** Chain mark: `public/chains/<chainId>.png` when the file exists, otherwise a
 *  badge in the chain's line colour carrying its initial — the name is always
 *  printed beside it, so the mark is decoration, never the only identity. */
export function ChainLogo({ chain, name, color, size = 18 }: { chain: string; name: string; color: string; size?: number }) {
  const [missing, setMissing] = useState(false);
  if (!missing) {
    return <img src={`/chains/${chain}.png`} alt="" width={size} height={size} onError={() => setMissing(true)} style={{ display: 'block', borderRadius: 4, flex: 'none' }} />;
  }
  return (
    <span aria-hidden style={{
      width: size, height: size, borderRadius: '50%', background: color, color: '#fff', flex: 'none',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: size * 0.55, fontWeight: 700, fontFamily: SANS,
    }}>{name.charAt(0)}</span>
  );
}

export interface PillOpt { label: string; value: string | number; }

/** Row of selectable pills (DCLogic pillOn/pillOff). */
export function Pills({ options, value, onChange, sm = false }: {
  options: (PillOpt | string)[]; value: string | number; onChange: (v: any) => void; sm?: boolean;
}) {
  return (
    <div style={{ display: 'flex', gap: sm ? 3 : 4 }}>
      {options.map((o) => {
        const opt = typeof o === 'string' ? { label: o, value: o } : o;
        return (
          <button key={String(opt.value)} type="button" aria-pressed={value === opt.value}
            onClick={() => onChange(opt.value)} style={pill(value === opt.value, sm)}>
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** A tiny labelled control group (LABEL  <pills>). */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <span style={{ fontSize: 9, color: C.faint2, letterSpacing: '.08em' }}>{label}</span>
      {children}
    </div>
  );
}

export interface MultiOpt {
  value: string;
  label: string;
  /** greyed out + unclickable (e.g. a pair not available on any enabled chain). */
  disabled?: boolean;
  /** optional swatch color rendered before the label. */
  color?: string;
}

/**
 * Checkbox multi-select dropdown with a "Select all" row and optional quick
 * picks ("All AMMs") that select exactly a named subset. The trigger shows a
 * compact summary ("All", "3 of 6", or the single selection). Selection state
 * lives with the caller (checked = value is ON).
 */
export function MultiSelect({ label, options, isOn, onToggle, onSetAll, quick = [] }: {
  label: string;
  options: MultiOpt[];
  isOn: (value: string) => boolean;
  onToggle: (value: string) => void;
  onSetAll: (values: string[], on: boolean) => void;
  quick?: { label: string; values: string[] }[];
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const enabled = options.filter((o) => !o.disabled);
  const on = enabled.filter((o) => isOn(o.value));
  const allOn = enabled.length > 0 && on.length === enabled.length;
  const summary = allOn ? 'All' : on.length === 0 ? 'None' : on.length === 1 ? on[0].label : `${on.length} of ${enabled.length}`;

  const row: CSSProperties = {
    display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
    padding: '6px 10px', fontSize: 11, cursor: 'pointer', whiteSpace: 'nowrap', color: C.text2,
  };
  const box = (checked: boolean, dim = false): ReactNode => (
    <span aria-hidden style={{
      width: 12, height: 12, flex: 'none', borderRadius: 3, display: 'flex', alignItems: 'center', justifyContent: 'center',
      border: `1px solid ${checked ? C.accent : 'var(--pill-border)'}`,
      background: checked ? C.accent : 'transparent', color: C.accentFg, fontSize: 9, lineHeight: 1,
      opacity: dim ? 0.35 : 1,
    }}>{checked ? '✓' : ''}</span>
  );

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button type="button" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((o) => !o)} style={{
        display: 'flex', alignItems: 'center', gap: 7, padding: '5px 10px', borderRadius: 4, cursor: 'pointer',
        fontSize: 11, whiteSpace: 'nowrap', border: '1px solid var(--pill-border)', color: C.text,
        background: 'var(--panel)',
      }}>
        <span style={{ fontSize: 9, color: C.faint2, letterSpacing: '.08em' }}>{label}</span>
        <span>{summary}</span>
        <span style={{ fontSize: 8, color: C.faint2 }}>{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div role="listbox" aria-multiselectable style={{
          position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 80, minWidth: '100%',
          background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: '4px 0',
          boxShadow: '0 6px 24px rgba(0,0,0,0.18)',
        }}>
          <button type="button" style={{ ...row, fontWeight: 600, color: C.text }}
            onClick={() => onSetAll(enabled.map((o) => o.value), !allOn)}>
            {box(allOn)} Select all
          </button>
          {quick.map((q) => {
            const exact = on.length === q.values.length && on.every((o) => q.values.includes(o.value));
            return (
              <button key={q.label} type="button" style={{ ...row, fontWeight: 600, color: C.text }}
                onClick={() => { onSetAll(enabled.map((o) => o.value), false); onSetAll(q.values, true); }}>
                {box(exact)} {q.label}
              </button>
            );
          })}
          <div style={{ height: 1, background: C.line2, margin: '3px 0' }} />
          {options.map((o) => (
            <button key={o.value} type="button" role="option" aria-selected={!o.disabled && isOn(o.value)}
              disabled={o.disabled}
              title={o.disabled ? 'not available on the enabled chains' : undefined}
              style={{ ...row, cursor: o.disabled ? 'not-allowed' : 'pointer', color: o.disabled ? C.faint2 : C.text2, opacity: o.disabled ? 0.55 : 1 }}
              onClick={() => { if (!o.disabled) onToggle(o.value); }}>
              {box(!o.disabled && isOn(o.value), o.disabled)}
              {o.color && <span style={{ width: 7, height: 7, borderRadius: '50%', background: o.color, flex: 'none' }} />}
              {o.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Labelled single-choice dropdown (native select — keyboard and screen-reader
 *  behaviour for free), styled like the MultiSelect trigger. */
export function Select({ label, value, options, onChange }: {
  label: string; value: string; options: { value: string; label: string }[]; onChange: (v: string) => void;
}) {
  return (
    <label style={{
      display: 'flex', alignItems: 'center', gap: 7, padding: '2px 4px 2px 10px', borderRadius: 4, fontSize: 11,
      whiteSpace: 'nowrap', border: '1px solid var(--pill-border)', color: C.text, background: 'var(--panel)',
    }}>
      <span style={{ fontSize: 9, color: C.faint2, letterSpacing: '.08em' }}>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} style={{
        font: 'inherit', fontSize: 11, fontWeight: 600, color: 'var(--text)', background: 'var(--panel)', border: 'none', padding: '3px 2px', cursor: 'pointer',
      }}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

/** Small on/off toggle pill (label + state). */
export function TogglePill({ label, on, onClick, title }: { label: string; on: boolean; onClick: () => void; title?: string }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} title={title} style={pill(on, true)}>
      {label}
    </button>
  );
}

/** Coloured BUY/SELL chip. */
export function SideTag({ side }: { side: string }) {
  const buy = side.toLowerCase() === 'buy';
  return (
    <span style={{
      fontSize: 9, fontWeight: 600, padding: '1px 5px', borderRadius: 3,
      border: `1px solid ${buy ? 'var(--green-border)' : 'var(--red-border)'}`,
      color: buy ? C.green : C.red,
    }}>{side.toUpperCase()}</span>
  );
}

export const PAGE_PAD = 18;

/**
 * The strip that closes every section: when the numbers above were taken and
 * how long until they change. A snapshot is collected at each quarter hour UTC
 * and takes a minute or two to complete, so the count runs to the quarter hour
 * and then says the snapshot is being collected; the store polls until it
 * lands and every section reloads on its own. It keeps its own one-second
 * clock so the page around it does not re-render every second.
 */
export function NextUpdate() {
  const d = useDashboard();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const interval = d.meta?.tickIntervalMs ?? TICK_INTERVAL_MS;
  const last = d.latest?.tick?.tickTs ?? null;
  const due = Math.floor(now / interval) * interval; // the snapshot that should exist by now
  const collecting = last != null && last < due && now - due < 5 * 60_000;
  const left = Math.max(0, tickFloor(now) + interval - now);
  const mm = String(Math.floor(left / 60_000)).padStart(2, '0'), ss = String(Math.floor((left % 60_000) / 1000)).padStart(2, '0');
  return (
    <div role="timer" aria-live="off" style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '7px 12px', borderTop: `1px solid ${C.line2}`, fontSize: 10, color: C.text3 }}>
      <span>{last != null ? `Latest snapshot ${fmtTick(last)} ${TZ}` : 'No snapshot yet'}</span>
      <span>
        {d.error
          ? <span style={{ color: C.red }}>Cannot reach the server; retrying</span>
          : collecting
          ? <>Collecting the next snapshot… <span style={{ color: C.text }}>updates automatically</span></>
          : <>Next update in <span style={{ color: C.text, fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>{mm}:{ss}</span></>}
      </span>
    </div>
  );
}
