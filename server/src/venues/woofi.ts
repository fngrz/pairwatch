import { encodeFunctionData, getAddress, parseAbi } from 'viem';
import type { ChainId, QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, legFailure } from './quote-health.js';
import { SWAP_EXECUTOR } from '../chain/swap-executor.js';

/**
 * WOOFi (WooPP v2) — a propAMM quoted DIRECTLY on-chain, at the tick's pinned
 * block, like the AMM pools it is compared with. One pool contract holds every
 * listed token; its operator posts prices to an on-chain oracle (Wooracle) and
 * the pool prices swaps off it.
 *
 *  - quote: `query(fromToken, toToken, fromAmount)` — a view that reverts when
 *    the size exceeds what the pool will fill (unlike `tryQuery`, which
 *    ignores capacity), so a revert at a size IS "does not fill this size".
 *    Probed 2026-11-30: it answers an arbitrary caller on every chain below.
 *  - swap (for the simulation): WooRouterV2's `swap`, the transaction a user
 *    sends. The fallback is the pool itself: it reads its own balance, so the
 *    input is TRANSFERRED to it and then `swap(from, to, amount, minOut, to,
 *    rebate)` is called — the executor's generic `call` leg.
 *
 * What this number is, and is not: the pool's price for an unprivileged caller
 * at one block. WooPP can gate callers and cap gas price on the swap path; if
 * it treats a known router better than our executor, that is not visible here.
 * The aggregator venues show what a router's customer is quoted.
 */

/** the WooPP v2 pool: one deterministic address on every chain it is deployed on. */
const POOL = getAddress('0x5520385bfcf07ec87c4c53a7d8d65595dff69fa4');
/** WooRouterV2 — the transaction a user sends; simulated for the gas. Checked
 *  on chain: its wooPool() is POOL on all four chains (2026-12-04). */
const ROUTER = getAddress('0x4c4af8dbc524681930a27b2f1af5bcc8062e6fb7');
const routerAbi = parseAbi([
  'function swap(address fromToken, address toToken, uint256 fromAmount, uint256 minToAmount, address to, address rebateTo) payable returns (uint256 realToAmount)',
]);
const CHAINS: ChainId[] = ['arbitrum', 'robinhood', 'bsc', 'base'];

const PER_SIDE_BAND_BPS = 2000;

const poolAbi = parseAbi([
  'function query(address fromToken, address toToken, uint256 fromAmount) view returns (uint256 toAmount)',
  'function swap(address fromToken, address toToken, uint256 fromAmount, uint256 minToAmount, address to, address rebateTo) returns (uint256 realToAmount)',
]);

interface Leg { addr: `0x${string}`; dec: number; tok: string }
interface WooMarket { market: string; base: Leg; quote: Leg }

function legFor(displaySym: string, chain: ChainId): Leg | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments[chain];
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

