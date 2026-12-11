import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  PRODUCTS, TICK_INTERVAL_MS, tickFloor, venueCells,
  type CexView, type ChainId, type ChainRule, type MetaResponse, type Product, type SnapshotResponse, type VenueCell, type VenueMeta,
} from '@shared';
import { fetchLatest, fetchMeta, fetchSnapshot } from './lib/api';
import type { Theme } from './theme';

/**
 * Dashboard state. Everything shown comes from the API's stored snapshots: the
 * LAST COMPLETE tick is held here (re-fetched once a minute — a new one lands
 * every quarter hour); the windowed matrix and the per-venue history are
 * fetched by the panels that draw them. There is no stream. View-models are
 * derived with the shared cost functions, so client numbers cannot drift from
 * the server's.
 *
 * One filter bar drives the whole page: pair, time (latest, or a date range),
 * size, chains and venues.
 */

const initialTheme = (): Theme => {
  try { return localStorage.getItem('pamm-theme') === 'dark' ? 'dark' : 'light'; } catch { return 'light'; }
};

const REFRESH_MS = 60_000;
/** while a snapshot is due but not stored yet: how often to look for it, and
 *  for how long before going back to the slow poll (a missed tick). */
const DUE_POLL_MS = 10_000;
const SNAPSHOT_GRACE_MS = 6 * 60_000;
/** the Arbitrum chains — always the first rows. */
export const ARB_CHAINS: ChainId[] = ['arbitrum', 'robinhood'];

/** a date range, as UTC days ('YYYY-MM-DD'), both ends included. */
export interface DateRange { from: string; to: string }

interface UiState {
  theme: Theme;
  /** product id (base asset) — the Pair dropdown. */
  product: string;
  size: number;
  /** null = LATEST (the last snapshot). A range turns the Chain Overview into
   *  the median over it and gives the venue table that span to move through. */
  range: DateRange | null;
  /** venues switched OFF everywhere on the page, by venue id (missing = on). */
  venueOff: Record<string, boolean>;
  /** chains switched OFF everywhere on the page (missing = on). */
  chainOff: Record<string, boolean>;
  /** how a chain's cost is taken from its venues (Chain Overview). */
  chainRule: ChainRule;
  /** the unit every cost is shown in: one trade (the mean of buy and sell),
   *  or the round trip (their sum — twice the per-trade figure). */
  unit: 'trade' | 'round';
  /** what every cost is measured against. 'book' (the default) = the same
   *  trade on a centralised exchange with no fee: the mid plus the order
   *  book's spread and depth at that size. A tier adds that trader's taker
   *  fee. 'off' = the pure mid, with no size and no fee. */
  cex: CexView;
}

interface Dashboard extends UiState {
  meta: MetaResponse | null;
  /** the last complete tick, every market. null until the first load. */
  latest: SnapshotResponse | null;
  /** the snapshot the VENUE-LEVEL views show: the one the venue table's slider
   *  is on (`pin`), else `latest`. */
  snap: SnapshotResponse | null;
  /** the slider's snapshot clock time; null = on the latest. */
  pinTs: number | null;
  pin: (tickTs: number | null) => void;
  /** set when the API cannot be reached / the store is down. */
  error: string | null;
  now: number;
  products: Product[];
  productObj: Product;
  /** chains in display order: Arbitrum One, Robinhood Chain, then the rest. */
  chainIds: ChainId[];
  chainName: (id: string) => string;
  venuesById: Record<string, VenueMeta>;
  sizes: number[];
  /** venue cells of `snap`, ALL markets. Cost always includes gas. */
  /** …and of `latest` (what the Chain Overview shows in Latest mode). */
  latestCells: VenueCell[];
  cells: VenueCell[];
  set: <K extends keyof UiState>(k: K, v: UiState[K]) => void;
  toggleVenue: (id: string) => void;
  setVenues: (ids: string[], on: boolean) => void;
  toggleChain: (id: string) => void;
  setChains: (ids: string[], on: boolean) => void;
  toggleTheme: () => void;
}

const Ctx = createContext<Dashboard | null>(null);
export const useDashboard = (): Dashboard => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useDashboard outside provider');
  return c;
};

