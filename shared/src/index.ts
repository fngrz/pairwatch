/**
 * @mpamm/shared — the contract between the backend service and the frontend.
 *
 * Everything the frontend renders flows through these types. The backend
 * produces them from either real chain RPCs + the CEX reference (LiveDataSource)
 * or the simulator (SimDataSource); the frontend never knows which.
 */

// ──────────────────────────────────────────────────────────────────────────
// Chains
// ──────────────────────────────────────────────────────────────────────────

export type ChainId = 'arbitrum' | 'base' | 'bsc' | 'solana' | 'robinhood';

export interface ChainSpec {
  id: ChainId;
  name: string;
  /** which VM family — decides the RPC client the core builds for the chain. */
  vm: 'evm' | 'svm';
  /** numeric EVM chain id (boot sanity-checked against every RPC endpoint);
   *  absent for non-EVM chains. */
  evmId?: number;
  /** native gas token symbol (display only). */
  nativeSymbol: string;
  /** default public RPC — rate-limited but keyless; override per chain via
   *  RPC_HTTP_URL_<CHAIN> (e.g. RPC_HTTP_URL_ARBITRUM). */
  publicRpc: string;
  /** default failover endpoint behind the primary (a DIFFERENT operator, so a
   *  provider outage/rate-limit degrades instead of freezing the chain). */
  backupRpc: string;
}

export const CHAINS: Record<ChainId, ChainSpec> = {
  arbitrum: { id: 'arbitrum', name: 'Arbitrum', vm: 'evm', evmId: 42161, nativeSymbol: 'ETH', publicRpc: 'https://arb1.arbitrum.io/rpc', backupRpc: 'https://arbitrum-one-rpc.publicnode.com' },
  base: { id: 'base', name: 'Base', vm: 'evm', evmId: 8453, nativeSymbol: 'ETH', publicRpc: 'https://mainnet.base.org', backupRpc: 'https://base-rpc.publicnode.com' },
  bsc: { id: 'bsc', name: 'BNB Chain', vm: 'evm', evmId: 56, nativeSymbol: 'BNB', publicRpc: 'https://bsc-dataseed.bnbchain.org', backupRpc: 'https://bsc-rpc.publicnode.com' },
  solana: { id: 'solana', name: 'Solana', vm: 'svm', nativeSymbol: 'SOL', publicRpc: 'https://api.mainnet-beta.solana.com', backupRpc: 'https://solana-rpc.publicnode.com' },
  robinhood: { id: 'robinhood', name: 'Robinhood', vm: 'evm', evmId: 4663, nativeSymbol: 'ETH', publicRpc: 'https://rpc.mainnet.chain.robinhood.com', backupRpc: 'https://rpc.nodeflare.app/robinhood/public' },
};

export const CHAIN_IDS = Object.keys(CHAINS) as ChainId[];

/** Multicall3 — the canonical deterministic deployment, same address on
 *  Arbitrum, Base and BSC. */
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as const;

// ──────────────────────────────────────────────────────────────────────────
// Domain vocabulary
// ──────────────────────────────────────────────────────────────────────────

/** buy/sell of the base asset. */
export type Side = 'buy' | 'sell';

export type DataSourceMode = 'live' | 'sim';

/**
 * Venue identity — the composable unit. Every on-chain venue and CEX reference
 * is described by one of these, produced by its adapter on the backend and
 * shipped to the frontend so NOTHING about a venue is hardcoded in the core.
 *
 * `role: 'venue'` = a tracked on-chain venue. `role: 'reference'` = a CEX
 * benchmark (Binance). `role: 'baseline'` = a quote-only comparison band,
 * toggled OFF by default.
 */
export interface VenueMeta {
  /** stable key used everywhere as `QuoteRow.venueId` (e.g. 'uniswap-v3-arbitrum'). */
  id: string;
  /** display name (e.g. 'Uniswap v3'). */
  name: string;
  /** venue color per theme — the single source of truth for line/bar/swatch color. */
  color: { light: string; dark: string };
  kind: 'amm' | 'propamm' | 'clob' | 'vault' | 'cex';
  role: 'venue' | 'reference' | 'baseline';
  /** which chain this venue lives on (absent for CEX references). */
  chain?: ChainId;
  /** true when a reference venue is walked as a taker (order book + fee), not at mid. */
  taker?: boolean;
  /** first UTC day ('YYYY-MM-DD') this venue existed. */
  sinceUtc?: string;
}

