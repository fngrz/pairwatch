import pg from 'pg';
import { parseAbi, getAddress } from 'viem';
import { CHAINS, TOKENS, tokenKeyForDisplay, type ChainId } from '@shared';
import { chainContext } from '../src/chain/rpc.js';

/**
 * `npm -w server run verify-tick` — the hand-check AGENTS.md asks for.
 *
 * For every on-chain-quoted venue of the last complete tick it takes ONE
 * stored row (buy, $1,000) and re-derives its price from the raw chain output,
 * sharing NO code with the adapters: the quoter is called again AT THE ROW'S
 * PINNED BLOCK with the raw input (1,000 quote units — a buy is exact-in the
 * stable, so the input does not depend on any reference price), every
 * candidate pool key is tried, and the raw amountOut is printed so
 * px = 1000 / (amountOut / 10^baseDecimals) can be recomputed by hand.
 * PASS = some pool key reproduces the stored px to 1e-9.
 */

const V3 = parseAbi([
  'struct P { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(P params) returns (uint256 amountOut, uint160 a, uint32 b, uint256 c)',
]);
const AERO = parseAbi([
  'struct P { address tokenIn; address tokenOut; uint256 amountIn; int24 tickSpacing; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(P params) returns (uint256 amountOut, uint160 a, uint32 b, uint256 c)',
]);
const V4 = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct P { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(P params) returns (uint256 amountOut, uint256 gasEstimate)',
]);
const ZERO = '0x0000000000000000000000000000000000000000' as const;
const V3_QUOTER: Record<string, `0x${string}`> = {
  'uniswap-v3-arbitrum': '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  'uniswap-v3-base': '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
  'uniswap-v3-robinhood': '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
};
const V4_QUOTER: Record<string, `0x${string}`> = {
  'uniswap-v4-arbitrum': '0x3972C00f7ed4885e145823eb7C655375d275A1C5',
  'uniswap-v4-robinhood': '0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94',
};
const AERO_QUOTER = '0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0' as const;

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is not set'); process.exit(1); }
const pool = new pg.Pool({ connectionString: url });
const { rows } = await pool.query(
  `select venue_id, chain, market, px, ref_mid, cost_bps, block_number from quotes
   where tick_ts = (select max(tick_ts) from ticks where complete)
     and method = 'quoter' and side = 'buy' and size_usd = 1000 and status = 'ok' order by chain, venue_id, market`);
await pool.end();

let fails = 0;
const probed = new Set<ChainId>();
for (const r of rows) {
  const chain = r.chain as ChainId;
  const [bSym, qSym] = (r.market as string).split('/');
  const base = TOKENS[tokenKeyForDisplay(bSym)].deployments[chain]!, quote = TOKENS[tokenKeyForDisplay(qSym)].deployments[chain]!;
  const bAddr = getAddress(base.address.toLowerCase()), qAddr = getAddress(quote.address.toLowerCase());
  const ctx = chainContext(chain);
  // the probe positions the failover on an endpoint that actually serves
  // (a rejected primary key would otherwise fail every lone request here)
  if (!probed.has(chain)) { await ctx.probe(); probed.add(chain); }
  const client = ctx.client; // the transport only — no adapter code
  const blockNumber = BigInt(r.block_number);
  const amountIn = 1000n * 10n ** BigInt(quote.decimals);
  const stored = Number(r.px);
  const tries: { key: string; call: () => Promise<bigint> }[] = [];
  // a transport error is retried (the failover needs a few failures before it
  // leaves a dead primary); a REVERT is an answer — that pool key does not exist.
  const sim = (address: `0x${string}`, abi: any, args: any) => async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return ((await client.simulateContract({ address, abi, functionName: 'quoteExactInputSingle', args: [args], blockNumber })).result as readonly bigint[])[0];
      } catch (e) {
        if (attempt >= 4 || !/HTTP request failed|timed out|fetch failed/i.test(String((e as Error).message))) throw e;
      }
    }
  };
  if (V3_QUOTER[r.venue_id]) {
    for (const fee of [100, 500, 3000, 10000]) tries.push({ key: `fee ${fee}`, call: sim(V3_QUOTER[r.venue_id], V3, { tokenIn: qAddr, tokenOut: bAddr, amountIn, fee, sqrtPriceLimitX96: 0n }) });
  } else if (r.venue_id === 'aerodrome-base') {
    for (const tickSpacing of [1, 50, 100, 200, 2000]) tries.push({ key: `tickSpacing ${tickSpacing}`, call: sim(AERO_QUOTER, AERO, { tokenIn: qAddr, tokenOut: bAddr, amountIn, tickSpacing, sqrtPriceLimitX96: 0n }) });
  } else if (V4_QUOTER[r.venue_id]) {
    for (const [fee, tickSpacing] of [[100, 1], [500, 10], [3000, 60], [10000, 200]]) {
      for (const b of bSym === 'ETH' ? [bAddr, ZERO] : [bAddr]) { // WETH-keyed and native-keyed
        const baseIs0 = b.toLowerCase() < qAddr.toLowerCase();
        const poolKey = { currency0: baseIs0 ? b : qAddr, currency1: baseIs0 ? qAddr : b, fee, tickSpacing, hooks: ZERO };
        tries.push({ key: `fee ${fee}/ts ${tickSpacing}${b === ZERO ? ' native' : ''}`, call: sim(V4_QUOTER[r.venue_id], V4, { poolKey, zeroForOne: !baseIs0, exactAmount: amountIn, hookData: '0x' }) });
      }
    }
  } else { console.log(`${r.venue_id}: no hand-check recipe`); continue; }

  let hit: string | undefined;
  for (const t of tries) {
    const out = await t.call().catch((e) => { if (process.env.DEBUG) console.log(`     ${t.key}: ${String((e as any).shortMessage ?? "") + " / " + String((e as any).cause?.shortMessage ?? (e as any).cause?.message ?? "").slice(0, 200)}`); return 0n; });
    if (process.env.DEBUG && out) console.log(`     ${t.key}: out ${out} px ${1000 / (Number(out) / 10 ** base.decimals)}`);
    if (out === 0n) continue;
    const px = 1000 / (Number(out) / 10 ** base.decimals);
    if (Math.abs(px / stored - 1) < 1e-9) {
      hit = `${t.key}: amountIn ${amountIn} (${qSym}, ${quote.decimals}dp) → amountOut ${out} (${bSym}, ${base.decimals}dp) → px ${px.toFixed(6)} · cost ${((px / Number(r.ref_mid) - 1) * 1e4).toFixed(4)}bps vs mid ${Number(r.ref_mid).toFixed(6)}`;
      break;
    }
  }
  if (!hit) fails++;
  console.log(`${hit ? 'PASS' : 'FAIL'} ${r.venue_id} ${r.market} @ ${CHAINS[chain].name} block ${r.block_number} · stored px ${stored.toFixed(6)} cost ${Number(r.cost_bps).toFixed(4)}bps\n     ${hit ?? 'no pool key reproduces the stored price'}`);
}
console.log(fails ? `${fails} FAILED` : `all ${rows.length} rows reproduced from raw chain output`);
process.exit(fails ? 1 : 0);
