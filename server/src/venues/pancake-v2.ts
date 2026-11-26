import { getAddress, parseAbi } from 'viem';
import type { QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, legFailure } from './quote-health.js';

/**
 * PancakeSwap v2 adapter (Arbitrum) — a plain Uniswap V2 constant-product AMM,
 * flat 25bps fee. Kept alongside the CLMM venues because a v2 pool's execution
 * degrades very differently with size (xy=k, no concentration), which is
 * exactly the comparison the Execution grid exists to show.
 *
 *  - discovery is factory.getPair per registered pair (one pool per pair, no
 *    tiers). V2 pools linger forever after LPs leave, so a $1000-per-side
 *    reserve floor (via ctx.pricer) gates out husks whose "quotes" would be
 *    pure slippage artifacts. Re-discovery re-checks (merge-safe).
 *  - quotes come from router.getAmountsOut over the direct [in, out] path —
 *    the canonical fee-inclusive V2 quote, no per-pool ABI surprises.
 *  - `feeBps` is the protocol constant 25 (0.25%, hardcoded in the pair's
 *    swap math) — there is nothing on-chain to read that could disagree.
 *  - a pair with no pool (or one quoting outside the sanity band) emits no row.
 */

const FACTORY = '0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E' as const;
const ROUTER = '0x8cFe327CEc66d1C090Dd72bd0FF11d690C33a2Eb' as const;

/** V2 swap fee — fixed in the pair contract's math. */
const FEE_BPS = 25;

/** reserve floor per side — below this a pool is a husk, not a venue. */
const MIN_RESERVE_USD = 1000;

/** per-side sanity band vs the pair reference — a "quote" thousands of bps out
 *  (drained pool / dust liquidity) is not a comparable execution. */
const PER_SIDE_BAND_BPS = 2000;

const factoryAbi = parseAbi([
  'function getPair(address tokenA, address tokenB) view returns (address)',
]);
const pairAbi = parseAbi([
  'function token0() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
]);
const routerAbi = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
]);

interface PancakeV2Market {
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

export function createPancakeV2Adapter(): VenueAdapter {
  const meta: VenueMeta = {
    id: 'pancake-v2-arbitrum',
    name: 'PancakeSwap v2',
    // lime/olive — the one green slot left: apart from the Pancake v3 teals,
    // Orca's sea-teal, Aerodrome blue and every warm amber in the palette.
    color: { light: '#4D7C0F', dark: '#A3E635' },
    kind: 'amm',
    role: 'venue',
    chain: 'arbitrum',
    sinceUtc: '2023-08-08',
  };
  const reportOutage = createQuoteOutageReporter(`${meta.name} (arbitrum)`);
  let markets: PancakeV2Market[] = [];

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
      if (!existing.length) { markets = []; ctx.note('venue.discovery', 'PancakeSwap v2 (arbitrum): no pools for any registered pair'); return; }
      // token0 maps reserve slots to legs so each side can be USD-valued for
      // the husk gate.
      const stateRes = await client.multicall({
        contracts: existing.flatMap((e) => [
          { address: e.pool, abi: pairAbi, functionName: 'token0' as const },
          { address: e.pool, abi: pairAbi, functionName: 'getReserves' as const },
        ]),
        allowFailure: true,
      });
      const next: PancakeV2Market[] = [];
      existing.forEach((e, i) => {
        const t0 = stateRes[i * 2], res = stateRes[i * 2 + 1];
        if (t0.status !== 'success' || res.status !== 'success') return;
        const token0 = getAddress((t0.result as string).toLowerCase());
        const [r0, r1] = res.result as readonly [bigint, bigint, number];
        const [baseRes, quoteRes] = token0 === e.cand.base.addr ? [r0, r1] : [r1, r0];
        const baseUsd = ctx.pricer.usdForToken(e.cand.base.tok, Number(baseRes) / 10 ** e.cand.base.dec);
        const quoteUsd = ctx.pricer.usdForToken(e.cand.quote.tok, Number(quoteRes) / 10 ** e.cand.quote.dec);
        if (baseUsd < MIN_RESERVE_USD || quoteUsd < MIN_RESERVE_USD) return; // husk — not a venue
        next.push({ market: e.cand.market, base: e.cand.base, quote: e.cand.quote });
      });
      // merge-safe: only replace when discovery succeeded end-to-end (it did if
      // we got here); a transient multicall failure throws before this line.
      markets = next;
      ctx.note('venue.discovery', `PancakeSwap v2 (arbitrum): ${markets.length} pool(s) (one pool per pair, ≥$${MIN_RESERVE_USD}/side)`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type Leg = { m: PancakeV2Market; size: number; side: 'buy' | 'sell'; inHuman: number };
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
          calls.push({ address: ROUTER, abi: routerAbi, functionName: 'getAmountsOut', args: [BigInt(Math.round(quoteIn * 10 ** m.quote.dec)), [m.quote.addr, m.base.addr]] });
          legs.push({ m, size, side: 'sell', inHuman: baseIn });
          calls.push({ address: ROUTER, abi: routerAbi, functionName: 'getAmountsOut', args: [BigInt(Math.round(baseIn * 10 ** m.base.dec)), [m.base.addr, m.quote.addr]] });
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
        const amounts = r.result as readonly bigint[];
        const amountOut = amounts[amounts.length - 1] ?? 0n;
        if (amountOut === 0n) {
          ctx.miss?.({ market: l.m.market, sizeUsd: l.size, side: l.side, status: 'no_quote', reason: 'quoter returned zero output' });
          continue;
        }
        const mid = ctx.pricer.pairMid(l.m.market);
        // realized pair-terms price for the leg (getAmountsOut is fee-inclusive)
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
          row = { venueId: meta.id, market: l.m.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: FEE_BPS, ts };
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
