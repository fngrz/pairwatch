import { createPublicClient, createTransport, defineChain, http, type PublicClient, type Transport } from 'viem';
import { CHAINS, CHAIN_IDS, MULTICALL3, type ChainId, type ChainSpec, type RpcStatus } from '@shared';
import { config } from '../config.js';
import { RpcBreaker, type RpcNote, type RpcStatusView } from './failover.js';

/**
 * Per-chain RPC contexts. Every chain gets its own viem client + failover
 * breaker (ordered endpoint list from RPC_HTTP_URL_<CHAIN> / RPC_BACKUP_URLS_<CHAIN>,
 * defaulting to the chain's public endpoint). All consumers of a chain ride the
 * ONE client, so failover lives in one breaker per chain.
 */

export interface ChainContext {
  id: ChainId;
  spec: ChainSpec;
  client: PublicClient;
  rpcStatus: () => RpcStatusView;
  onRpcEvent: (cb: (n: RpcNote & { chain: ChainId }) => void) => void;
  /** boot sanity: verifies the numeric chain id on every endpoint. */
  probe: () => Promise<{ ok: boolean; block: number; reason?: string }>;
  /** JSON-RPC requests sent through this chain's client since boot (the
   *  snapshot collector diffs it to report a tick's RPC load). */
  rpcCalls: () => number;
}

/** client actions that read chain state at a block. */
const BLOCK_READS = new Set(['multicall', 'readContract', 'call', 'simulateContract', 'estimateGas', 'estimateContractGas', 'getBalance', 'getStorageAt', 'getCode']);

/**
 * A view of `client` whose state reads are all pinned to ONE block — the single
 * place a snapshot tick's block logic lives. Adapters keep calling
 * `client.multicall(...)` unchanged; without this, each call resolves 'latest'
 * on its own and two venues of one tick can read different states. An explicit
 * blockNumber/blockTag on a call wins (an adapter that really wants 'latest').
 */
export function pinClient(client: PublicClient, blockNumber: bigint): PublicClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || !BLOCK_READS.has(prop) || typeof v !== 'function') return v;
      return (args: Record<string, unknown> = {}) =>
        (v as (a: unknown) => unknown).call(target, args.blockNumber !== undefined || args.blockTag !== undefined ? args : { ...args, blockNumber });
    },
  });
}

function buildChain(spec: ChainSpec): ChainContext {
  const rpc = config.chainRpc(spec.id);
  const urls = [rpc.http, ...rpc.backups.filter((u) => u !== rpc.http)];
  const label = (i: number) => (i === 0 ? 'primary' : `backup-${i}${urls[i] === spec.publicRpc ? ' (public)' : ''}`);
  const breaker = new RpcBreaker();
  let rpcCalls = 0;

  const viemChain = defineChain({
    id: spec.evmId!,
    name: spec.name,
    nativeCurrency: { name: spec.nativeSymbol, symbol: spec.nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: [rpc.http] } },
    contracts: { multicall3: { address: MULTICALL3 } },
  });

  const failoverTransport: Transport = ({ chain }) => {
    breaker.attach(urls.map((url, i) => ({
      label: label(i),
      request: http(url, {
        batch: { batchSize: 256, wait: 8 },
        retryCount: 2,
        timeout: 12_000,
      })({ chain }).request as (args: { method: string; params?: unknown }) => Promise<unknown>,
    })));
    return createTransport({
      key: 'failover',
      name: 'Failover HTTP',
      type: 'failover',
      retryCount: 0,
      request: (args) => { rpcCalls++; return breaker.request(args) as Promise<any>; },
    });
  };

  const client: PublicClient = createPublicClient({ chain: viemChain, transport: failoverTransport });

  return {
    id: spec.id,
    spec,
    client,
    rpcStatus: () => breaker.status(),
    onRpcEvent: (cb) => breaker.subscribe((n) => cb({ ...n, chain: spec.id })),
    probe: () => breaker.verify(spec.evmId!),
    rpcCalls: () => rpcCalls,
  };
}

const contexts = new Map<ChainId, ChainContext>();
for (const id of CHAIN_IDS) if (CHAINS[id].vm === 'evm') contexts.set(id, buildChain(CHAINS[id]));

export function chainContext(id: ChainId): ChainContext {
  const ctx = contexts.get(id);
  if (!ctx) throw new Error(`unknown chain '${id}'`);
  return ctx;
}

export function allChains(): ChainContext[] {
  return [...contexts.values()];
}

/** Aggregate RPC status across chains (worst wins) — per-chain detail is served
 *  in MarketState.chains. */
export function rpcStatusFor(id: ChainId): RpcStatus {
  const s = chainContext(id).rpcStatus();
  return { active: s.active, degraded: s.degraded, down: s.down, degradedSinceTs: s.degradedSinceTs };
}
