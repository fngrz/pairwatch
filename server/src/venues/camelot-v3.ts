import { getAddress, parseAbi } from 'viem';
import type { QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, legFailure } from './quote-health.js';

/**
 * Camelot v3 adapter (Arbitrum) — an Algebra-based CLMM, the v3-style venue
 * family's dynamic-fee branch.
 *
 *  - Algebra keeps ONE pool per token pair (no fee tiers — the fee floats per
 *    pool, and per direction), so discovery is factory.poolByPair + a
 *    pool.liquidity() > 0 gate per registered pair: no tier fan-out, no
 *    deepest-tier pick. Only pairs whose BOTH legs have a token deployment on
 *    Arbitrum are candidates. Re-discovery re-checks (merge-safe).
 *  - quotes come from the Algebra Quoter's quoteExactInputSingle via eth_call
 *    (nonpayable but made for offchain callers). Unlike Uniswap's QuoterV2 it
 *    takes POSITIONAL args (no params struct) and returns the fee it charged
 *    (pips, like Uniswap tiers: 100 = 0.01% = 1 bp), which is where
 *    `feeBps` comes from — the fee is dynamic, so it's a quote-time fact, not
 *    a discovery-time one.
 *  - a pair with no pool (or one quoting outside the sanity band at a size)
 *    simply emits no row.
 */

/** Camelot's Algebra deployment on Arbitrum (docs.camelot.exchange → contracts).
 *  Chain-verified: poolByPair(WETH, USDC) → 0xB1026b…7526 (live liquidity) and
 *  the quoter round-trips ETH/USDC within bps of the CEX mid at fee=100 pips. */
const FACTORY = '0x1a3c9B1d2F0529D97f2afC5136Cc23e58f1FD35B' as const;
const QUOTER = '0x0Fc73040b26E9bC8514fA028D998E73A254Fa76E' as const;

/** per-side sanity band vs the pair reference — a "quote" thousands of bps out
 *  (drained pool / dust liquidity) is not a comparable execution. */
const PER_SIDE_BAND_BPS = 2000;

const factoryAbi = parseAbi([
  'function poolByPair(address tokenA, address tokenB) view returns (address)',
]);
const poolAbi = parseAbi([
  'function liquidity() view returns (uint128)',
]);
const quoterAbi = parseAbi([
  'function quoteExactInputSingle(address tokenIn, address tokenOut, uint256 amountIn, uint160 limitSqrtPrice) returns (uint256 amountOut, uint16 fee)',
]);

interface CamelotMarket {
  market: string;
  base: { addr: `0x${string}`; dec: number; tok: string };
  quote: { addr: `0x${string}`; dec: number; tok: string };
}

/** token leg for a pair-symbol side on Arbitrum (undefined = not deployed there). */
function legFor(displaySym: string): { addr: `0x${string}`; dec: number; tok: string } | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments.arbitrum;
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

