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
  /** 'aggregator' = a router that splits one trade across venues (KyberSwap,
   *  0x): its row is what a trader gets by sending the size to it. */
  kind: 'amm' | 'propamm' | 'aggregator' | 'clob' | 'vault' | 'cex';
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
      solana: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 }, // Circle-native
    },
  },
  USDT: {
    // BNB Chain's depth is in USDT pairs (its USDC pools are thin), so BSC is
    // measured in USDT terms. No `usdtCross`: the Binance books ARE USDT.
    symbol: 'USDT', stable: true,
    deployments: {
      bsc: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },     // Binance-Peg BSC-USD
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
      // Wrapped BTC (Portal): Wormhole-bridged Ethereum WBTC — by far the deepest
      // wrapped BTC on Solana (~$28M liquidity on 2026-11-30, cbBTC ~$18M).
      solana: { address: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', decimals: 8 },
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
  // BNB Chain is quoted in USDT (user decision 2026-11-26)
  { symbol: 'ETH/USDT', base: 'ETH', quote: 'USDT' },
  { symbol: 'BTCB/USDT', base: 'BTC', quote: 'USDT', wrapBasisOverride: '' },
  { symbol: 'BNB/USDT', base: 'BNB', quote: 'USDT' },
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

/** Notional sizes (USD) probed per pair×side — the columns of the execution
 *  quality matrix. */
export const SIZES_USD = [10, 100, 1000, 5000, 10000, 25000, 50000, 100000] as const;

// ──────────────────────────────────────────────────────────────────────────
// Quotes (Execution view)
// ──────────────────────────────────────────────────────────────────────────

/** One path of an aggregator's route: the venue(s) it crosses, as the
 *  aggregator names them, and the share of the trade's input it carries. */
export interface RouteShare { venue: string; share: number }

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
  /** gas units the venue's own quoter measured for the swap behind each side
   *  (QuoterV2/V4Quoter `gasEstimate`). Absent when the venue reports none. */
  gasAsk?: number;
  gasBid?: number;
  /** aggregator rows: where each side's input was routed. */
  routeAsk?: RouteShare[];
  routeBid?: RouteShare[];
  /** QUOTE FIDELITY (API-quoted venues only): last measured divergence between
   *  the venue's quoted output and a full transaction SIMULATION of that quote,
   *  in bps — positive = the simulated fill delivered less than the quote
   *  promised. Sampled on a slow cadence (VERIFY_INTERVAL_MS), so `verifyTs`
   *  says when; absent for venues whose quotes ARE simulations (on-chain
   *  quoters) and for unsampled rows. */
  verifyBps?: number;
  /** an aggregator leg whose own transaction was executed in a simulation
   *  right after the quote: (quoted − simulated) / quoted, bps, per side. */
  verifyAskBps?: number;
  verifyBidBps?: number;
  /** when each simulated leg was quoted, and how long after that its
   *  transaction ran in the simulation (ms). */
  verifyAskQuoteTs?: number;
  verifyBidQuoteTs?: number;
  verifyAskDelayMs?: number;
  verifyBidDelayMs?: number;
  /** why a leg's transaction could not be simulated, or that it reverted. */
  verifyAskNote?: string;
  verifyBidNote?: string;
  verifyTs?: number;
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
  | 'venue.verify.divergence' | 'venue.verify.recovered' | 'venue.verify.unavailable'
  | 'venue.foreign' | 'venue.api.degraded'
  | 'venue.sim.divergence' | 'venue.sim.recovered' | 'venue.sim.unavailable'
  // CEX reference feeds
  | 'reference.starved' | 'reference.recovered' | 'reference.degraded'
  // the data source itself
  | 'source.sim' | 'chain.down' | 'chain.recovered'
  // the 15-minute snapshot collector
  | 'tick.complete' | 'tick.failed';

export const NOTE_LEVEL: Record<NoteCode, NoteLevel> = {
  'rpc.failover': 'warn', 'rpc.down': 'warn', 'rpc.recovered': 'info', 'rpc.endpoint.dropped': 'warn',
  'venue.discovery': 'info', 'venue.discovery.degraded': 'warn', 'venue.discovery.failed': 'warn',
  'venue.market.unlisted': 'warn', 'venue.upgraded': 'warn', 'venue.quarantined': 'warn',
  'venue.quote.unavailable': 'warn', 'venue.quote.recovered': 'info',
  'venue.verify.divergence': 'warn', 'venue.verify.recovered': 'info', 'venue.verify.unavailable': 'warn',
  'venue.foreign': 'warn', 'venue.api.degraded': 'warn',
  'venue.sim.divergence': 'warn', 'venue.sim.recovered': 'info', 'venue.sim.unavailable': 'warn',
  'reference.starved': 'warn', 'reference.recovered': 'info', 'reference.degraded': 'warn',
  'source.sim': 'info', 'chain.down': 'warn', 'chain.recovered': 'info',
  'tick.complete': 'info', 'tick.failed': 'warn',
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


// ──────────────────────────────────────────────────────────────────────────
// Execution quality snapshots — the 15-minute tick model
// ──────────────────────────────────────────────────────────────────────────

/** Tick cadence: one snapshot of every chain at :00/:15/:30/:45 UTC. */
export const TICK_INTERVAL_MS = 15 * 60_000;
/** A tick that has not finished by then is closed with what it has. */
export const TICK_TIME_LIMIT_MS = 5 * 60_000;
/** A swap simulation whose output differs from the quoter's by more than this
 *  (bps) is reported — the two should agree to rounding. */
export const SIM_DIVERGENCE_BPS = 0.5;
/** The KR target: percentile rank against the competition. */
export const KR_TARGET_PERCENTILE = 95;

/** the clock time a moment belongs to (floor to the quarter hour). */
export function tickFloor(ms: number): number {
  return Math.floor(ms / TICK_INTERVAL_MS) * TICK_INTERVAL_MS;
}

export type QuoteStatus = 'ok' | 'no_quote' | 'reverted' | 'partial' | 'no_reference' | 'out_of_band';
/** how the price was obtained: an on-chain quoter call, a full swap
 *  simulation (carries gas), or a venue/aggregator HTTP API. */
export type QuoteMethod = 'quoter' | 'swap_sim' | 'api_quote';
export type TickChainStatus = 'ok' | 'rpc_down' | 'partial';

/** One stored row: tick × venue × market × size × side. A FAILED quote is a
 *  row too (status + reason) — the dashboard explains an empty cell from it. */
export interface SnapshotQuote {
  chain: ChainId;
  venueId: string;
  venueKind: VenueMeta['kind'];
  market: string;
  sizeUsd: number;
  side: Side;
  /** quote per base; null when nothing was quoted. */
  px: number | null;
  /** the pair-terms CEX mid frozen at the start of the tick. */
  refMid: number | null;
  /** distance of the executable price from refMid, signed so LOWER IS BETTER:
   *  buy = px/mid − 1, sell = 1 − px/mid, in bps. */
  costBps: number | null;
  filledFull: boolean | null;
  feeBps: number | null;
  gasUsed: number | null;
  gasUsd: number | null;
  gasBps: number | null;
  /** the block every on-chain read of this row was pinned to (null for
   *  API-quoted venues and Solana, which cannot be pinned). */
  blockNumber: number | null;
  method: QuoteMethod;
  status: QuoteStatus;
  reason: string | null;
  /** aggregator rows: the route this side took (path → share of input). */
  route?: RouteShare[] | null;
  /** absent = a venue. 'baseline' = a comparison row that never takes part in
   *  the chain or venue figures (a router quoted without its propAMM sources);
   *  'cex' = a centralised exchange's order book walked at this size. */
  role?: BenchRole;
  /** an API quote whose transaction was EXECUTED in a simulation right after
   *  it was quoted: (quoted − simulated) / quoted in bps, positive = the swap
   *  returned less than the quote promised. Absent = not simulated. */
  verifyBps?: number | null;
  /** how long after the quote the simulation ran, ms. */
  verifyDelayMs?: number | null;
  /** `verifyBps` with the reference's own movement between the quote and the
   *  simulation taken out (a rising price costs a buy and helps a sell). The
   *  reference is recorded once a second, so a sub-second delay moves it
   *  little. Absent when the reference was not on record at both moments. */
  verifyNetBps?: number | null;
}

export type BenchRole = 'baseline' | 'cex';
/** the `chain` of a centralised exchange's rows. */
export const CEX_CHAIN = 'cex' as const;
/** a comparison row as served by /api/benchmarks: a SnapshotQuote whose chain
 *  may be the pseudo-chain 'cex'. */
export type BenchQuote = Omit<SnapshotQuote, 'chain'> & { chain: ChainId | typeof CEX_CHAIN; tickTs: number };

export interface TickInfo {
  /** the clock time of the tick (epoch ms, a quarter hour UTC). */
  tickTs: number;
  startedAt: number;
  finishedAt: number | null;
  complete: boolean;
  /** when the CEX reference mids were read (reference-timing risk: compare
   *  with each chain's blockTs). */
  refReadAt: number | null;
}

/** How one market's reference mid was formed at one moment: the composite and
 *  the per-source pair-terms mids behind it (null = that source had none). */
/** the exchanges the reference is formed from, in order of preference (the
 *  first live one is used when no two sources agree). */
export const REF_SOURCES = ['binance', 'coinbase', 'okx', 'kraken'] as const;
export type RefSource = (typeof REF_SOURCES)[number];
export const REF_SOURCE_NAME: Record<RefSource, string> = { binance: 'Binance', coinbase: 'Coinbase', okx: 'OKX', kraken: 'Kraken' };

export interface RefDetail {
  mid: number;
  /** each source's own pair-terms mid at that moment; null = it had none. */
  sources: Record<RefSource, number | null>;
  /** ok = the live sources agree, their median is used · single = one source
   *  only · diverged = some source was further from the rest than the
   *  threshold and was left out (`outliers`). */
  status: 'ok' | 'single' | 'diverged';
  outliers?: RefSource[];
}

export interface TickChain {
  chain: ChainId;
  /** EVM block number, or the Solana slot. */
  blockNumber: number | null;
  blockTs: number | null;
  status: TickChainStatus;
  reason: string | null;
  /** JSON-RPC requests this chain's tick cost. */
  rpcCalls: number | null;
  /** the moment the chain's reference was read AT — its block's timestamp. */
  refTs?: number | null;
  /** per market, how the reference at `refTs` was formed. */
  refs?: Record<string, RefDetail> | null;
}

export interface SnapshotResponse {
  tick: TickInfo | null;
  chains: TickChain[];
  rows: SnapshotQuote[];
}

/** A PRODUCT is what is compared ACROSS chains: every registered pair of one
 *  base asset. Exact pairs barely overlap between chains (ETH/USDG exists only
 *  on Robinhood Chain, cbBTC only on Base), but each pair's cost is measured
 *  against its OWN pair-terms reference, so costs of one base asset are
 *  like-for-like across its pairs. */
export interface Product {
  /** base asset key ('ETH'). */
  id: string;
  label: string;
  markets: string[];
}

/** product id of the per-chain gas-token comparison. */
export const NATIVE_PRODUCT = 'GAS';

export const PRODUCTS: Product[] = (() => {
  const out: Product[] = [];
  for (const p of PAIRS) {
    let prod = out.find((x) => x.id === p.base);
    if (!prod) { prod = { id: p.base, label: `${p.base} / USD`, markets: [] }; out.push(prod); }
    prod.markets.push(p.symbol);
  }
  // Each chain's GAS TOKEN against USD: the one asset every chain trades
  // deeply, and the only like-for-like row for a chain whose native asset no
  // other chain lists (SOL). ETH chains contribute their ETH pair, BNB Chain
  // BNB, Solana SOL. Listed first: it is the comparison that covers every chain.
  const native = PAIRS.filter((p) => CHAIN_IDS.some((c) => {
    const [b, q] = p.symbol.split('/');
    return CHAINS[c].nativeSymbol === p.base && !!TOKENS[tokenKeyForDisplay(b)]?.deployments[c] && !!TOKENS[tokenKeyForDisplay(q)]?.deployments[c];
  })).map((p) => p.symbol);
  if (native.length) out.unshift({ id: NATIVE_PRODUCT, label: 'Gas token / USD', markets: native });
  return out;
})();

export function productOf(market: string): Product | undefined {
  return PRODUCTS.find((p) => p.markets.includes(market));
}
/** the markets a `market=` query key denotes: a product id ('ETH'), an exact
 *  pair ('ETH/USDC'), or nothing (= every market). */
export function marketsForKey(key: string | undefined): string[] {
  if (!key) return [...MARKETS];
  const prod = PRODUCTS.find((p) => p.id === key);
  if (prod) return prod.markets;
  return MARKETS.includes(key) ? [key] : [];
}

/** registered pairs whose BOTH legs are deployed on a chain — the markets a
 *  venue there is expected to quote. */
export function pairsOnChain(chain: ChainId): string[] {
  return PAIRS.filter((p) => {
    const [b, q] = p.symbol.split('/');
    return !!TOKENS[tokenKeyForDisplay(b)]?.deployments[chain] && !!TOKENS[tokenKeyForDisplay(q)]?.deployments[chain];
  }).map((p) => p.symbol);
}

/** One venue × market × size at one tick, both sides folded together. */
export interface VenueCell {
  venueId: string;
  chain: ChainId;
  venueKind: VenueMeta['kind'];
  market: string;
  sizeUsd: number;
  buyCost: number | null;
  sellCost: number | null;
  /** (buy + sell) / 2, gas included — only when BOTH sides fill the full size. */
  cellCost: number | null;
  /** mean gas cost of the two sides in bps, when both were measured. */
  gasBps: number | null;
  /** each side's own gas (bps) and whether that side ALONE is a full fill with
   *  a cost — what the per-side chain rule picks from. */
  buyGasBps: number | null;
  sellGasBps: number | null;
  buyOk: boolean;
  sellOk: boolean;
  /** 'ok', or the status of the side that keeps the cell empty. */
  status: QuoteStatus;
  reason: string | null;
}

const cellKey = (r: { venueId: string; market: string; sizeUsd: number }) => `${r.venueId}|${r.market}|${r.sizeUsd}`;

/**
 * Fold a tick's rows into venue cells. Cost ALWAYS includes gas: each side's
 * gas cost (bps of the size) is added to its price cost, and a cell with no
 * gas measurement is EMPTY (with the reason) rather than compared gas-free
 * against cells that carry gas. `includeGas: false` exists for tests and
 * diagnostics only — no view uses it.
 */
export function venueCells(rows: readonly SnapshotQuote[], opts: { includeGas?: boolean } = {}): VenueCell[] {
  const includeGas = opts.includeGas ?? true;
  const sides = new Map<string, { buy?: SnapshotQuote; sell?: SnapshotQuote }>();
  for (const r of rows) {
    const k = cellKey(r);
    const s = sides.get(k) ?? {};
    s[r.side] = r;
    sides.set(k, s);
  }
  const out: VenueCell[] = [];
  for (const { buy, sell } of sides.values()) {
    const any = (buy ?? sell)!;
    const cost = (r?: SnapshotQuote): number | null => {
      if (!r || r.costBps == null) return null;
      if (!includeGas) return r.costBps;
      return r.gasBps == null ? null : r.costBps + r.gasBps;
    };
    const buyCost = cost(buy), sellCost = cost(sell);
    let status: QuoteStatus = 'ok';
    let reason: string | null = null;
    for (const [name, r] of [['buy', buy], ['sell', sell]] as const) {
      if (r && r.status === 'ok') continue;
      status = r?.status ?? 'no_quote';
      reason = `${name}: ${r?.reason ?? (r ? r.status : 'no row for this side')}`;
      break;
    }
    if (status === 'ok' && includeGas && (buyCost == null || sellCost == null)) {
      status = 'no_quote';
      reason = 'no gas measurement for this venue';
    }
    const gasBps = buy?.gasBps != null && sell?.gasBps != null ? (buy.gasBps + sell.gasBps) / 2 : null;
    out.push({
      venueId: any.venueId, chain: any.chain, venueKind: any.venueKind, market: any.market, sizeUsd: any.sizeUsd,
      buyCost, sellCost,
      cellCost: status === 'ok' && buyCost != null && sellCost != null ? (buyCost + sellCost) / 2 : null,
      gasBps, buyGasBps: buy?.gasBps ?? null, sellGasBps: sell?.gasBps ?? null,
      buyOk: buy?.status === 'ok' && buyCost != null, sellOk: sell?.status === 'ok' && sellCost != null,
      status, reason,
    });
  }
  return out;
}

/** competition ranking over a list of costs: 1 = lowest, ties share a rank. */
export function rankOf(cost: number, all: readonly number[]): number {
  return 1 + all.filter((c) => c < cost).length;
}

/**
 * KR percentile of one venue against THE COMPETITION: the share of the OTHER
 * venues in the population whose cost is strictly higher (worse). The venue
 * itself is not part of its own competition — counted in, the best of N venues
 * could never exceed (N−1)/N and a 95 target would be unreachable below 20
 * venues. null when there is no competition to rank against.
 */
export function competitionPercentile(cost: number, others: readonly number[]): number | null {
  if (!others.length) return null;
  return (100 * others.filter((c) => c > cost).length) / others.length;
}

/** One chain × size cell of the chain cost matrix. */
export interface ChainCell {
  chain: ChainId;
  sizeUsd: number;
  /** the chain cost. Last snapshot: the lowest cell cost of the chain's venues
   *  that fill the full size. Windowed: the MEDIAN over the window's snapshots
   *  of that per-snapshot best cost. */
  cost: number | null;
  /** the venue that sets the cost (last snapshot only; null when windowed).
   *  Under the per-side rule this is the BUY side's venue. */
  venueId: string | null;
  market: string | null;
  /** the SELL side's venue and pair — the same as venueId/market under the
   *  one-venue rule, and whenever one venue is cheapest on both sides. */
  sellVenueId: string | null;
  sellMarket: string | null;
  /** what each of those two venues costs on ITS side, gas included (last
   *  snapshot only): `cost` is their mean, so the cell can show the two
   *  figures it is made of. null when windowed. */
  buyCost: number | null;
  sellCost: number | null;
  /** the gas part of `cost`, bps (windowed: the median of the best venue's gas). */
  gasBps: number | null;
  /** windowed only: snapshots in which the chain filled this size / snapshots
   *  in the window. */
  filled?: number;
  total?: number;
  /** rank among the chains in this size column (1 = best). */
  rank: number | null;
  /** distance from the best chain in the column, bps. */
  deltaBest: number | null;
  /** why the cell is empty. */
  reason: string | null;
}

/** which venue classes take part: every class, or one (like-for-like). */
export type KindFilter = 'all' | VenueMeta['kind'];

export type ChainMatrix = Record<string, Record<number, ChainCell>>;

const sizeText = (s: number): string => (s >= 1000 ? `$${s / 1000}k` : `$${s}`);
const kindOk = (c: VenueCell, kind: KindFilter): boolean => kind === 'all' || c.venueKind === kind;

/** rank each size column over the chains that have a cost (in place). */
function rankColumns(m: ChainMatrix, chainIds: readonly ChainId[], sizes: readonly number[]): ChainMatrix {
  for (const size of sizes) {
    const costs = chainIds.map((c) => m[c][size].cost).filter((c): c is number => c != null);
    if (!costs.length) continue;
    const min = Math.min(...costs);
    for (const chain of chainIds) {
      const cell = m[chain][size];
      if (cell.cost == null) continue;
      cell.rank = rankOf(cell.cost, costs);
      cell.deltaBest = cell.cost - min;
    }
  }
  return m;
}

/**
 * How a chain's cost is taken from its venues.
 *  - 'per-side' (default): the cheapest BUY and the cheapest SELL on the chain,
 *    each ranked with its gas, averaged — what a router does, since a trader
 *    buying does not care where selling is cheapest. The two sides may be
 *    different venues.
 *  - 'one-venue': the single venue with the lowest two-sided cost.
 */
export type ChainRule = 'per-side' | 'one-venue';
export const CHAIN_RULES: readonly ChainRule[] = ['per-side', 'one-venue'];

export interface ChainBest { cost: number; gasBps: number | null; buy: VenueCell; sell: VenueCell }

/** the chain's cost at one size among `cells` (already one chain). */
export function chainBest(cells: readonly VenueCell[], size: number, rule: ChainRule = 'per-side'): ChainBest | undefined {
  if (rule === 'one-venue') {
    let best: VenueCell | undefined;
    for (const c of cells) if (c.sizeUsd === size && c.cellCost != null && (!best || c.cellCost < best.cellCost!)) best = c;
    return best ? { cost: best.cellCost!, gasBps: best.gasBps, buy: best, sell: best } : undefined;
  }
  let buy: VenueCell | undefined, sell: VenueCell | undefined;
  for (const c of cells) {
    if (c.sizeUsd !== size) continue;
    if (c.buyOk && (!buy || c.buyCost! < buy.buyCost!)) buy = c;
    if (c.sellOk && (!sell || c.sellCost! < sell.sellCost!)) sell = c;
  }
  if (!buy || !sell) return undefined;
  return {
    cost: (buy.buyCost! + sell.sellCost!) / 2,
    gasBps: buy.buyGasBps != null && sell.sellGasBps != null ? (buy.buyGasBps + sell.sellGasBps) / 2 : null,
    buy, sell,
  };
}

/**
 * The matrix at ONE snapshot: per chain × size, the chain's cost under `rule`,
 * ranked within each size column. `cells` must already be restricted to the
 * product's markets.
 */
export function chainMatrix(
  cells: readonly VenueCell[],
  chains: readonly TickChain[],
  chainIds: readonly ChainId[],
  sizes: readonly number[],
  kind: KindFilter = 'all',
  rule: ChainRule = 'per-side',
): ChainMatrix {
  const out: ChainMatrix = {};
  for (const chain of chainIds) {
    out[chain] = {};
    const status = chains.find((c) => c.chain === chain);
    const onChain = cells.filter((c) => c.chain === chain);
    const ofKind = onChain.filter((c) => kindOk(c, kind));
    for (const size of sizes) {
      const best = chainBest(ofKind, size, rule);
      let reason: string | null = null;
      if (!best) {
        if (status?.status === 'rpc_down') reason = status.reason ?? 'RPC down at this tick';
        else if (!onChain.length) reason = 'pair not traded on this chain';
        else if (!ofKind.length) reason = `no ${kind} venue is tracked for this pair on this chain`;
        else {
          const why = [...new Set(ofKind.filter((c) => c.sizeUsd === size).map((c) => c.reason).filter((r): r is string => !!r))].slice(0, 3);
          reason = `no venue fills ${sizeText(size)}${why.length ? ` — ${why.join('; ')}` : ''}`;
        }
      }
      out[chain][size] = {
        chain, sizeUsd: size,
        cost: best?.cost ?? null, venueId: best?.buy.venueId ?? null, market: best?.buy.market ?? null,
        sellVenueId: best?.sell.venueId ?? null, sellMarket: best?.sell.market ?? null,
        buyCost: best?.buy.buyCost ?? null, sellCost: best?.sell.sellCost ?? null,
        gasBps: best?.gasBps ?? null, rank: null, deltaBest: null, reason,
      };
    }
  }
  return rankColumns(out, chainIds, sizes);
}

/**
 * The matrix over a WINDOW of snapshots: per chain × size, the median over the
 * window of each snapshot's chain cost (under `rule`). One good moment cannot flatter a
 * chain here — the median is where it usually sits.
 *
 * `ticks` holds one entry per COMPLETE snapshot in the window (its venue
 * cells, product-restricted), including snapshots with nothing for a chain: a
 * snapshot where the chain could not fill the size counts against its
 * coverage. A chain that filled the size in fewer than half the snapshots gets
 * no value — a median over a sliver of the window is not comparable with one
 * over all of it.
 */
export function windowMatrix(
  ticks: readonly (readonly VenueCell[])[],
  chainIds: readonly ChainId[],
  sizes: readonly number[],
  kind: KindFilter = 'all',
  rule: ChainRule = 'per-side',
): ChainMatrix {
  const total = ticks.length;
  const out: ChainMatrix = {};
  for (const chain of chainIds) {
    out[chain] = {};
    const perTick = ticks.map((cells) => cells.filter((c) => c.chain === chain));
    const traded = perTick.some((cells) => cells.length > 0);
    const perTickKind = perTick.map((cells) => cells.filter((c) => kindOk(c, kind)));
    const anyKind = perTickKind.some((cells) => cells.length > 0);
    for (const size of sizes) {
      const costs: number[] = [];
      const gases: number[] = [];
      for (const cells of perTickKind) {
        const best = chainBest(cells, size, rule);
        if (!best) continue;
        costs.push(best.cost);
        if (best.gasBps != null) gases.push(best.gasBps);
      }
      const enough = costs.length > 0 && costs.length * 2 >= total;
      let reason: string | null = null;
      if (!enough) {
        if (!total) reason = 'no snapshot in this window';
        else if (!traded) reason = 'pair not traded on this chain';
        else if (!anyKind) reason = `no ${kind} venue is tracked for this pair on this chain`;
        else reason = `filled ${sizeText(size)} in only ${costs.length} of ${total} snapshots — too few for a median`;
      }
      out[chain][size] = {
        chain, sizeUsd: size,
        cost: enough ? percentile(costs, 0.5) : null, venueId: null, market: null, sellVenueId: null, sellMarket: null, buyCost: null, sellCost: null,
        gasBps: enough && gases.length ? percentile(gases, 0.5) : null,
        filled: costs.length, total, rank: null, deltaBest: null, reason,
      };
    }
  }
  return rankColumns(out, chainIds, sizes);
}

/** GET /api/matrix — the windowed chain cost matrix for one product. */
/** One venue × size over a window of snapshots. */
export interface VenueWindowCell {
  /** median cell cost over the snapshots the venue filled; null under half coverage. */
  cost: number | null;
  /** medians of each side over the same snapshots (gas included). */
  buyCost: number | null;
  sellCost: number | null;
  /** snapshots in which the venue filled this size / snapshots in the window. */
  filled: number;
  total: number;
}
/** keyed `${venueId}|${market}` → size → cell. */
export type VenueMatrix = Record<string, Record<number, VenueWindowCell>>;

/**
 * The per-venue counterpart of `windowMatrix`: for each venue × market × size,
 * the MEDIAN cell cost over a window of snapshots — where the venue usually
 * sits, not its best moment. Same coverage rule: a venue that filled a size
 * in under half the window's snapshots has no value there.
 */
export type WindowStat = 'median' | 'best' | 'worst';
export function venueWindowMatrix(ticks: readonly (readonly VenueCell[])[], sizes: readonly number[], stat: WindowStat = 'median'): VenueMatrix {
  // median: where the venue usually sits (needs half coverage to mean anything).
  // best / worst: its lowest / highest cost in the window (one snapshot is enough).
  const pick = (xs: number[]): number => (stat === 'median' ? percentile(xs, 0.5) : stat === 'best' ? Math.min(...xs) : Math.max(...xs));
  const total = ticks.length;
  const acc = new Map<string, Map<number, { cost: number[]; buy: number[]; sell: number[] }>>();
  for (const cells of ticks) {
    for (const c of cells) {
      const key = `${c.venueId}|${c.market}`;
      let bySize = acc.get(key);
      if (!bySize) { bySize = new Map(); acc.set(key, bySize); }
      let a = bySize.get(c.sizeUsd);
      if (!a) { a = { cost: [], buy: [], sell: [] }; bySize.set(c.sizeUsd, a); }
      if (c.cellCost == null) continue;
      a.cost.push(c.cellCost);
      if (c.buyCost != null) a.buy.push(c.buyCost);
      if (c.sellCost != null) a.sell.push(c.sellCost);
    }
  }
  const out: VenueMatrix = {};
  for (const [key, bySize] of acc) {
    out[key] = {};
    for (const size of sizes) {
      const a = bySize.get(size) ?? { cost: [], buy: [], sell: [] };
      const enough = a.cost.length > 0 && (stat !== 'median' || a.cost.length * 2 >= total);
      out[key][size] = {
        cost: enough ? pick(a.cost) : null,
        buyCost: enough && a.buy.length ? pick(a.buy) : null,
        sellCost: enough && a.sell.length ? pick(a.sell) : null,
        filled: a.cost.length, total,
      };
    }
  }
  return out;
}

export interface VenueMatrixResponse {
  market: string;
  from: number;
  to: number;
  /** complete snapshots in the window. */
  ticks: number;
  venues: VenueMatrix;
}

export interface MatrixResponse {
  market: string;
  from: number;
  to: number;
  /** complete snapshots in the window. */
  ticks: number;
  matrix: ChainMatrix;
}

/** The KR reading for one chain at one product × size. */
export interface KrCell {
  product: string;
  sizeUsd: number;
  chain: ChainId;
  /** the chain's best venue in this cell. */
  venueId: string;
  cost: number;
  /** null when the chain's best venue has no competition in this cell. */
  percentile: number | null;
  /** how many venues it was ranked against. */
  competitors: number;
}

/**
 * KR percentile of the BEST venue on `chain`, for every product × size where
 * the chain has a venue filling the full size. Population (v1 definition): all
 * venues on all chains that fill the full size for that product × size.
 */
export function krCells(cells: readonly VenueCell[], chain: ChainId, sizes: readonly number[], products: readonly Product[] = PRODUCTS): KrCell[] {
  const out: KrCell[] = [];
  for (const product of products) {
    for (const size of sizes) {
      const pop = cells.filter((c) => c.sizeUsd === size && c.cellCost != null && product.markets.includes(c.market));
      let best: VenueCell | undefined;
      for (const c of pop) if (c.chain === chain && (!best || c.cellCost! < best.cellCost!)) best = c;
      if (!best) continue;
      const others = pop.filter((c) => c !== best).map((c) => c.cellCost!);
      out.push({
        product: product.id, sizeUsd: size, chain, venueId: best.venueId, cost: best.cellCost!,
        percentile: competitionPercentile(best.cellCost!, others), competitors: others.length,
      });
    }
  }
  return out;
}

/** One tick of /api/history: chain cost per chain and cell cost per venue. */
export interface HistoryPoint {
  tickTs: number;
  chains: Partial<Record<ChainId, number | null>>;
  /** keyed `${venueId}|${market}`. */
  venues: Record<string, number | null>;
}

export interface HistoryResponse {
  market: string;
  sizeUsd: number;
  points: HistoryPoint[];
}

export interface MetaResponse {
  source: DataSourceMode;
  chains: { id: ChainId; name: string }[];
  venues: VenueMeta[];
  markets: string[];
  products: Product[];
  sizesUsd: number[];
  tickIntervalMs: number;
  /** whether the 5-second quote stream is running (LIVE_STREAM=1). */
  liveStream: boolean;
  /** per router (source id): the liquidity sources counted as propAMMs and
   *  excluded in the with/without comparison. */
  propAmmLists?: Record<string, readonly string[]>;
}

// ──────────────────────────────────────────────────────────────────────────
// Comparisons that are not venues: routers with and without propAMMs, router
// quotes against their simulated transaction, and centralised exchanges
// ──────────────────────────────────────────────────────────────────────────

/**
 * Taker-fee schedules, in bps of the trade, at three kinds of account: a new
 * one (`entry`), one trading about $1M a month (`mid`), and the top published
 * volume tier (`top`). CEX rows are stored WITHOUT a fee; a view adds a tier's.
 * Also written to the `cex_fees` table at boot, for anyone redoing the maths.
 * Read 2026-12-11 (the entry and top figures first on 2026-12-04):
 *  - Binance: binance.com/en/fee/schedule, no BNB discount. VIP 1 ($1M) pays
 *    the same 10 bps as a regular account; VIP 9 pays 2.3.
 *  - Kraken Pro: kraken.com/pro/fees — tier 1, tier 9 ($1M+), tier 17 ($500M+).
 *  - OKX: its fee-adjustment notice of 2026-09-09 — Regular, VIP 1, VIP 8.
 *  - Coinbase Advanced (US): third-party trackers only — Coinbase shows its
 *    schedule to signed-in users — so its row is UNCONFIRMED.
 */
export const CEX_FEE_TIERS = ['entry', 'mid', 'top'] as const;
export type CexTier = (typeof CEX_FEE_TIERS)[number];
export interface CexFeeSchedule {
  source: string;
  readOn: string;
  /** false = not read from the exchange's own page. */
  confirmed: boolean;
  tiers: Record<CexTier, { bps: number; volume: string }>;
}
export const CEX_FEE_SCHEDULE: Record<RefSource, CexFeeSchedule> = {
  binance: { source: 'binance.com/en/fee/schedule', readOn: '2026-12-11', confirmed: true,
    tiers: { entry: { bps: 10, volume: 'under $1M' }, mid: { bps: 10, volume: '$1M+ (VIP 1)' }, top: { bps: 2.3, volume: '$4B+ (VIP 9)' } } },
  coinbase: { source: 'third-party trackers of the US Advanced schedule', readOn: '2026-12-11', confirmed: false,
    tiers: { entry: { bps: 90, volume: 'under $10K' }, mid: { bps: 10, volume: '$1M+ (VIP 1)' }, top: { bps: 2, volume: '$1B+ (VIP 8)' } } },
  okx: { source: 'okx.com fee-adjustment notice, 2026-09-09', readOn: '2026-12-11', confirmed: true,
    tiers: { entry: { bps: 10, volume: 'under $1M' }, mid: { bps: 8, volume: '$1M+ (VIP 1)' }, top: { bps: 2, volume: '$1B+ (VIP 8)' } } },
  kraken: { source: 'kraken.com/pro/fees', readOn: '2026-12-11', confirmed: true,
    tiers: { entry: { bps: 80, volume: 'under $2.5K' }, mid: { bps: 18, volume: '$1M+ (tier 9)' }, top: { bps: 5, volume: '$500M+ (tier 17)' } } },
};
/** the fee alone, per exchange and tier. */
export const CEX_TAKER_FEE_BPS = Object.fromEntries(REF_SOURCES.map((ex) => [ex, {
  entry: CEX_FEE_SCHEDULE[ex].tiers.entry.bps, mid: CEX_FEE_SCHEDULE[ex].tiers.mid.bps, top: CEX_FEE_SCHEDULE[ex].tiers.top.bps,
}])) as Record<RefSource, Record<CexTier, number>>;
export type CexFeeTier = 'none' | CexTier;
export const cexFeeBps = (exchange: RefSource, tier: CexFeeTier): number => (tier === 'none' ? 0 : CEX_TAKER_FEE_BPS[exchange][tier]);

/**
 * "Compare with CEX" (user decision 2026-12-11): the dashboard's default
 * reference stays the CEX MID, which has no size and no fee. A view may
 * instead measure every on-chain figure against what the same trade costs on
 * a centralised exchange: `book` = the order book walked at that size, no
 * fee; a tier = the book plus that tier's taker fee. 'off' = the mid.
 */
export type CexView = 'off' | 'book' | CexTier;
export const CEX_VIEWS: readonly CexView[] = ['off', 'book', 'top', 'mid', 'entry'];

/**
 * What one trade costs on a centralised exchange at one snapshot, per asset,
 * size and side, in bps over the mid: for each exchange, the book walked at
 * that size on that side (its stored `costBps`, against the book's own mid)
 * plus the exchange's fee for the view; then THE MEDIAN ACROSS EXCHANGES — a
 * trader is on one exchange and pays both parts there. Only full fills count.
 * Keyed `${asset}|${sizeUsd}|${side}`; `rows` are one snapshot's `cex` rows.
 */
export function cexCosts(rows: readonly Pick<BenchQuote, 'venueId' | 'market' | 'sizeUsd' | 'side' | 'costBps' | 'status' | 'role'>[], view: Exclude<CexView, 'off'>): Map<string, number> {
  const by = new Map<string, number[]>();
  for (const r of rows) {
    if (r.role !== 'cex' || r.status !== 'ok' || r.costBps == null) continue;
    const exchange = r.venueId.replace(/^cex-/, '') as RefSource;
    if (!CEX_FEE_SCHEDULE[exchange]) continue;
    const k = `${r.market.split('/')[0]}|${r.sizeUsd}|${r.side}`;
    const list = by.get(k) ?? [];
    list.push(r.costBps + (view === 'book' ? 0 : CEX_TAKER_FEE_BPS[exchange][view]));
    by.set(k, list);
  }
  const out = new Map<string, number>();
  for (const [k, xs] of by) out.set(k, medianOf(xs)!);
  return out;
}

/**
 * The same rows, measured against the CEX cost instead of the mid: each
 * side's `costBps` has that side's CEX cost taken off, so a NEGATIVE figure
 * means the on-chain trade was cheaper than the centralised one. Gas is
 * untouched (the on-chain trade still pays it). A row with a cost but no CEX
 * figure for its asset, size and side loses its cost and says why — it is
 * never left measured against the mid among rows that are not.
 */
export function versusCex<T extends SnapshotQuote>(rows: readonly T[], costs: ReadonlyMap<string, number>): T[] {
  return rows.map((r) => {
    if (r.costBps == null) return r;
    const cex = costs.get(`${pairOf(r.market)?.base ?? ''}|${r.sizeUsd}|${r.side}`);
    if (cex === undefined) return { ...r, costBps: null, status: 'no_reference' as const, reason: 'no centralised-exchange order book was stored for this asset and size at this snapshot' };
    return { ...r, costBps: r.costBps - cex };
  });
}

/** the id of a router's "without propAMMs" comparison venue. */
export const noPropId = (venueId: string): string => `${venueId}-noprop`;

export interface PropValueCell {
  /** the router's cost as quoted, and with its propAMM sources excluded
   *  (per trade, gas included) — medians over the span. */
  withBps: number | null;
  withoutBps: number | null;
  /** without − with: POSITIVE = propAMMs made the router's quote cheaper. The
   *  median of the per-snapshot differences, not the difference of medians. */
  deltaBps: number | null;
  /** mean share of the route's input that crossed a propAMM (0–1). */
  propShare: number | null;
  /** snapshots in which both quotes filled the size. */
  ticks: number;
}
export interface PropValueRow { venueId: string; chain: ChainId; cells: Record<number, PropValueCell> }

export interface VerifyCell {
  /** median over the span of each snapshot's WORSE side: (quoted − simulated)
   *  / quoted in bps, positive = the transaction returned less than quoted. */
  gapBps: number | null;
  /** the same median of the gap NET of the reference's movement between the
   *  quote and the simulation; null when no leg had one. */
  netBps: number | null;
  /** legs whose transaction was simulated, and how many of them reverted. */
  legs: number;
  failed: number;
  /** of the legs that executed, how many returned LESS than quoted. Timing
   *  noise goes both ways; a router that overstates goes one way. */
  short: number;
}
export interface VerifyRow {
  venueId: string;
  chain: ChainId;
  /** median time between a quote and its simulation, ms, over every simulated leg. */
  delayMs: number | null;
  cells: Record<number, VerifyCell>;
}

export interface CexCell {
  /** the book walked at this size, per trade: (buy + sell) / 2 against the
   *  book's own mid, WITHOUT a fee — the median over the span. */
  costBps: number | null;
  ticks: number;
  reason: string | null;
}
export interface CexRow { exchange: RefSource; market: string; cells: Record<number, CexCell> }

export interface BenchmarksResponse {
  market: string;
  from: number;
  to: number;
  ticks: number;
  propValue: PropValueRow[];
  verify: VerifyRow[];
  cex: CexRow[];
}

function medianOf(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  return (a[(a.length - 1) >> 1] + a[a.length >> 1]) / 2;
}

/** a path label crossed a propAMM when any venue on it is one (the labels are
 *  the router's own; `isPropAmm` is the router's list). */
export type IsPropAmm = (venueId: string, label: string) => boolean;

/**
 * Fold a span of snapshots into the three comparisons. `venueRows` are the
 * routers' ordinary rows (they carry `verifyBps` and the route), `benchRows`
 * the stored comparison rows (role 'baseline' and 'cex'); both carry `tickTs`.
 * `propShareOf` gives a route's propAMM share (the server knows each router's
 * list); `cexMarkets` are the exchange books that belong to the selection.
 */
export function benchmarks(
  venueRows: readonly (SnapshotQuote & { tickTs: number })[], benchRows: readonly BenchQuote[], sizes: readonly number[],
  propShareOf: (venueId: string, route: readonly RouteShare[]) => number, cexMarkets: readonly string[],
): Pick<BenchmarksResponse, 'propValue' | 'verify' | 'cex'> {
  const byTick = <T extends { tickTs: number }>(rows: readonly T[]): Map<number, T[]> => {
    const m = new Map<number, T[]>();
    for (const r of rows) { const l = m.get(r.tickTs); if (l) l.push(r); else m.set(r.tickTs, [r]); }
    return m;
  };
  const agg = venueRows.filter((r) => r.venueKind === 'aggregator');
  const base = benchRows.filter((r) => r.role === 'baseline') as unknown as (SnapshotQuote & { tickTs: number })[];
  const aggByTick = byTick(agg), baseByTick = byTick(base);

  // ── with vs without propAMMs ──
  const prop = new Map<string, { chain: ChainId; d: Map<number, { w: number[]; wo: number[]; delta: number[]; share: number[] }> }>();
  for (const [tick, rows] of aggByTick) {
    const without = new Map(venueCells(baseByTick.get(tick) ?? []).map((c) => [`${c.venueId}|${c.market}|${c.sizeUsd}`, c]));
    const shareBy = new Map<string, number[]>();
    for (const r of rows) if (r.route?.length) { const k = `${r.venueId}|${r.market}|${r.sizeUsd}`; shareBy.set(k, [...(shareBy.get(k) ?? []), propShareOf(r.venueId, r.route)]); }
    for (const c of venueCells(rows)) {
      const wo = without.get(`${noPropId(c.venueId)}|${c.market}|${c.sizeUsd}`);
      if (c.cellCost == null || wo?.cellCost == null) continue;
      const v = prop.get(c.venueId) ?? { chain: c.chain, d: new Map() };
      const cell = v.d.get(c.sizeUsd) ?? { w: [], wo: [], delta: [], share: [] };
      cell.w.push(c.cellCost); cell.wo.push(wo.cellCost); cell.delta.push(wo.cellCost - c.cellCost);
      const sh = shareBy.get(`${c.venueId}|${c.market}|${c.sizeUsd}`);
      cell.share.push(sh?.length ? sh.reduce((a, b) => a + b, 0) / sh.length : 0);
      v.d.set(c.sizeUsd, cell); prop.set(c.venueId, v);
    }
  }
  const propValue: PropValueRow[] = [...prop].map(([venueId, v]) => ({
    venueId, chain: v.chain,
    cells: Object.fromEntries(sizes.map((s) => {
      const c = v.d.get(s);
      return [s, c
        ? { withBps: medianOf(c.w), withoutBps: medianOf(c.wo), deltaBps: medianOf(c.delta), propShare: c.share.reduce((a, b) => a + b, 0) / c.share.length, ticks: c.delta.length }
        : { withBps: null, withoutBps: null, deltaBps: null, propShare: null, ticks: 0 }];
    })),
  }));

  // ── quote vs simulated transaction ──
  const ver = new Map<string, { chain: ChainId; delays: number[]; d: Map<number, { worst: Map<string, number>; net: Map<string, number>; legs: number; failed: number; short: number }> }>();
  for (const r of agg) {
    const failed = r.verifyBps == null && r.status === 'ok' && !!r.reason && /did not execute/.test(r.reason);
    if (r.verifyBps == null && !failed) continue;
    const v = ver.get(r.venueId) ?? { chain: r.chain, delays: [] as number[], d: new Map() };
    const cell = v.d.get(r.sizeUsd) ?? { worst: new Map<string, number>(), net: new Map<string, number>(), legs: 0, failed: 0, short: 0 };
    cell.legs++;
    if (failed) cell.failed++;
    else {
      const k = `${r.tickTs}|${r.market}`;
      cell.worst.set(k, Math.max(cell.worst.get(k) ?? -Infinity, r.verifyBps!));
      if (r.verifyNetBps != null) cell.net.set(k, Math.max(cell.net.get(k) ?? -Infinity, r.verifyNetBps));
      if (r.verifyBps! > 0) cell.short++;
      if (r.verifyDelayMs != null) v.delays.push(r.verifyDelayMs);
    }
    v.d.set(r.sizeUsd, cell); ver.set(r.venueId, v);
  }
  const verify: VerifyRow[] = [...ver].map(([venueId, v]) => ({
    venueId, chain: v.chain, delayMs: medianOf(v.delays),
    cells: Object.fromEntries(sizes.map((s) => {
      const c = v.d.get(s);
      return [s, { gapBps: c ? medianOf([...c.worst.values()]) : null, netBps: c ? medianOf([...c.net.values()]) : null, legs: c?.legs ?? 0, failed: c?.failed ?? 0, short: c?.short ?? 0 }];
    })),
  }));

  // ── centralised exchanges ──
  const cexBy = new Map<string, Map<number, { cost: number[]; reason: string | null }>>();
  for (const [, rows] of byTick(benchRows.filter((r) => r.role === 'cex' && cexMarkets.includes(r.market)))) {
    for (const c of venueCells(rows as unknown as SnapshotQuote[], { includeGas: false })) {
      const k = `${c.venueId}|${c.market}`;
      const m = cexBy.get(k) ?? new Map();
      const cell = m.get(c.sizeUsd) ?? { cost: [], reason: null };
      if (c.cellCost != null) cell.cost.push(c.cellCost); else cell.reason = c.reason;
      m.set(c.sizeUsd, cell); cexBy.set(k, m);
    }
  }
  const cex: CexRow[] = [...cexBy].map(([k, m]) => {
    const [venueId, market] = k.split('|');
    return {
      exchange: venueId.replace(/^cex-/, '') as RefSource, market,
      cells: Object.fromEntries(sizes.map((s) => { const c = m.get(s); return [s, { costBps: c ? medianOf(c.cost) : null, ticks: c?.cost.length ?? 0, reason: c && !c.cost.length ? c.reason : null }]; })),
    };
  });
  return { propValue, verify, cex };
}
