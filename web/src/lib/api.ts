import type { BenchmarksResponse, HistoryResponse, MatrixResponse, MetaResponse, SnapshotResponse, TickInfo, VenueMatrixResponse } from '@shared';

/** The dashboard reads ONLY these endpoints — stored 15-minute snapshots. */
async function get<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url.split('?')[0]} ${r.status}`);
  return r.json();
}

export const fetchMeta = () => get<MetaResponse>('/api/meta');
/** the last COMPLETE tick, every market. */
export const fetchLatest = () => get<SnapshotResponse>('/api/snapshot/latest');
/** one complete tick by its clock time (`tick: null` in the body when absent). */
export const fetchSnapshot = (tickTs: number) => get<SnapshotResponse>(`/api/snapshot?tick=${tickTs}`);
export const fetchTicks = (from: number, to: number) => get<TickInfo[]>(`/api/ticks?from=${from}&to=${to}`);
export const fetchHistory = (market: string, size: number, from: number, to: number) =>
  get<HistoryResponse>(`/api/history?market=${encodeURIComponent(market)}&size=${size}&from=${from}&to=${to}`);
/** the chain cost matrix as the median over a span of snapshots (epoch ms). */
export const fetchMatrix = (market: string, from: number, to: number, venues: string[], chains: string[], rule: 'per-side' | 'one-venue' = 'per-side') =>
  // '-' matches no id: an empty selection must not read as "no filter"
  get<MatrixResponse>(`/api/matrix?market=${encodeURIComponent(market)}&from=${from}&to=${to}&venues=${encodeURIComponent(venues.join(',') || '-')}&chains=${encodeURIComponent(chains.join(',') || '-')}&rule=${rule}`);
/** per-venue median / best / worst cost over the same span. */
export const fetchVenueMatrix = (market: string, from: number, to: number, stat: 'median' | 'best' | 'worst') =>
  get<VenueMatrixResponse>(`/api/venue-matrix?market=${encodeURIComponent(market)}&from=${from}&to=${to}&stat=${stat}`);
/** the comparisons that are not venues, as medians over a span. */
export const fetchBenchmarks = (market: string, from: number, to: number) =>
  get<BenchmarksResponse>(`/api/benchmarks?market=${encodeURIComponent(market)}&from=${from}&to=${to}`);