export function createCamelotV3Adapter(): VenueAdapter {
  const meta: VenueMeta = {
    id: 'camelot-v3-arbitrum',
    name: 'Camelot v3',
    // amber/gold, but a burnt-orange dark shade so it stays tellable-apart
    // from the Binance reference gold (#F0B90B) on dark charts.
    color: { light: '#B45309', dark: '#FCD34D' },
    kind: 'amm',
    role: 'venue',
    chain: 'arbitrum',
    sinceUtc: '2023-04-01',
  };
  const reportOutage = createQuoteOutageReporter(`${meta.name} (arbitrum)`);
  let markets: CamelotMarket[] = [];

  return {
    chain: 'arbitrum',
    venues: () => [meta],

    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      const cands: CamelotMarket[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym), quote = legFor(qSym);
        if (!base || !quote) continue; // pair not deployed on Arbitrum
        cands.push({ market: pair.symbol, base, quote });
      }
      if (!cands.length) { markets = []; return; }
      const poolRes = await client.multicall({
        contracts: cands.map((c) => ({
          address: FACTORY, abi: factoryAbi, functionName: 'poolByPair' as const,
          args: [c.base.addr, c.quote.addr] as const,
        })),
        allowFailure: true,
      });
      const existing: Array<{ cand: CamelotMarket; pool: `0x${string}` }> = [];
      poolRes.forEach((r, i) => {
        if (r.status !== 'success') return;
        const pool = r.result as `0x${string}`;
        if (pool && pool !== '0x0000000000000000000000000000000000000000') existing.push({ cand: cands[i], pool });
      });
      if (!existing.length) { markets = []; ctx.note('venue.discovery', 'Camelot v3 (arbitrum): no pools for any registered pair'); return; }
      const liqRes = await client.multicall({
        contracts: existing.map((e) => ({ address: e.pool, abi: poolAbi, functionName: 'liquidity' as const })),
        allowFailure: true,
      });
      const next = existing
        .filter((_, i) => liqRes[i].status === 'success' && (liqRes[i].result as bigint) > 0n)
        .map((e) => e.cand);
      // merge-safe: only replace when discovery succeeded end-to-end (it did if
      // we got here); a transient multicall failure throws before this line.
      markets = next;
      ctx.note('venue.discovery', `Camelot v3 (arbitrum): ${markets.length} pool(s) (one pool per pair — Algebra)`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type Leg = { m: CamelotMarket; size: number; side: 'buy' | 'sell'; inHuman: number };
      const legs: Leg[] = [];
      const calls: any[] = [];
      for (const m of markets) {
        if (ctx.pricer.pairMid(m.market) <= 0) continue; // reference not warm — no comparable row
        for (const size of sizesUsd) {
          // BUY base: exact-in the quote leg; SELL base: exact-in the base leg.
          const quoteIn = ctx.pricer.tokenForUsd(m.quote.tok, size);
          const baseIn = ctx.pricer.tokenForUsd(m.base.tok, size);
          if (quoteIn <= 0 || baseIn <= 0) continue;
          legs.push({ m, size, side: 'buy', inHuman: quoteIn });
          calls.push({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [m.quote.addr, m.base.addr, BigInt(Math.round(quoteIn * 10 ** m.quote.dec)), 0n] });
          legs.push({ m, size, side: 'sell', inHuman: baseIn });
          calls.push({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [m.base.addr, m.quote.addr, BigInt(Math.round(baseIn * 10 ** m.base.dec)), 0n] });
        }
      }
      if (!calls.length) return [];
      // quoter sims are gas-heavy — keep each aggregate comfortably under call caps
      const qRes = await client.multicall({ contracts: calls, allowFailure: true, batchSize: 4096 });
      // an all-failed round still walks the legs below, so each records its revert
      reportOutage(ctx, qRes);

      const rowByKey = new Map<string, QuoteRow>();
      const ts = Date.now();
      for (let i = 0; i < legs.length; i++) {
        const l = legs[i];
        const r = qRes[i];
        if (r.status !== 'success') { // pool can't serve this leg — stays one-sided/absent
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'reverted', reason: legFailure(r.error) });
          continue;
        }
        const [amountOut, fee] = r.result as readonly [bigint, number];
        if (amountOut === 0n) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'no_quote', reason: 'quoter returned zero output' });
          continue;
        }
        const mid = ctx.pricer.pairMid(l.m.market);
        // realized pair-terms price for the leg (quoter output is fee-inclusive)
        const px = l.side === 'buy'
          ? l.inHuman / (Number(amountOut) / 10 ** l.m.base.dec)   // quote in / base out
          : (Number(amountOut) / 10 ** l.m.quote.dec) / l.inHuman; // quote out / base in
        const bps = (px / mid - 1) * 1e4;
        if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) { // not a comparable execution
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'out_of_band', px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
          continue;
        }
        const key = `${l.m.market}|${l.size}`;
        let row = rowByKey.get(key);
        if (!row) {
          row = { venueId: meta.id, market: l.m.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: 0, ts };
          rowByKey.set(key, row);
        }
        // Algebra's fee is dynamic AND directional — report the mean of the two
        // legs' quote-time fees (pips → bps).
        const legFeeBps = fee / 100;
        row.feeBps = row.feeBps > 0 ? (row.feeBps + legFeeBps) / 2 : legFeeBps;
        if (l.side === 'buy') { row.askBps = bps; row.askPx = px; }
        else { row.bidBps = bps; row.bidPx = px; }
      }
      const rows = [...rowByKey.values()];
      for (const row of rows) {
        const hasBid = row.bidPx > 0, hasAsk = row.askPx > 0;
        if (hasBid && hasAsk) row.spreadBps = row.askBps - row.bidBps;
        else row.oneSided = true; // one leg failed the band/quoter — show the real side only
      }
      return rows.filter((r) => r.bidPx > 0 || r.askPx > 0);
    },
  };
}
