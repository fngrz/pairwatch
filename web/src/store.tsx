import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MarketState, QuoteSnapshot, QuoteRow, VenueMeta } from '@shared';
import { pairOf, cexForBase } from '@shared';
import { fetchMarkets, connectStream } from './lib/api';
import type { Theme } from './theme';

/** Read the persisted theme, matching the pre-paint script in index.html.
 *  Default is bright (light); only an explicit 'dark' choice opts in. */
const initialTheme = (): Theme => {
  try { return localStorage.getItem('pamm-theme') === 'dark' ? 'dark' : 'light'; } catch { return 'light'; }
};
/** canvas rolling window, in samples — ≈3m at the live 5s cadence (kept short
 *  so the chart fills quickly after a reset; shared with QuoteCanvas). */
export const N = 36;

/** one chart line per (venue, pair): the venue's round-trip bid/ask spread
 *  (spreadBps = askBps − bidBps, measured in bps of the pair's CEX mid) — the
 *  same number the legend's SPREAD column shows. A one-sided quote has no
 *  spread and contributes nothing. */
export interface Series { mid: number[]; }

interface UiState {
  theme: Theme;
  /** selected pairs (multi) — every selected pair's venue deltas overlay on the
   *  one bps chart. Keyed by market symbol; missing = ON (select-all default). */
  pairSel: Record<string, boolean>;
  size: number;
  // per-venue on/off, keyed by VenueMeta.id. Defaults all registry venues on so
  // the reference benchmark still renders when no propAMM venue has a quote.
  venueToggles: Record<string, boolean>;
  // per-chain on/off, keyed by ChainId — a filter over venue chips/rows.
  // Defaults all chains on the first time each is seen.
  chainToggles: Record<string, boolean>;
  /** per venue-KIND on/off (the TYPE filter: AMM/PropAMM/CLOB/…); missing = ON. */
  kindSel: Record<string, boolean>;
  /** grouped styling: color = chain, line dash = venue kind (CEX stays gold). */
  grouped: boolean;
}

interface Dashboard extends UiState {
  conn: 'connecting' | 'live' | 'reconnecting';
  state: MarketState | null;
  quotes: QuoteSnapshot | null;
  /** the pairs currently ON, in registry order. */
  selectedPairs: string[];
  frame: number;
  // venue registry (from state.venues) + derived views. Everything venue-related
  // in the UI reads these; nothing about a venue is hardcoded client-side.
  venues: VenueMeta[];
  displayVenues: VenueMeta[];              // role === 'venue' (propAMM makers)
  baselines: VenueMeta[];                  // role === 'baseline' (quote-only comparisons, exec-page band)
  reference: VenueMeta | undefined;        // default CEX benchmark (first reference)
  references: VenueMeta[];                  // all CEX benchmarks (role === 'reference')
  /** the CEX benchmark for a market, routed by base asset (Bybit for MON, Binance for BTC/ETH). */
  referenceFor: (market: string) => VenueMeta | undefined;
  venuesById: Record<string, VenueMeta>;
  series: Record<string, Series>;
  samples: Record<string, number[]>;
  // setters
  set: <K extends keyof UiState>(k: K, v: UiState[K]) => void;
  toggleVenue: (id: string) => void;
  setVenues: (ids: string[], on: boolean) => void;
  toggleChain: (id: string) => void;
  togglePair: (symbol: string) => void;
  setPairs: (symbols: string[], on: boolean) => void;
  toggleKind: (kind: string) => void;
  setKinds: (kinds: string[], on: boolean) => void;
  setChains: (ids: string[], on: boolean) => void;
  toggleTheme: () => void;
}

const Ctx = createContext<Dashboard | null>(null);
export const useDashboard = (): Dashboard => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useDashboard outside provider');
  return c;
};

/** venue ids carried by the current registry — drives the per-venue buffers. */
const venueIds = (state: MarketState | null): string[] => (state?.venues ?? []).map((v) => v.id);

function rowFor(q: QuoteSnapshot | null, venueId: string, market: string, size: number): QuoteRow | undefined {
  return q?.rows.find((r) => r.venueId === venueId && r.market === market && r.sizeUsd === size);
}

/** buffer key for one (venue, market) combo — the chart plots bps deltas, so
 *  every selected pair overlays on one axis. */
export const comboKey = (venueId: string, market: string): string => `${venueId}|${market}`;

