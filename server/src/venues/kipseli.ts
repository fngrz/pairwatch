import { getAddress, parseAbi } from 'viem';
import type { ChainId, QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { legFailure } from './quote-health.js';

/**
 * Kipseli — a propAMM quoted DIRECTLY on-chain at the tick's pinned block.
 *
 * Kipseli's documented quote (`Router.quote` with an EIP-712 signature, or the
 * `/v2/price` API) needs a whitelisted key. Its swap implementation, though,
 * exposes a plain view that prices a trade FOR A NAMED TAKER:
 *
 *   Router.swapImpl() → wrapper.swapImpl()         → the pricing implementation
 *   SwapImpl.quote(tokenIn, amountIn, tokenOut, dest) → amountOut
 *   SwapImpl.wallet()                              → the inventory wallet
 *
 * `dest` selects a per-taker quoter (`SwapImpl.getQuoter(dest)`), and the price
 * depends on it. Probed 2026-11-30 on ETH/USDC, Base: KyberSwap's executor is
 * quoted a 2.2 bps spread, an unknown taker 5.9 bps; on BNB Chain and Robinhood
 * an unknown taker has no quoter at all. So this venue is quoted AS KYBERSWAP'S
 * EXECUTOR — the price a KyberSwap customer's route is built from, and the only
 * one that exists on every chain. It is not what an unlisted caller would get.
 * This is the same call KyberSwap's own integration makes (kyberswap-dex-lib,
 * liquidity-source/kipseli/prop); router addresses are from Kipseli's docs.
 *
 * Every pair is base / the chain's quote stable (USDC on Base, USDT on BNB
 * Chain, USDG on Robinhood). The implementation is re-read from the router at
 * every discovery, so a venue migration needs no change here.
 *
 * Inventory: the quote is capped at the wallet's balance of the output token,
 * so past that point the output is a flat plateau, not a price. A leg whose
 * output reaches the wallet's balance is recorded as not filling.
 *
 * Gas: a real swap needs verification data signed by Kipseli's API for a
 * whitelisted address, so it cannot be simulated here. Each leg carries
 * KyberSwap's measured figure (125,000 gas) and its rows stay `method: 'quoter'`.
 */

const ROUTERS: Partial<Record<ChainId, `0x${string}`>> = {
  base: getAddress('0x71c2ed90cc288229be59f26b8b3eef3c07d7ab99'),
  bsc: getAddress('0x4cb2140c29518db6203f661b9f6dd60b68bb7f0d'),
  robinhood: getAddress('0x4f1ce663bf2e5e3b4a4ba88f6d1bf227e5597402'),
};
/** the taker the quote is priced for: KyberSwap's executor. */
const TAKER = getAddress('0x8f10b468b06c6fd214b65f87778827f7d113f996');
/** KyberSwap's measured swap gas for this venue (kipseli/prop/constant.go: defaultGas). */
const SWAP_GAS_ESTIMATE = 125_000;
const PER_SIDE_BAND_BPS = 2000;

const routerAbi = parseAbi(['function swapImpl() view returns (address)']);
const implAbi = parseAbi([
  'function quote(address tokenIn, uint256 amountIn, address tokenOut, address dest) view returns (uint256 amountOut)',
  'function wallet() view returns (address)',
  'function getQuoter(address dest) view returns (address)',
]);
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)']);

interface Leg { addr: `0x${string}`; dec: number; tok: string }
interface KipMarket { market: string; base: Leg; quote: Leg }

function legFor(displaySym: string, chain: ChainId): Leg | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments[chain];
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

