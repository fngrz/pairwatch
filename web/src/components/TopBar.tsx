import { useEffect, useState } from 'react';
import { C, SANS, LOGO_PURPLE } from '../theme';
import { useDashboard } from '../store';
import { useViewport } from '../lib/viewport';
import { clockSec, fmtInt } from '../lib/format';

export function TopBar() {
  const d = useDashboard();
  const { mobile, tablet } = useViewport();
  const [clock, setClock] = useState(clockSec());
  useEffect(() => {
    const t = setInterval(() => setClock(clockSec()), 1000);
    return () => clearInterval(t);
  }, []);

  const liveColor = d.conn === 'live' ? C.green : d.conn === 'reconnecting' ? C.amber : C.faint;
  const chains = d.state?.chains ?? [];

  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 16, height: 42, padding: '0 16px',
      borderBottom: `1px solid ${C.line}`, position: 'sticky', top: 0, zIndex: 50, background: C.panel,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
        <svg width="14" height="14" viewBox="0 0 14 14" role="img" aria-hidden>
          <circle cx="7" cy="7" r="6" fill="none" stroke={LOGO_PURPLE} strokeWidth="2" />
        </svg>
        <span style={{ fontWeight: 700, fontSize: 13, letterSpacing: '.01em', fontFamily: SANS, color: C.text }}>pairwatch</span>
        {!mobile && <span style={{ fontSize: 8.5, color: C.accent2, border: `1px solid var(--accent-border)`, borderRadius: 3, padding: '2px 6px', letterSpacing: '.08em' }}>
          {d.state?.source === 'live' ? 'LIVE' : 'SIM'}
        </span>}
      </div>

      <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: mobile ? 10 : 15, fontSize: 10, color: C.dim2 }}>
        <button type="button" onClick={d.toggleTheme} title="Toggle theme"
          aria-label={`Switch to ${d.theme === 'dark' ? 'bright' : 'dark'} theme`} style={{
            display: 'flex', alignItems: 'center', gap: 5, border: `1px solid var(--pill-border)`,
            borderRadius: 4, padding: mobile ? '3px 6px' : '3px 8px', cursor: 'pointer', letterSpacing: '.06em', userSelect: 'none',
            whiteSpace: 'nowrap',
          }}>◐{mobile ? '' : ` ${d.theme === 'dark' ? 'BRIGHT' : 'DARK'}`}</button>
        <span style={{ display: 'flex', alignItems: 'center', gap: 5, color: liveColor }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: liveColor, animation: 'blink 1.6s infinite' }} />
          {d.conn === 'live' ? 'live' : d.conn === 'reconnecting' ? 'reconnecting' : 'connecting'}
        </span>
        {/* per-chain health chips: block height + RPC failover status. CVD-safe:
            the title text changes with the state, never color alone. */}
        {!mobile && chains.map((c) => {
          const color = c.rpc?.down ? C.red : c.rpc?.degraded ? C.amber : C.green;
          const title = c.rpc?.down
            ? `${c.name}: no RPC endpoint serving — venues on it are offline`
            : c.rpc?.degraded
              ? `${c.name}: primary RPC unhealthy — serving from ${c.rpc.active}`
              : `${c.name}: healthy · block ${fmtInt(c.block)}`;
          return (
            <span key={c.id} role="status" title={title} aria-label={title}
              style={{ display: 'flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap' }}>
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: color }} />
              {c.name.toUpperCase()}{!tablet && <span style={{ color: C.text }}>{fmtInt(c.block)}</span>}
            </span>
          );
        })}
        {(mobile || !tablet) && <span style={{ whiteSpace: 'nowrap' }}>{!mobile && 'UTC '}<span style={{ color: C.text }}>{clock}</span></span>}
      </div>
    </div>
  );
}