export function DashboardProvider({ children }: { children: ReactNode }) {
  const [ui, setUi] = useState<UiState>({
    theme: initialTheme(), pairSel: {}, size: 100,
    venueToggles: {}, chainToggles: {}, kindSel: {}, grouped: true,
  });
  const [conn, setConn] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const [state, setState] = useState<MarketState | null>(null);
  const [quotes, setQuotes] = useState<QuoteSnapshot | null>(null);
  const [frame, setFrame] = useState(0);

  const seriesRef = useRef<Record<string, Series>>({});
  const samplesRef = useRef<Record<string, number[]>>({});
  const quotesRef = useRef<QuoteSnapshot | null>(null);
  // the venue ids the buffers are keyed by — read inside the (stable) stream
  // callback so we never close over a stale registry.
  const idsRef = useRef<string[]>([]);
  // the plotted value: the venue's round-trip spread (legend parity). The CEX
  // reference plots its own realized spread too (book walk + taker fees) — a
  // meaningful execution-cost baseline, not pinned to 0.
  const spreadOf = (r: QuoteRow): number | null =>
    r.bidPx > 0 && r.askPx > 0 ? r.spreadBps : null;
  // selected pairs derived from pairSel over the registry markets (missing = ON).
  const marketsOf = (s: MarketState | null): string[] => s?.markets ?? [];
  const selectedPairs = marketsOf(state).filter((m) => ui.pairSel[m] !== false);
  const selRef = useRef({ pairs: selectedPairs, size: ui.size });
  selRef.current = { pairs: selectedPairs, size: ui.size };
  // what the buffers currently CONTAIN ("pairs|size"). pushSnapshot re-keys
  // synchronously on mismatch, so a WS tick arriving between a selection switch
  // and the reseed effect can never append mixed samples.
  const seedKeyRef = useRef('');
  const keyOf = () => `${selRef.current.pairs.join(',')}|${selRef.current.size}`;

  const pushSnapshot = (q: QuoteSnapshot) => {
    quotesRef.current = q;
    if (seedKeyRef.current !== keyOf()) reseed(); // sync re-key — mixed buffers impossible
    const { pairs, size } = selRef.current;
    for (const id of idsRef.current) {
      for (const pair of pairs) {
        const r = rowFor(q, id, pair, size);
        if (!r) continue;
        const key = comboKey(id, pair);
        // buffers hold the venue's round-trip spread (bps) — one line per
        // combo, matching the legend's SPREAD column.
        const s = (seriesRef.current[key] ??= { mid: [] });
        const sp = spreadOf(r);
        if (sp != null) { s.mid.push(sp); if (s.mid.length > N) s.mid.shift(); }
        // only a real, full-size two-sided quote feeds the spread distribution —
        // a partial or one-sided quote is not executable at the requested
        // notional, so it must not skew the stats.
        if (!r.oneSided && r.filledFull && r.bidPx > 0 && r.askPx > 0) {
          const smp = (samplesRef.current[key] ??= []);
          smp.push(r.spreadBps);
          if (smp.length > 600) smp.shift();
        }
      }
    }
  };

  // reseed the canvas buffers for the current pair/size: CLEAR and start over.
  // The chart builds left→right from live ticks only — no flat pre-fill, no
  // history back-fill (user feedback: a selection change restarts the chart).
  const reseed = () => {
    const { pairs } = selRef.current;
    const keys = idsRef.current.flatMap((id) => pairs.map((p) => comboKey(id, p)));
    seedKeyRef.current = keyOf();
    // Mutate the buffers IN PLACE (keep the seriesRef/samplesRef object references
    // stable) so `d.series` — captured in the api memo — can never point at a stale
    // pre-reseed object. Clear every buffer, drop de-selected combos.
    const S = seriesRef.current, SM = samplesRef.current;
    for (const k of keys) { const s = (S[k] ??= { mid: [] }); s.mid.length = 0; (SM[k] ??= []).length = 0; }
    for (const k of Object.keys(S)) if (!keys.includes(k)) delete S[k];
    for (const k of Object.keys(SM)) if (!keys.includes(k)) delete SM[k];
  };

  // adopt a fresh registry: re-key the per-venue buffers and default a toggle for
  // every registry venue to on the first time we see it. Called on the initial
  // snapshot and on every `state` stream message, so venues that
  // appear/disappear at runtime are handled without hardcoding.
  const adoptVenues = (venues: VenueMeta[]) => {
    idsRef.current = venues.map((v) => v.id);
    setUi((s) => {
      const next = { ...s.venueToggles };
      const chains = { ...s.chainToggles };
      let changed = false;
      for (const v of venues) {
        // baselines (standard-DEX comparison band) default OFF — an opt-in
        // overlay, per the product decision; everything else defaults on.
        if (!(v.id in next)) { next[v.id] = v.role !== 'baseline'; changed = true; }
        if (v.chain && !(v.chain in chains)) { chains[v.chain] = true; changed = true; }
      }
      return changed ? { ...s, venueToggles: next, chainToggles: chains } : s;
    });
  };

  // cold start + stream. The snapshot is (re)loaded both on mount and on every
  // WS (re)connect, so an initial fetch that races a backend restart is healed,
  // and a reconnect re-syncs history/fills (gap-fill replay — docs/architecture.md: history).
  useEffect(() => {
    const mounted = { v: true };
    const wasDropped = { v: false };
    const loadSnapshot = async () => {
      try {
        const m = await fetchMarkets();
        if (!mounted.v) return;
        setState(m.state); setQuotes(m.quotes);
        adoptVenues(m.state.venues ?? []);
        quotesRef.current = m.quotes;
        reseed();
        setFrame((f) => f + 1);
      } catch { /* retried on the next WS connect */ }
    };
    loadSnapshot();

    const dispose = connectStream((msg) => {
      if (msg.ch === 'state') { setState(msg.data); adoptVenues(msg.data.venues ?? []); }
      else if (msg.ch === 'quotes') { setQuotes(msg.data); pushSnapshot(msg.data); setFrame((f) => f + 1); }
    }, (s) => {
      setConn(s);
      // mount already fetched the snapshot; re-fetch only after a DROP (missed
      // WS deltas), not on the initial open racing that first fetch.
      if (s === 'reconnecting') wasDropped.v = true;
      if (s === 'live' && wasDropped.v) { wasDropped.v = false; loadSnapshot(); }
    });

    return () => { mounted.v = false; dispose(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // reseed when the selected pairs/size change
  useEffect(() => { reseed(); setFrame((f) => f + 1); /* eslint-disable-next-line */ }, [selectedPairs.join(','), ui.size]);
  // reseed when the venue registry changes (ids added/removed) so the buffers are
  // re-keyed and pre-filled for the new set before the next stream tick.
  useEffect(() => { reseed(); setFrame((f) => f + 1); /* eslint-disable-next-line */ }, [venueIds(state).join(',')]);

  const venues = state?.venues ?? [];
  const { displayVenues, baselines, references, reference, venuesById } = useMemo(() => {
    const byId: Record<string, VenueMeta> = {};
    for (const v of venues) byId[v.id] = v;
    const refs = venues.filter((v) => v.role === 'reference');
    return {
      displayVenues: venues.filter((v) => v.role === 'venue'),
      baselines: venues.filter((v) => v.role === 'baseline'),
      references: refs,
      reference: refs[0],
      venuesById: byId,
    };
  }, [venues]);
  // the CEX benchmark for a market, routed by base asset (Bybit for MON, Binance for BTC/ETH).
  const referenceFor = useMemo(() => (market: string): VenueMeta | undefined => {
    const base = pairOf(market)?.base;
    return base ? venuesById[cexForBase(base)] : reference;
  }, [venuesById, reference]);

  const api = useMemo<Dashboard>(() => ({
    ...ui, conn, state, quotes, selectedPairs, frame,
    venues, displayVenues, baselines, reference, references, referenceFor, venuesById,
    series: seriesRef.current, samples: samplesRef.current,
    set: (k, v) => setUi((s) => ({ ...s, [k]: v })),
    toggleVenue: (id) => setUi((s) => ({ ...s, venueToggles: { ...s.venueToggles, [id]: !s.venueToggles[id] } })),
    setVenues: (ids, on) => setUi((s) => ({ ...s, venueToggles: { ...s.venueToggles, ...Object.fromEntries(ids.map((id) => [id, on])) } })),
    toggleChain: (id) => setUi((s) => ({ ...s, chainToggles: { ...s.chainToggles, [id]: !s.chainToggles[id] } })),
    togglePair: (m) => setUi((s) => ({ ...s, pairSel: { ...s.pairSel, [m]: s.pairSel[m] === false } })),
    setPairs: (ms, on) => setUi((s) => ({ ...s, pairSel: { ...s.pairSel, ...Object.fromEntries(ms.map((m) => [m, on])) } })),
    toggleKind: (k) => setUi((s) => ({ ...s, kindSel: { ...s.kindSel, [k]: s.kindSel[k] === false } })),
    setKinds: (ks, on) => setUi((s) => ({ ...s, kindSel: { ...s.kindSel, ...Object.fromEntries(ks.map((k) => [k, on])) } })),
    setChains: (ids, on) => setUi((s) => ({ ...s, chainToggles: { ...s.chainToggles, ...Object.fromEntries(ids.map((c) => [c, on])) } })),
    toggleTheme: () => {
      const theme: Theme = ui.theme === 'dark' ? 'light' : 'dark';
      // Side effects in the handler — NOT the state updater, which React may
      // defer or double-invoke. Set the html attr so the DOM re-skins instantly
      // via CSS vars, and persist the choice.
      try { localStorage.setItem('pamm-theme', theme); } catch { /* private mode */ }
      document.documentElement.dataset.theme = theme;
      setUi((s) => ({ ...s, theme }));
      // canvas colors come from JS getters (not var()), so force a repaint.
      setFrame((f) => f + 1);
    },
  }), [ui, conn, state, quotes, selectedPairs.join(','), frame, venues, displayVenues, baselines, reference, references, referenceFor, venuesById]);

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}