export function DashboardProvider({ children }: { children: ReactNode }) {
  const [ui, setUi] = useState<UiState>({ theme: initialTheme(), product: 'GAS', size: 10000, range: null, venueOff: {}, chainOff: {}, chainRule: 'per-side', unit: 'trade', cex: 'book' });
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [latest, setLatest] = useState<SnapshotResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [pinTs, setPinTs] = useState<number | null>(null);
  const [pinned, setPinned] = useState<SnapshotResponse | null>(null);

  // a pinned moment: fetch that stored snapshot. Pinning the latest tick is
  // the same as not pinning.
  useEffect(() => {
    if (pinTs == null) { setPinned(null); return; }
    let live = true;
    fetchSnapshot(pinTs, ui.cex)
      .then((s) => { if (live) setPinned(s.tick ? s : null); })
      .catch(() => { if (live) setPinned(null); });
    return () => { live = false; };
  }, [pinTs, ui.cex]);

  const cex = ui.cex;
  useEffect(() => {
    let live = true;
    /** the first load after the reference changed must replace the snapshot even though its tick is the same. */
    let fresh = true;
    const load = async () => {
      try {
        const [m, snap] = await Promise.all([fetchMeta(), fetchLatest(cex)]);
        if (!live) return;
        setMeta(m);
        // keep the object identity while the tick is unchanged, so memoised
        // view-models are not recomputed every minute for nothing.
        // (a change of reference restarts this effect, which starts from a fresh fetch)
        // (read now: the updater below runs later, after `fresh` has been cleared)
        const replace = fresh;
        fresh = false;
        setLatest((cur) => (!replace && cur?.tick?.tickTs === snap.tick?.tickTs && cur?.tick ? cur : snap));
        lastTick = snap.tick?.tickTs ?? null;
        setError(null);
      } catch (e) {
        if (live) setError((e as Error).message);
      }
      if (live) setNow(Date.now());
    };
    // poll once a minute, but land just after each quarter hour and then poll
    // quickly until that snapshot is complete, so the page shows a new
    // snapshot within seconds of it being stored — no reload needed.
    let t: ReturnType<typeof setTimeout>;
    let lastTick: number | null = null;
    const loop = async () => {
      await load();
      if (!live) return;
      const now = Date.now();
      const due = tickFloor(now);
      const waiting = lastTick != null && lastTick < due && now - due < SNAPSHOT_GRACE_MS;
      t = setTimeout(loop, waiting ? DUE_POLL_MS : Math.min(REFRESH_MS, due + TICK_INTERVAL_MS - now + 5_000));
    };
    void loop();
    return () => { live = false; clearTimeout(t); };
  }, [cex]);

  const derived = useMemo(() => {
    const venuesById: Record<string, VenueMeta> = {};
    for (const v of meta?.venues ?? []) venuesById[v.id] = v;
    const all = (meta?.chains ?? []).map((c) => c.id);
    const chainIds = [...ARB_CHAINS.filter((c) => all.includes(c)), ...all.filter((c) => !ARB_CHAINS.includes(c))];
    const names = new Map((meta?.chains ?? []).map((c) => [c.id as string, c.name]));
    // the display names the dashboard uses for the two Arbitrum chains
    names.set('arbitrum', 'Arbitrum One');
    names.set('robinhood', 'Robinhood Chain');
    return { venuesById, chainIds, chainName: (id: string) => names.get(id) ?? id };
  }, [meta]);

  // while a pinned snapshot loads, keep showing what was there (no blank flash)
  const snap = pinTs == null ? latest : pinned?.tick?.tickTs === pinTs ? pinned : (pinned ?? latest);
  const cells = useMemo(() => venueCells(snap?.rows ?? []), [snap]);
  const latestCells = useMemo(() => venueCells(latest?.rows ?? []), [latest]);

  const products = meta?.products ?? PRODUCTS;
  const api = useMemo<Dashboard>(() => ({
    ...ui, meta, latest, error, now, snap, pinTs,
    pin: (ts) => setPinTs(ts != null && ts === latest?.tick?.tickTs ? null : ts),
    products, productObj: products.find((p) => p.id === ui.product) ?? products[0],
    ...derived, sizes: meta?.sizesUsd ?? [], cells, latestCells,
    set: (k, v) => setUi((s) => ({ ...s, [k]: v })),
    toggleVenue: (id) => setUi((s) => ({ ...s, venueOff: { ...s.venueOff, [id]: !s.venueOff[id] } })),
    setVenues: (ids, on) => setUi((s) => ({ ...s, venueOff: { ...s.venueOff, ...Object.fromEntries(ids.map((id) => [id, !on])) } })),
    toggleChain: (id) => setUi((s) => ({ ...s, chainOff: { ...s.chainOff, [id]: !s.chainOff[id] } })),
    setChains: (ids, on) => setUi((s) => ({ ...s, chainOff: { ...s.chainOff, ...Object.fromEntries(ids.map((id) => [id, !on])) } })),
    toggleTheme: () => {
      const theme: Theme = ui.theme === 'dark' ? 'light' : 'dark';
      // side effects in the handler, not the state updater (React may
      // double-invoke that): re-skin the DOM via CSS vars and persist.
      try { localStorage.setItem('pamm-theme', theme); } catch { /* private mode */ }
      document.documentElement.dataset.theme = theme;
      setUi((s) => ({ ...s, theme }));
    },
  }), [ui, meta, latest, error, now, products, derived, cells, latestCells, snap, pinTs]);

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

/** age of the last snapshot after which the top bar warns. */
/** the top bar shows a red dot once the last snapshot is older than this. */
export const STALE_AFTER_MS = 15 * 60_000;
