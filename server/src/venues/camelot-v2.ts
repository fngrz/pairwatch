import { getAddress, parseAbi } from 'viem';
import type { QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, legFailure } from './quote-health.js';

/**
 * Camelot v2 adapter (Arbitrum) — a Uniswap-V2-style constant-product AMM with
 * one Camelot twist: fees are dynamic and DIRECTIONAL. Each pair carries a
 * token0FeePercent and token1FeePercent (denominator 100000), and which one
 * applies depends on tokenIn.
 *
 *  - discovery is factory.getPair per registered pair (one pool per pair — no
 *    fee tiers). token0 is read alongside so reserve/fee ordering is known,
 *    and the directional fee percents come from getReserves — Camelot's
 *    getReserves returns them as extra fields (uint112, uint112, uint16,
 *    uint16), unlike the canonical V2 (uint112, uint112, uint32 timestamp).
 *    Re-discovery re-checks pools and refreshes fees (merge-safe).
 *  - quotes call pair.getAmountOut(amountIn, tokenIn) directly on the pool —
 *    it applies the correct directional fee internally, so the adapter never
 *    reimplements the fee math. Output is fee-inclusive.
 *  - `feeBps` is the BUY-direction fee (quote token in), read at discovery
 *    cadence: percent/100000 → bps is feePercent/10. It drifts only when
 *    Camelot governance retunes a pair, so quote-time freshness isn't needed.
 *  - a pair with no pool (or one quoting outside the sanity band) emits no row.
 */

const FACTORY = '0x6EcCab422D763aC031210895C81787E87B43A652' as const;

/** per-side sanity band vs the pair reference — a "quote" thousands of bps out
 *  (drained pool / dust liquidity) is not a comparable execution. */
const PER_SIDE_BAND_BPS = 2000;

const factoryAbi = parseAbi([
  'function getPair(address tokenA, address tokenB) view returns (address)',
]);
const pairAbi = parseAbi([
  'function token0() view returns (address)',
  // Camelot-specific shape: the directional fee percents ride along.
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint16 token0FeePercent, uint16 token1FeePercent)',
  'function getAmountOut(uint256 amountIn, address tokenIn) view returns (uint256)',
]);

interface CamelotV2Market {
  market: string;
  pool: `0x${string}`;
  feeBps: number;        // buy-direction (quote-in) fee, from getReserves
  base: { addr: `0x${string}`; dec: number; tok: string };
  quote: { addr: `0x${string}`; dec: number; tok: string };
}

/** token leg for a pair-symbol side on Arbitrum (undefined = not deployed there). */
function legFor(displaySym: string): { addr: `0x${string}`; dec: number; tok: string } | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments.arbitrum;
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

export function createCamelotV2Adapter(): VenueAdapter {
  const meta: VenueMeta = {
    id: 'camelot-v2-arbitrum',
    name: 'Camelot v2',
    // bronze/burnt-orange — same warm family as Camelot v3's amber but a
    // redder hue, and clearly apart from the Binance reference gold (#F0B90B).
    color: { light: '#9A3412', dark: '#FB923C' },
    kind: 'amm',
    role: 'venue',
    chain: 'arbitrum',
    sinceUtc: '2022-11-15',
  };
  const reportOutage = createQuoteOutageReporter(`${meta.name} (arbitrum)`);
  let markets: CamelotV2Market[] = [];

  return {
    chain: 'arbitrum',
    venues: () => [meta],

    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      type Cand = { market: string; base: NonNullable<ReturnType<typeof legFor>>; quote: NonNullable<ReturnType<typeof legFor>> };
      const cands: Cand[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym), quote = legFor(qSym);
        if (!base || !quote) continue; // pair not deployed on Arbitrum
        cands.push({ market: pair.symbol, base, quote });
      }
      if (!cands.length) { markets = []; return; }
      const poolRes = await client.multicall({
        contracts: cands.map((c) => ({
          address: FACTORY, abi: factoryAbi, functionName: 'getPair' as const,
          args: [c.base.addr, c.quote.addr] as const,
        })),
        allowFailure: true,
      });
      const existing: Array<{ cand: Cand; pool: `0x${string}` }> = [];
      poolRes.forEach((r, i) => {
        if (r.status !== 'success') return;
        const pool = r.result as `0x${string}`;
        if (pool && pool !== '0x0000000000000000000000000000000000000000') existing.push({ cand: cands[i], pool });
      });
      if (!existing.length) { markets = []; ctx.note('venue.discovery', 'Camelot v2 (arbitrum): no pools for any registered pair'); return; }
      // token0 fixes which of the directional fees applies per side; getReserves
      // carries the fee percents (and doubles as an empty-pool gate).
      const stateRes = await client.multicall({
        contracts: existing.flatMap((e) => [
          { address: e.pool, abi: pairAbi, functionName: 'token0' as const },
          { address: e.pool, abi: pairAbi, functionName: 'getReserves' as const },
        ]),
        allowFailure: true,
      });
      const next: CamelotV2Market[] = [];
      existing.forEach((e, i) => {
        const t0 = stateRes[i * 2], res = stateRes[i * 2 + 1];
        if (t0.status !== 'success' || res.status !== 'success') return;
        const token0 = getAddress((t0.result as string).toLowerCase());
        const [r0, r1, fee0, fee1] = res.result as readonly [bigint, bigint, number, number];
        if (r0 === 0n || r1 === 0n) return; // empty pool — nothing executable
        // BUY = quote token in → the fee of whichever slot the quote leg sits in.
        const buyFeePercent = token0 === e.cand.quote.addr ? fee0 : fee1;
        next.push({
          market: e.cand.market, pool: e.pool,
          feeBps: buyFeePercent / 10, // /100000 → fraction, ×10000 → bps
          base: e.cand.base, quote: e.cand.quote,
        });
      });
      // merge-safe: only replace when discovery succeeded end-to-end (it did if
      // we got here); a transient multicall failure throws before this line.
      markets = next;
      ctx.note('venue.discovery', `Camelot v2 (arbitrum): ${markets.length} pool(s) (one pool per pair, directional fees)`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type Leg = { m: CamelotV2Market; size: number; side: 'buy' | 'sell'; inHuman: number };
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
          calls.push({ address: m.pool, abi: pairAbi, functionName: 'getAmountOut', args: [BigInt(Math.round(quoteIn * 10 ** m.quote.dec)), m.quote.addr] });
          legs.push({ m, size, side: 'sell', inHuman: baseIn });
          calls.push({ address: m.pool, abi: pairAbi, functionName: 'getAmountOut', args: [BigInt(Math.round(baseIn * 10 ** m.base.dec)), m.base.addr] });
        }
      }
      if (!calls.length) return [];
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
        const amountOut = r.result as bigint;
        if (amountOut === 0n) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'no_quote', reason: 'quoter returned zero output' });
          continue;
        }
        const mid = ctx.pricer.pairMid(l.m.market);
        // realized pair-terms price for the leg (getAmountOut is fee-inclusive)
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
          row = { venueId: meta.id, market: l.m.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: l.m.feeBps, ts };
          rowByKey.set(key, row);
        }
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
