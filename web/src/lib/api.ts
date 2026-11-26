import type { HistoryResponse, MatrixResponse, MetaResponse, SnapshotResponse, TickInfo } from '@shared';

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
/** the chain cost matrix as the median over a rolling window of snapshots. */
export const fetchMatrix = (market: string, window: '24h' | '7d', venues: string[], chains: string[]) =>
  // '-' matches no id: an empty selection must not read as "no filter"
  get<MatrixResponse>(`/api/matrix?market=${encodeURIComponent(market)}&window=${window}&venues=${encodeURIComponent(venues.join(',') || '-')}&chains=${encodeURIComponent(chains.join(',') || '-')}`);