export function createKipseliAdapter(chain: ChainId): VenueAdapter {
  const router = ROUTERS[chain];
  if (!router) throw new Error(`kipseli: no router configured for chain '${chain}'`);
  const meta: VenueMeta = {
    id: `kipseli-${chain}`, name: 'Kipseli', color: { light: '#6D28D9', dark: '#C4B5FD' },
    kind: 'propamm', role: 'venue', chain, sinceUtc: '2026-11-30',
  };
  let impl: `0x${string}` | null = null;
  let wallet: `0x${string}` | null = null;
  let markets: KipMarket[] = [];
  let outageNoted: string | null = null;

  const quoteCall = (i: `0x${string}`, tokenIn: `0x${string}`, amountIn: bigint, tokenOut: `0x${string}`) =>
    ({ address: i, abi: implAbi, functionName: 'quote' as const, args: [tokenIn, amountIn, tokenOut, TAKER] as const });

  return {
    chain,
    venues: () => [meta],

    /** resolve the implementation and wallet, then keep every registered pair
     *  the implementation prices in both directions for the taker. */
    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      // the router points at a wrapper that itself points at the pricing
      // implementation: follow `swapImpl()` to the last contract that has one.
      let nextImpl: `0x${string}` = router;
      for (let hop = 0; hop < 4; hop++) {
        const next = await client.readContract({ address: nextImpl, abi: routerAbi, functionName: 'swapImpl' }).catch(() => null);
        if (!next || /^0x0+$/.test(next)) break;
        nextImpl = next;
      }
      if (nextImpl === router) throw new Error('router returned no swap implementation');
      const [w, quoter] = await client.multicall({
        contracts: [
          { address: nextImpl, abi: implAbi, functionName: 'wallet' as const },
          { address: nextImpl, abi: implAbi, functionName: 'getQuoter' as const, args: [TAKER] as const },
        ],
        allowFailure: false,
      });
      if (impl && impl !== nextImpl) ctx.note('venue.discovery', `Kipseli (${chain}): swap implementation changed`);
      impl = nextImpl; wallet = w;
      if (/^0x0+$/.test(quoter)) {
        ctx.note('venue.quote.unavailable', `Kipseli (${chain}): no quoter is assigned to the taker this venue is quoted as`);
        return;
      }
      const cands: KipMarket[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym, chain), quote = legFor(qSym, chain);
        if (base && quote) cands.push({ market: pair.symbol, base, quote });
      }
      if (!cands.length) return;
      const PROBE_USD = 100;
      const res = await client.multicall({
        contracts: cands.flatMap((m) => [
          quoteCall(nextImpl, m.quote.addr, BigInt(Math.round(ctx.pricer.tokenForUsd(m.quote.tok, PROBE_USD) * 10 ** m.quote.dec)), m.base.addr),
          quoteCall(nextImpl, m.base.addr, BigInt(Math.round(ctx.pricer.tokenForUsd(m.base.tok, PROBE_USD) * 10 ** m.base.dec)), m.quote.addr),
        ]),
        allowFailure: true,
      });
      const ok = (i: number) => res[i]?.status === 'success' && (res[i].result as bigint) > 0n;
      const found = cands.filter((_, i) => ok(2 * i) && ok(2 * i + 1));
      // merge, never replace: a failed refresh must not shrink the quoting set
      const byMarket = new Map(markets.map((m) => [m.market, m]));
      for (const m of found) byMarket.set(m.market, m);
      const before = markets.length;
      markets = [...byMarket.values()];
      if (markets.length !== before || before === 0) {
        ctx.note('venue.discovery', `Kipseli (${chain}): ${markets.length} market(s) — ${markets.map((m) => m.market).join(', ') || 'none'}`);
      }
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length || !impl || !wallet) return [];
      const i = impl, w = wallet;
      type L = { m: KipMarket; size: number; side: 'buy' | 'sell'; inHuman: number; amountIn: bigint };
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
      // the wallet's inventory of every token a leg pays out, read at the same block
      const outTokens = [...new Set(legs.map((l) => (l.side === 'buy' ? l.m.base.addr : l.m.quote.addr)))];
      const res = await client.multicall({
        contracts: [
          ...legs.map((l) => (l.side === 'buy' ? quoteCall(i, l.m.quote.addr, l.amountIn, l.m.base.addr) : quoteCall(i, l.m.base.addr, l.amountIn, l.m.quote.addr))),
          ...outTokens.map((t) => ({ address: t, abi: erc20Abi, functionName: 'balanceOf' as const, args: [w] as const })),
        ],
        allowFailure: true,
      });
      const legRes = res.slice(0, legs.length);
      const inventory = new Map<string, bigint>();
      outTokens.forEach((t, k) => { const r = res[legs.length + k]; if (r.status === 'success') inventory.set(t, r.result as bigint); });

      // a venue that goes dark must say why — and announce it when it is back
      const dark = legRes.every((r) => r.status !== 'success');
      if (dark && !outageNoted) {
        outageNoted = legFailure(legRes[0]?.error);
        ctx.note('venue.quote.unavailable', `Kipseli (${chain}): no quotes — ${outageNoted}`);
      } else if (!dark && outageNoted) {
        outageNoted = null;
        ctx.note('venue.quote.recovered', `Kipseli (${chain}): quoting again`);
      }

      const rowByKey = new Map<string, QuoteRow>();
      const ts = Date.now();
      legs.forEach((l, k) => {
        const r = legRes[k];
        if (r.status !== 'success') {
          // the quoter reverts past its per-token input cap: a real "does not fill"
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'reverted', reason: legFailure(r.error) });
          return;
        }
        const amountOut = r.result as bigint;
        const outLeg = l.side === 'buy' ? l.m.base : l.m.quote;
        const held = inventory.get(outLeg.addr);
        if (amountOut === 0n) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'no_quote', reason: 'Kipseli quoted zero output' });
          return;
        }
        if (held !== undefined && amountOut >= held) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'no_quote', reason: "size is past the inventory in Kipseli's wallet" });
          return;
        }
        const outHuman = Number(amountOut) / 10 ** outLeg.dec;
        const mid = ctx.pricer.pairMid(l.m.market);
        const px = l.side === 'buy' ? l.inHuman / outHuman : outHuman / l.inHuman; // quote per base
        const bps = (px / mid - 1) * 1e4;
        if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'out_of_band', px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
          return;
        }
        const key = `${l.m.market}|${l.size}`;
        let row = rowByKey.get(key);
        if (!row) {
          // the maker's spread is inside the quoted amount; an integrator fee is not part of this quote
          row = { venueId: meta.id, market: l.m.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: 0, ts };
          rowByKey.set(key, row);
        }
        if (l.side === 'buy') { row.askBps = bps; row.askPx = px; row.gasAsk = SWAP_GAS_ESTIMATE; }
        else { row.bidBps = bps; row.bidPx = px; row.gasBid = SWAP_GAS_ESTIMATE; }
      });
      const rows = [...rowByKey.values()];
      for (const row of rows) {
        if (row.bidPx > 0 && row.askPx > 0) row.spreadBps = row.askBps - row.bidBps;
        else row.oneSided = true;
      }
      return rows;
    },
  };
}
