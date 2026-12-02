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

/** Alchemy network slug per chain (https://<slug>.g.alchemy.com/v2/<key>). */
const ALCHEMY_SLUG: Partial<Record<ChainId, string>> = {
  arbitrum: 'arb-mainnet',
  base: 'base-mainnet',
  bsc: 'bnb-mainnet',
  solana: 'solana-mainnet',
  robinhood: 'robinhood-mainnet',
};

/** Per-chain RPC endpoints. Priority: RPC_HTTP_URL_<CHAIN> env override →
 *  Alchemy (when ALCHEMY_API_KEY is set) → the chain's keyless public endpoint.
 *  The public endpoints stay in the backup list so an Alchemy outage degrades
 *  instead of taking the chain down. */
function chainRpc(id: ChainId): ChainRpcConfig {
  const key = id.toUpperCase();
  const alchemyKey = env.ALCHEMY_API_KEY;
  const slug = ALCHEMY_SLUG[id];
  const alchemy = alchemyKey && slug ? `https://${slug}.g.alchemy.com/v2/${alchemyKey}` : undefined;
  const http = env[`RPC_HTTP_URL_${key}`] || alchemy || CHAINS[id].publicRpc;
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

  // Coinbase Exchange — the second reference source (public market data).
  coinbaseRest: env.COINBASE_REST_URL ?? 'https://api.exchange.coinbase.com',
  coinbaseWs: env.COINBASE_WS_URL ?? 'wss://ws-feed.exchange.coinbase.com',
  // OKX and Kraken — the third and fourth reference sources (public market data).
  okxRest: env.OKX_REST_URL ?? 'https://www.okx.com',
  okxWs: env.OKX_WS_URL ?? 'wss://ws.okx.com:8443/ws/v5/public',
  krakenRest: env.KRAKEN_REST_URL ?? 'https://api.kraken.com',
  krakenWs: env.KRAKEN_WS_URL ?? 'wss://ws.kraken.com/v2',
  /** how far apart (bps) the reference sources may be before the composite
   *  leaves the furthest one out. */
  refDivergenceBps: num('REF_DIVERGENCE_BPS', 10),

  /** Binance taker fee (bps) for the benchmark — default VIP9 (2.25 bps),
   *  Binance's top published spot tier (the advanced-trader benchmark). */
  binanceTakerBps: num('BINANCE_TAKER_BPS', 2.25),
  quoteIntervalMs: num('QUOTE_INTERVAL_MS', 5000),

  /** PostgreSQL connection for the snapshot store. Required for the live
   *  source; unused by DATA_SOURCE=sim (which keeps its ticks in memory). */
  databaseUrl: env.DATABASE_URL ?? '',
  /** LIVE_STREAM=1 also runs the 5-second quote poller + WS stream. Off by
   *  default: the dashboard reads 15-minute snapshots, not the stream. */
  liveStream: env.LIVE_STREAM === '1',
  /** TICK_ON_BOOT=1 collects the CURRENT quarter hour's tick immediately at
   *  boot (when it is not stored yet) instead of waiting for the next
   *  boundary — for development and first runs. */
  tickOnBoot: env.TICK_ON_BOOT === '1',

  sizesUsd: [...SIZES_USD],

  /** Periodic re-discovery cadence (ms) — re-runs each adapter's discover() so
   *  mid-run/missed pool state self-heals from its authoritative source. */
  rediscoverMs: num('REDISCOVER_MS', 600_000),

  /** Quote-fidelity verification cadence (ms) for API-quoted venues: how often
   *  a venue's live quote is re-executed as a full transaction SIMULATION and
   *  the divergence recorded (venues/verify.ts). 0 disables. */
  verifyIntervalMs: num('VERIFY_INTERVAL_MS', 600_000),
  /** Shortfall (bps, simulated fill vs quote) at which a fidelity sample raises
   *  a warn note. Below it, samples only stamp rows. */
  verifyWarnBps: num('VERIFY_WARN_BPS', 5),
} as const;

export type Config = typeof config;
