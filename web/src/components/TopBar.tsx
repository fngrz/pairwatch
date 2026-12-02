import { C, SANS, LOGO_PURPLE } from '../theme';
import { useDashboard, STALE_AFTER_MS } from '../store';
import { useViewport } from '../lib/viewport';
import { fmtAge, fmtTick, TZ } from '../lib/format';
import type { Tab } from '../App';

const TABS: { id: Tab; label: string; href: string }[] = [{ id: 'dashboard', label: 'Dashboard', href: '#' }, { id: 'methodology', label: 'Methodology', href: '#methodology' }];

export function TopBar({ tab }: { tab: Tab }) {
  const d = useDashboard();
  const { mobile } = useViewport();
  const tick = d.latest?.tick;
  const age = tick ? d.now - tick.tickTs : null;
  const stale = age != null && age > STALE_AFTER_MS;

  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: mobile ? 10 : 18, height: 42, padding: '0 16px',
      borderBottom: `1px solid ${C.line}`, position: 'sticky', top: 0, zIndex: 50, background: C.panel,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
        <svg width="14" height="14" viewBox="0 0 14 14" role="img" aria-hidden>
          <circle cx="7" cy="7" r="6" fill="none" stroke={LOGO_PURPLE} strokeWidth="2" />
        </svg>
        {!mobile && <span style={{ fontWeight: 700, fontSize: 13, letterSpacing: '.01em', fontFamily: SANS, color: C.text }}>Execution Quality Dashboard</span>}
        {/* only the simulator is announced: its numbers are fabricated, and
            real data needs no badge */}
        {d.meta?.source === 'sim' && <span title="simulated data — every number on this page is fabricated"
          style={{ fontSize: 8.5, color: C.amber, border: `1px solid ${C.amber}`, borderRadius: 3, padding: '2px 6px', letterSpacing: '.08em' }}>SIM</span>}
      </div>

      <nav aria-label="Pages" style={{ display: 'flex', alignSelf: 'stretch', gap: 2 }}>
        {TABS.map((t) => (
          <a key={t.id} href={t.href} aria-current={tab === t.id ? 'page' : undefined} style={{
            display: 'flex', alignItems: 'center', padding: '0 10px', fontFamily: SANS, fontSize: 12, textDecoration: 'none',
            color: tab === t.id ? C.text : C.text3, fontWeight: tab === t.id ? 600 : 400,
            borderBottom: `2px solid ${tab === t.id ? LOGO_PURPLE : 'transparent'}`, marginBottom: -1,
          }}>{t.label}</a>
        ))}
      </nav>

      <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: mobile ? 10 : 15, fontSize: 10, color: C.dim2 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}
          title={tick ? `last complete snapshot: ${fmtTick(tick.tickTs)} ${TZ}${age != null ? ` · ${fmtAge(age)} ago` : ''}${stale ? ' — more than 15 minutes old' : ''}` : undefined}>
          {stale && <span role="img" aria-label="more than 15 minutes old" style={{ width: 8, height: 8, borderRadius: '50%', background: C.red }} />}
          {tick ? <>last updated: <span style={{ color: C.text }}>{age != null && age >= 60_000 ? `${fmtAge(age)} ago` : 'just now'}</span></> : d.error ? <span style={{ color: C.red }}>API unreachable</span> : 'no snapshot yet'}
        </span>
        <button type="button" onClick={d.toggleTheme} title="Toggle theme"
          aria-label={`Switch to ${d.theme === 'dark' ? 'bright' : 'dark'} theme`} style={{
            display: 'flex', alignItems: 'center', gap: 5, border: `1px solid var(--pill-border)`,
            borderRadius: 4, padding: mobile ? '3px 6px' : '3px 8px', cursor: 'pointer', letterSpacing: '.06em', userSelect: 'none', whiteSpace: 'nowrap',
          }}>◐{mobile ? '' : ` ${d.theme === 'dark' ? 'BRIGHT' : 'DARK'}`}</button>
      </div>
    </div>
  );
}
