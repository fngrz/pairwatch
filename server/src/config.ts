import { CHAINS, SIZES_USD, type ChainId } from '@shared';

const env = process.env;

function num(key: string, dflt: number): number {
  const v = env[key];
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

export type SourcePref = 'sim' | 'live';

export interface ChainRpcConfig {
  http: string;
  backups: string[];
}

/** Per-chain RPC endpoints: RPC_HTTP_URL_ARBITRUM / RPC_BACKUP_URLS_ARBITRUM
 *  (comma-separated), defaulting to the chain's keyless public endpoint. */
function chainRpc(id: ChainId): ChainRpcConfig {
  const key = id.toUpperCase();
  const http = env[`RPC_HTTP_URL_${key}`] || CHAINS[id].publicRpc;
  const backups = (env[`RPC_BACKUP_URLS_${key}`] ?? `${CHAINS[id].backupRpc},${CHAINS[id].publicRpc}`)
    .split(',').map((s) => s.trim()).filter(Boolean);
  return { http, backups };
}

export const config = {
  // API_PORT (not PORT) so the backend never collides with a dev-tool/preview
  // manager that injects PORT for the frontend.
  port: num('API_PORT', 8787),
  /** When set, serve the built frontend (web/dist) from this path same-origin
   *  (production single-service). Unset in dev — Vite serves the frontend. */
  webDist: env.WEB_DIST ?? '',
  // Production default: live (real chain RPCs + CEX reference). Set
  // DATA_SOURCE=sim to run the fully offline deterministic simulator instead.
  source: (env.DATA_SOURCE?.toLowerCase() === 'sim' ? 'sim' : 'live') as SourcePref,

  chainRpc,

  // Binance spot — the CEX reference. Defaults are Binance's OFFICIAL public
  // market-data mirror (binance.vision): identical engine data + the same
  // REST/WS interfaces, but NOT geo-blocked — api.binance.com returns HTTP 451
  // from US IPs. We only consume public market data.
  binanceRest: env.BINANCE_REST_URL ?? 'https://data-api.binance.vision',
  binanceWs: env.BINANCE_WS_URL ?? 'wss://data-stream.binance.vision',

  /** Binance taker fee (bps) for the benchmark — default VIP9 (2.25 bps),
   *  Binance's top published spot tier (the advanced-trader benchmark). */
  binanceTakerBps: num('BINANCE_TAKER_BPS', 2.25),
  quoteIntervalMs: num('QUOTE_INTERVAL_MS', 1000),

  sizesUsd: [...SIZES_USD],

  /** Periodic re-discovery cadence (ms) — re-runs each adapter's discover() so
   *  mid-run/missed pool state self-heals from its authoritative source. */
  rediscoverMs: num('REDISCOVER_MS', 600_000),
} as const;

export type Config = typeof config;