// ──────────────────────────────────────────────────────────────────────────
// Token / asset / pair registries — the tracked universe
// ──────────────────────────────────────────────────────────────────────────

export interface TokenDeployment {
  /** EVM: 0x-hex ERC-20 address. Solana: base58 mint. */
  address: string;
  decimals: number;
}

export interface TokenInfo {
  symbol: string;
  /** USD stablecoin pegged to $1. */
  stable: boolean;
  /** CEX `<STABLE>USDT` cross symbol used to convert a USDT-quoted reference
   *  into THIS stable's terms (e.g. USDC → 'USDCUSDT', ~±10bps of real basis). */
  usdtCross?: string;
  /** the base ASSET this (non-stable) token represents when it is NOT the
   *  asset's canonical wrapper (e.g. cbBTC → 'BTC'). */
  baseAsset?: string;
  /** per-chain deployments (decimals vary per chain — e.g. Binance-Peg USDC is 18). */
  deployments: Partial<Record<ChainId, TokenDeployment>>;
}

export const TOKENS: Record<string, TokenInfo> = {
  USDC: {
    symbol: 'USDC', stable: true, usdtCross: 'USDCUSDT',
    deployments: {
      arbitrum: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 }, // Circle-native
      base: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },     // Circle-native
      bsc: { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },     // Binance-Peg
      solana: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 }, // Circle-native
    },
  },
  USDG: {
    // Paxos Global Dollar — Robinhood Chain's canonical USD stable (bridged
    // USDC arrives as USDG). No USDGUSDT CEX market; USDCUSDT is the closest
    // honest cross (both fully-reserved, 1:1-redeemable USD stables).
    symbol: 'USDG', stable: true, usdtCross: 'USDCUSDT',
    deployments: {
      robinhood: { address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', decimals: 6 },
    },
  },
  WSOL: {
    symbol: 'wSOL', stable: false,
    deployments: {
      solana: { address: 'So11111111111111111111111111111111111111112', decimals: 9 },
    },
  },
  WETH: {
    symbol: 'WETH', stable: false,
    deployments: {
      arbitrum: { address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', decimals: 18 },
      base: { address: '0x4200000000000000000000000000000000000006', decimals: 18 },
      bsc: { address: '0x2170Ed0880ac9A755fd29B2688956BD959F933F8', decimals: 18 },     // Binance-Peg ETH
      robinhood: { address: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', decimals: 18 },
    },
  },
  WBTC: {
    symbol: 'WBTC', stable: false,
    deployments: {
      arbitrum: { address: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', decimals: 8 },
    },
  },
  CBBTC: {
    symbol: 'cbBTC', stable: false, baseAsset: 'BTC',
    deployments: {
      base: { address: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', decimals: 8 },
    },
  },
  BTCB: {
    symbol: 'BTCB', stable: false, baseAsset: 'BTC',
    deployments: {
      bsc: { address: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', decimals: 18 },     // Binance-Peg BTC
    },
  },
  WBNB: {
    symbol: 'WBNB', stable: false,
    deployments: {
      bsc: { address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', decimals: 18 },
    },
  },
};

/** Which CEX benchmarks an asset — Binance only (all tracked bases have deep
 *  Binance spot books). */
export type CexId = 'binance';

/**
 * A tradeable BASE asset. A venue pool is `base`/`quote`, where `base` is one
 * of these assets (priced by its CEX) and `quote` is a USD stable.
 */
export interface AssetSpec {
  /** asset key, also used as `Pair.base` (e.g. 'ETH'|'BTC'|'BNB'). */
  key: string;
  symbol: string;
  /** canonical ERC-20 wrapper token key in TOKENS. */
  token: string;
  cex: CexId;
  /** the CEX spot symbol (e.g. 'ETHUSDT'). */
  cexSymbol: string;
  /** CEX wrapped/native basis symbol: the on-chain asset is a WRAPPED
   *  representation, so the reference is multiplied by this mid to show the
   *  CEX line in wrapped terms (BTC → 'WBTCBTC', ~−5bps live). Unset when
   *  wrap ≡ native (WETH, WBNB). */
  wrapBasisSymbol?: string;
}

export const ASSETS: Record<string, AssetSpec> = {
  ETH: { key: 'ETH', symbol: 'ETH', token: 'WETH', cex: 'binance', cexSymbol: 'ETHUSDT' },
  BTC: { key: 'BTC', symbol: 'BTC', token: 'WBTC', cex: 'binance', cexSymbol: 'BTCUSDT', wrapBasisSymbol: 'WBTCBTC' },
  BNB: { key: 'BNB', symbol: 'BNB', token: 'WBNB', cex: 'binance', cexSymbol: 'BNBUSDT' },
  SOL: { key: 'SOL', symbol: 'SOL', token: 'WSOL', cex: 'binance', cexSymbol: 'SOLUSDT' },
};

/** A tracked market: a base asset vs a stable quote. `symbol` is the display
 *  key used as `QuoteRow.market`. One market symbol is quoted by venues on ANY
 *  chain that trades the same product — that is what makes rows cross-chain
 *  comparable. Different wrappers of one asset are DISTINCT markets (WBTC vs
 *  cbBTC vs BTCB) so each gets its own honest reference basis. */
export interface Pair {
  symbol: string;
  /** base asset key (ASSETS). */
  base: string;
  /** quote stable token key (TOKENS). */
  quote: string;
  /** override the BASE asset's wrap-basis CEX symbol for THIS pair ('' = parity,
   *  e.g. cbBTC/BTCB which have no CEX basis market but 1:1 mint/redeem).
   *  undefined = inherit ASSETS[base].wrapBasisSymbol. */
  wrapBasisOverride?: string;
}

export const PAIRS: Pair[] = [
  { symbol: 'ETH/USDC', base: 'ETH', quote: 'USDC' },
  { symbol: 'ETH/USDG', base: 'ETH', quote: 'USDG' },
  { symbol: 'WBTC/USDC', base: 'BTC', quote: 'USDC' },
  { symbol: 'cbBTC/USDC', base: 'BTC', quote: 'USDC', wrapBasisOverride: '' },
  { symbol: 'BTCB/USDC', base: 'BTC', quote: 'USDC', wrapBasisOverride: '' },
  { symbol: 'BNB/USDC', base: 'BNB', quote: 'USDC' },
  { symbol: 'SOL/USDC', base: 'SOL', quote: 'USDC' },
];

/** Market symbols (derived from the pair registry). */
export const MARKETS: readonly string[] = PAIRS.map((p) => p.symbol);
export type Market = string;

/** pair-symbol display leg → TOKENS key ('ETH' → WETH, 'cbBTC' → CBBTC, …). */
export const DISPLAY_TOKEN: Record<string, string> = { ETH: 'WETH', WBTC: 'WBTC', cbBTC: 'CBBTC', BTCB: 'BTCB', BNB: 'WBNB', SOL: 'WSOL', USDG: 'USDG' };
export function tokenKeyForDisplay(displaySym: string): string {
  return DISPLAY_TOKEN[displaySym] ?? displaySym;
}

export function assetOf(baseKey: string): AssetSpec | undefined {
  return ASSETS[baseKey];
}
export function pairOf(symbol: string): Pair | undefined {
  return PAIRS.find((p) => p.symbol === symbol);
}
/** The REGISTERED pair for a (base asset, stable quote) combo. */
export function pairFor(baseKey: string, quoteSym: string): Pair | undefined {
  return PAIRS.find((p) => p.base === baseKey && p.quote === quoteSym);
}
/** The base asset denoted by a token KEY (WETH → ETH, CBBTC → BTC, …). */
export function assetForTokenKey(tokenKey: string): AssetSpec | undefined {
  const t = TOKENS[tokenKey];
  if (!t || t.stable) return undefined;
  if (t.baseAsset) return ASSETS[t.baseAsset];
  return Object.values(ASSETS).find((a) => a.token === tokenKey);
}

/** The BASE wrap-basis CEX symbol effective for a pair — the pair's override
 *  ('' = parity) or the base asset's default (WBTC → 'WBTCBTC'). */
export function wrapBasisFor(pair: Pair): string | undefined {
  const sym = pair.wrapBasisOverride !== undefined ? pair.wrapBasisOverride : ASSETS[pair.base]?.wrapBasisSymbol;
  return sym || undefined;
}
/** Which CEX benchmarks a base asset. */
export function cexForBase(_baseKey: string): CexId {
  return 'binance';
}

/** Notional sizes (USD) probed per pair×side in the exec matrix. */
export const SIZES_USD = [100, 1000, 10000, 100000] as const;

// ──────────────────────────────────────────────────────────────────────────
// Quotes (Execution view)
// ──────────────────────────────────────────────────────────────────────────

/** One realized quote for (venue, market, size). bid/ask are in bps vs the
 *  pair's CEX BBO mid; px is quote-per-base (stable per base asset). */
export interface QuoteRow {
  venueId: string;
  market: string;
  sizeUsd: number;
  bidBps: number;
  askBps: number;
  bidPx: number;
  askPx: number;
  /** ask − bid, the round-trip spread in bps. */
  spreadBps: number;
  /** false when the venue's liquidity exhausts before the full notional. */
  filledFull: boolean;
  /** true when only ONE side is executable at this size. */
  oneSided?: boolean;
  /** venue fee in bps; 0 for CLOB venues. */
  feeBps: number;
  /** realized cost vs the pair's CEX-AS-TAKER at this size, sign-normalized so
   *  positive = on-chain executes worse. Undefined for the CEX row itself. */
  cexAskBps?: number;
  cexBidBps?: number;
  ts: number;
}

/** The full quote matrix for one poll — replaced wholesale each tick. */
export interface QuoteSnapshot {
  ts: number;
  rows: QuoteRow[];
}

// ──────────────────────────────────────────────────────────────────────────
// Market state / service status
// ──────────────────────────────────────────────────────────────────────────

/** Per-chain RPC failover status. Labels only — endpoint URLs embed keys. */
export interface RpcStatus {
  active: string;
  degraded: boolean;
  down: boolean;
  degradedSinceTs?: number;
}

/** Per-chain liveness served in MarketState. */
export interface ChainStatus {
  id: ChainId;
  name: string;
  block: number;
  rpc?: RpcStatus;
}

// ──────────────────────────────────────────────────────────────────────────
// state.notes — developer-facing telemetry
// ──────────────────────────────────────────────────────────────────────────

export type NoteLevel = 'info' | 'warn';

export type NoteCode =
  // RPC failover breaker — labels only.
  | 'rpc.failover' | 'rpc.down' | 'rpc.recovered' | 'rpc.endpoint.dropped'
  // venue adapters: discovery, market coverage, quoting
  | 'venue.discovery' | 'venue.discovery.degraded' | 'venue.discovery.failed'
  | 'venue.market.unlisted' | 'venue.upgraded' | 'venue.quarantined'
  | 'venue.quote.unavailable' | 'venue.quote.recovered'
  | 'venue.foreign'
  // CEX reference feeds
  | 'reference.starved' | 'reference.recovered'
  // the data source itself
  | 'source.sim' | 'chain.down';

export const NOTE_LEVEL: Record<NoteCode, NoteLevel> = {
  'rpc.failover': 'warn', 'rpc.down': 'warn', 'rpc.recovered': 'info', 'rpc.endpoint.dropped': 'warn',
  'venue.discovery': 'info', 'venue.discovery.degraded': 'warn', 'venue.discovery.failed': 'warn',
  'venue.market.unlisted': 'warn', 'venue.upgraded': 'warn', 'venue.quarantined': 'warn',
  'venue.quote.unavailable': 'warn', 'venue.quote.recovered': 'info',
  'venue.foreign': 'warn',
  'reference.starved': 'warn', 'reference.recovered': 'info',
  'source.sim': 'info', 'chain.down': 'warn',
};

export interface StateNote {
  ts: number;
  level: NoteLevel;
  code: NoteCode;
  venue?: string;
  msg: string;
}

export interface MarketState {
  /** per-chain liveness: block heights + RPC failover health. */
  chains: ChainStatus[];
  /** Binance taker fee (bps) used for the reference walk. */
  takerBps: number;
  markets: string[];
  sizesUsd: number[];
  quoteCadenceMs: number;
  source: DataSourceMode;
  /** the venue registry — the frontend renders everything venue-related from
   *  this, so venues aren't hardcoded client-side. */
  venues: VenueMeta[];
  notes?: StateNote[];
}

// ──────────────────────────────────────────────────────────────────────────
// REST payloads + WS stream protocol
// ──────────────────────────────────────────────────────────────────────────

export interface MarketsResponse {
  state: MarketState;
  quotes: QuoteSnapshot;
}

export type StreamMessage =
  | { ch: 'state'; data: MarketState }
  | { ch: 'quotes'; data: QuoteSnapshot };

export const STREAM_PATH = '/stream';

/** Linear-interpolated percentile (p in [0,1]) — the ONE implementation shared
 *  by server and client math, so numbers never drift. */
export function percentile(arr: number[], p: number): number {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}
