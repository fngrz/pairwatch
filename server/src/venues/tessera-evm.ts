import { getAddress, parseAbi } from 'viem';
import type { ChainId, QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { legFailure } from './quote-health.js';

/**
 * Tessera on EVM chains (the Solana venue is tessera.ts, read through
 * Jupiter) — a propAMM quoted DIRECTLY on-chain at the tick's pinned block,
 * through the venue's own swap contract:
 *
 *   TesseraSwap.tesseraSwapViewAmounts(tokenIn, tokenOut, amountSpecified)
 *     → (amountIn, amountOut); a positive `amountSpecified` is exact input.
 *
 * It answers an arbitrary caller. Checked 2026-11-30 against a real fill: the
 * view at block 54,051,150 on Base returned exactly the 73.921876 USDC that the
 * `TesseraTrade` in the next block paid out. The address is the one DefiLlama's
 * volume adapter tracks (dexs/tessera) and is the same on every chain below.
 *
 * Three answers, three meanings:
 *  - revert `T33`  — the pair has no pool: not a market.
 *  - zero output   — the pool exists but posts no depth at that size (or none
 *                    at all — see below): recorded as `no_quote`, never a price.
 *  - other reverts — the size crosses the posted depth (`T36`) or the call failed.
 *
 * STATE ON 2026-11-30: the contract has been silent since 2026-11-07 15:21 UTC
 * on Base (last `TesseraTrade`), and the view returns zero output at every size
 * on Base and BSC. The adapter is registered anyway so that the venue appears
 * by itself if its makers post again; until then every cell is an explained
 * `no_quote`, and the outage is noted once.
 *
 * Gas: the swap entry point is not wired into the swap simulation, so each leg
 * carries KyberSwap's measured figure for a Tessera swap (1,505,331 gas —
 * kyberswap-dex-lib, liquidity-source/tessera: defaultGas) and its rows stay
 * `method: 'quoter'`.
 */

const TESSERA_SWAP = getAddress('0x55555522005bcae1c2424d474bfd5ed477749e3e');
const CHAINS: ChainId[] = ['base', 'bsc', 'robinhood'];
const SWAP_GAS_ESTIMATE = 1_505_331;
const PER_SIDE_BAND_BPS = 2000;

const swapAbi = parseAbi([
  'function tesseraSwapViewAmounts(address tokenIn, address tokenOut, int256 amountSpecified) view returns (uint256 amountIn, uint256 amountOut)',
]);

interface Leg { addr: `0x${string}`; dec: number; tok: string }
interface TesseraMarket { market: string; base: Leg; quote: Leg }

function legFor(displaySym: string, chain: ChainId): Leg | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments[chain];
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

const view = (tokenIn: `0x${string}`, tokenOut: `0x${string}`, amountIn: bigint) =>
  ({ address: TESSERA_SWAP, abi: swapAbi, functionName: 'tesseraSwapViewAmounts' as const, args: [tokenIn, tokenOut, amountIn] as const });

export function createTesseraEvmAdapter(chain: ChainId): VenueAdapter {
  if (!CHAINS.includes(chain)) throw new Error(`tessera: no deployment configured for chain '${chain}'`);
  const meta: VenueMeta = {
    id: `tessera-${chain}`, name: 'Tessera', color: { light: '#9D174D', dark: '#F9A8D4' },
    kind: 'propamm', role: 'venue', chain, sinceUtc: '2026-11-30',
  };
  let markets: TesseraMarket[] = [];
  let outageNoted: string | null = null;

  return {
    chain,
    venues: () => [meta],

    /** a registered pair is a market when the view ANSWERS for it in both
     *  directions (a pair with no pool reverts) — whether or not it posts depth. */
    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      const cands: TesseraMarket[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym, chain), quote = legFor(qSym, chain);
        if (base && quote) cands.push({ market: pair.symbol, base, quote });
      }
      if (!cands.length) return;
      const PROBE_USD = 100;
      const calls = cands.flatMap((m) => [
        view(m.quote.addr, m.base.addr, BigInt(Math.round(ctx.pricer.tokenForUsd(m.quote.tok, PROBE_USD) * 10 ** m.quote.dec))),
        view(m.base.addr, m.quote.addr, BigInt(Math.round(ctx.pricer.tokenForUsd(m.base.tok, PROBE_USD) * 10 ** m.base.dec))),
      ]);
      const res = await client.multicall({ contracts: calls, allowFailure: true });
      const found = cands.filter((_, i) => res[2 * i]?.status === 'success' && res[2 * i + 1]?.status === 'success');
      // merge, never replace: a failed refresh must not shrink the quoting set
      const byMarket = new Map(markets.map((m) => [m.market, m]));
      for (const m of found) byMarket.set(m.market, m);
      const before = markets.length;
      markets = [...byMarket.values()];
      if (markets.length !== before || before === 0) {
        ctx.note('venue.discovery', `Tessera (${chain}): ${markets.length} market(s) — ${markets.map((m) => m.market).join(', ') || 'none'}`);
      }
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type L = { m: TesseraMarket; size: number; side: 'buy' | 'sell'; inHuman: number; amountIn: bigint };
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
      const res = await client.multicall({
        contracts: legs.map((l) => (l.side === 'buy' ? view(l.m.quote.addr, l.m.base.addr, l.amountIn) : view(l.m.base.addr, l.m.quote.addr, l.amountIn))),
        allowFailure: true,
      });

      // a venue that goes dark must say why — and announce it when it is back
      const priced = res.some((r) => r.status === 'success' && (r.result as readonly [bigint, bigint])[1] > 0n);
      if (!priced && !outageNoted) {
        outageNoted = res.every((r) => r.status !== 'success')
          ? 'the quote view failed for every leg'
          : 'the quote view returns zero output at every size (no depth posted)';
        ctx.note('venue.quote.unavailable', `Tessera (${chain}): no quotes — ${outageNoted}`);
      } else if (priced && outageNoted) {
        outageNoted = null;
        ctx.note('venue.quote.recovered', `Tessera (${chain}): quoting again`);
      }

      const rowByKey = new Map<string, QuoteRow>();
      const ts = Date.now();
      legs.forEach((l, i) => {
        const r = res[i];
        if (r.status !== 'success') {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'reverted', reason: legFailure(r.error) });
          return;
        }
        const [usedIn, amountOut] = r.result as readonly [bigint, bigint];
        if (amountOut === 0n) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'no_quote', reason: 'Tessera posts no depth at this size (zero output)' });
          return;
        }
        // the view reports the input it would actually take; less than asked is a partial fill
        const full = usedIn >= l.amountIn;
        const inDec = l.side === 'buy' ? l.m.quote.dec : l.m.base.dec, outDec = l.side === 'buy' ? l.m.base.dec : l.m.quote.dec;
        const inHuman = Number(usedIn) / 10 ** inDec, outHuman = Number(amountOut) / 10 ** outDec;
        const mid = ctx.pricer.pairMid(l.m.market);
        const px = l.side === 'buy' ? inHuman / outHuman : outHuman / inHuman; // quote per base
        const bps = (px / mid - 1) * 1e4;
        if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'out_of_band', px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
          return;
        }
        const key = `${l.m.market}|${l.size}`;
        let row = rowByKey.get(key);
        if (!row) {
          // the maker's spread and fee are inside the quoted amount
          row = { venueId: meta.id, market: l.m.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: 0, ts };
          rowByKey.set(key, row);
        }
        if (!full) row.filledFull = false;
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