export function createWooFiAdapter(chain: ChainId): VenueAdapter {
  if (!CHAINS.includes(chain)) throw new Error(`woofi: no deployment configured for chain '${chain}'`);
  const meta: VenueMeta = {
    id: `woofi-${chain}`, name: 'WOOFi', color: { light: '#0F766E', dark: '#5EEAD4' },
    kind: 'propamm', role: 'venue', chain, sinceUtc: '2026-11-30',
  };
  const reportOutage = createQuoteOutageReporter(`${meta.name} (${chain})`);
  let markets: WooMarket[] = [];

  return {
    chain,
    venues: () => [meta],

    /** a registered pair is a market when the pool prices a small trade of it
     *  in BOTH directions — the pool lists tokens, it has no per-pair registry. */
    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      const cands: WooMarket[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym, chain), quote = legFor(qSym, chain);
        if (base && quote) cands.push({ market: pair.symbol, base, quote });
      }
      if (!cands.length) return;
      const PROBE_USD = 100;
      const calls = cands.flatMap((m) => {
        const quoteIn = BigInt(Math.round(ctx.pricer.tokenForUsd(m.quote.tok, PROBE_USD) * 10 ** m.quote.dec));
        const baseIn = BigInt(Math.round(ctx.pricer.tokenForUsd(m.base.tok, PROBE_USD) * 10 ** m.base.dec));
        return [
          { address: POOL, abi: poolAbi, functionName: 'query' as const, args: [m.quote.addr, m.base.addr, quoteIn] as const },
          { address: POOL, abi: poolAbi, functionName: 'query' as const, args: [m.base.addr, m.quote.addr, baseIn] as const },
        ];
      });
      const res = await client.multicall({ contracts: calls, allowFailure: true });
      // every probe FAILING to answer is the RPC, not the venue — keep what is known
      if (res.every((r) => r.status !== 'success') && markets.length) return;
      const found = cands.filter((_, i) => res[2 * i]?.status === 'success' && res[2 * i + 1]?.status === 'success');
      // merge, never replace: a market that priced a moment ago stays quoted
      const byMarket = new Map(markets.map((m) => [m.market, m]));
      for (const m of found) byMarket.set(m.market, m);
      const before = markets.length;
      markets = [...byMarket.values()];
      if (markets.length !== before || before === 0) {
        ctx.note('venue.discovery', `WOOFi (${chain}): ${markets.length} market(s) — ${markets.map((m) => m.market).join(', ') || 'none'}`);
      }
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type L = { m: WooMarket; size: number; side: 'buy' | 'sell'; inHuman: number; amountIn: bigint };
      const legs: L[] = [];
      for (const m of markets) {
        if (ctx.pricer.pairMid(m.market) <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          // BUY base: spend the quote stable; SELL base: spend base.
          const quoteIn = ctx.pricer.tokenForUsd(m.quote.tok, size), baseIn = ctx.pricer.tokenForUsd(m.base.tok, size);
          if (quoteIn <= 0 || baseIn <= 0) continue;
          legs.push({ m, size, side: 'buy', inHuman: quoteIn, amountIn: BigInt(Math.round(quoteIn * 10 ** m.quote.dec)) });
          legs.push({ m, size, side: 'sell', inHuman: baseIn, amountIn: BigInt(Math.round(baseIn * 10 ** m.base.dec)) });
        }
      }
      if (!legs.length) return [];
      const tokens = (l: L) => (l.side === 'buy' ? [l.m.quote, l.m.base] : [l.m.base, l.m.quote]);
      const res = await client.multicall({
        contracts: legs.map((l) => ({ address: POOL, abi: poolAbi, functionName: 'query' as const, args: [tokens(l)[0].addr, tokens(l)[1].addr, l.amountIn] as const })),
        allowFailure: true,
      });
      reportOutage(ctx, res);

      const rowByKey = new Map<string, QuoteRow>();
      const ts = Date.now();
      legs.forEach((l, i) => {
        const r = res[i];
        if (r.status !== 'success') {
          // `query` reverts past the pool's capacity for the token: a real "does not fill"
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'reverted', reason: legFailure(r.error) });
          return;
        }
        const amountOut = r.result as bigint;
        if (amountOut === 0n) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'no_quote', reason: 'pool quoted zero output' });
          return;
        }
        const [tin, tout] = tokens(l);
        const mid = ctx.pricer.pairMid(l.m.market);
        const px = l.side === 'buy'
          ? l.inHuman / (Number(amountOut) / 10 ** l.m.base.dec)    // quote in / base out
          : (Number(amountOut) / 10 ** l.m.quote.dec) / l.inHuman;  // quote out / base in
        const bps = (px / mid - 1) * 1e4;
        if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'out_of_band', px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
          return;
        }
        const key = `${l.m.market}|${l.size}`;
        let row = rowByKey.get(key);
        if (!row) {
          // the pool's fee is inside the quoted amount; it is not reported separately
          row = { venueId: meta.id, market: l.m.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: 0, ts };
          rowByKey.set(key, row);
        }
        if (l.side === 'buy') { row.askBps = bps; row.askPx = px; } else { row.bidBps = bps; row.bidPx = px; }
        ctx.swap?.({
          market: l.m.market, sizeUsd: l.size, side: l.side, quotedOut: amountOut,
          // the user's transaction: WooRouterV2.swap with a 0.5% slippage floor
          leg: {
            kind: 'tx', tokenIn: tin.addr, tokenOut: tout.addr, amountIn: l.amountIn, to: ROUTER,
            data: encodeFunctionData({ abi: routerAbi, functionName: 'swap', args: [tin.addr, tout.addr, l.amountIn, (amountOut * 995n) / 1000n, SWAP_EXECUTOR, SWAP_EXECUTOR] }),
          },
          fallback: {
            kind: 'call', tokenIn: tin.addr, tokenOut: tout.addr, amountIn: l.amountIn,
            fund: POOL, approve: false, target: POOL,
            data: encodeFunctionData({ abi: poolAbi, functionName: 'swap', args: [tin.addr, tout.addr, l.amountIn, 0n, SWAP_EXECUTOR, '0x0000000000000000000000000000000000000000'] }),
          },
        });
      });
      const rows = [...rowByKey.values()];
      for (const row of rows) {
        if (row.bidPx > 0 && row.askPx > 0) row.spreadBps = row.askBps - row.bidBps;
        else row.oneSided = true;
      }
      return rows.filter((r) => r.bidPx > 0 || r.askPx > 0);
    },
  };
}
