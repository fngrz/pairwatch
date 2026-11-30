import { getAddress, parseAbi } from 'viem';
import type { ChainId, QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';

/**
 * ElfomoFi — a propAMM quoted DIRECTLY on-chain at the tick's pinned block,
 * through the venue's own helper contract:
 *
 *   ElfomoFiHelper.getOrderbook(base, quote) → the pool's depth as CUMULATIVE
 *   LEVELS per side: (amountIn, amountOut) points probed at the pool's actual
 *   depth breaks. Asks spend quote for base; bids spend base for quote.
 *
 * A size is priced by interpolating between the two levels it falls between
 * (`fillFromLevels`); a size past the last level does not fill. The helper
 * addresses are the ones KyberSwap's open-source integration ships
 * (kyberswap-dex-lib, liquidity-source/elfomofi), read 2026-11-30.
 *
 * Gas: the venue's swap entry point is not wired into the swap simulation yet,
 * so each leg carries KyberSwap's measured figure for an ElfomoFi swap
 * (308,000 gas) as its estimate, and its rows stay `method: 'quoter'`.
 *
 * Like every direct propAMM quote here: this is the pool's price for whoever
 * calls the helper, at one block. It says nothing about a maker repricing
 * before a real transaction lands.
 */

const HELPERS: Partial<Record<ChainId, `0x${string}`>> = {
  bsc: '0x78015E3544d989f0712a0b9986cB05838c3fE06D',
  base: '0xc1b13606FC7227f2554067aFb3fb12De75C02d81',
  robinhood: '0x20D24Ee45c9b338Ef7ACf2eEde75183B9E2C9E3c',
};
/** KyberSwap's measured swap gas for this venue (elfomofi/constant.go: defaultGas). */
const SWAP_GAS_ESTIMATE = 308_000;
const PER_SIDE_BAND_BPS = 2000;

const helperAbi = parseAbi([
  'struct Level { uint256 amountIn; uint256 amountOut; }',
  'struct Book { address base; address quote; Level[] askCumulativeLevels; Level[] bidCumulativeLevels; uint256 balanceBase; uint256 balanceQuote; }',
  'function getOrderbook(address base, address quote) view returns (Book book, uint256 blockNumber, uint256 blockTimestamp)',
]);

export interface CumulativeLevel { amountIn: bigint; amountOut: bigint }

/**
 * Output for `amountIn` from cumulative depth levels (ascending amountIn).
 * Between two levels the marginal price is taken as constant — the levels sit
 * at the pool's depth breaks, so this is the pool's own piecewise shape. The
 * first segment starts at the origin. Returns null when the size is past the
 * last level (the pool does not fill it) or there is no depth.
 */
export function fillFromLevels(levels: readonly CumulativeLevel[], amountIn: bigint): bigint | null {
  if (amountIn <= 0n || !levels.length) return null;
  let prevIn = 0n, prevOut = 0n;
  for (const l of levels) {
    if (l.amountIn <= prevIn) continue; // malformed / repeated point
    if (amountIn <= l.amountIn) {
      return prevOut + ((amountIn - prevIn) * (l.amountOut - prevOut)) / (l.amountIn - prevIn);
    }
    prevIn = l.amountIn; prevOut = l.amountOut;
  }
  return null;
}

interface Leg { addr: `0x${string}`; dec: number; tok: string }
interface ElfMarket { market: string; base: Leg; quote: Leg }

function legFor(displaySym: string, chain: ChainId): Leg | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments[chain];
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

export function createElfomoFiAdapter(chain: ChainId): VenueAdapter {
  const helper = HELPERS[chain];
  if (!helper) throw new Error(`elfomofi: no helper configured for chain '${chain}'`);
  const meta: VenueMeta = {
    id: `elfomofi-${chain}`, name: 'ElfomoFi', color: { light: '#B45309', dark: '#FBBF24' },
    kind: 'propamm', role: 'venue', chain, sinceUtc: '2026-11-30',
  };
  let markets: ElfMarket[] = [];
  let outageNoted: string | null = null;

  const book = (ctx: AdapterContext, m: ElfMarket) => ({ address: helper, abi: helperAbi, functionName: 'getOrderbook' as const, args: [m.base.addr, m.quote.addr] as const });

  return {
    chain,
    venues: () => [meta],

    /** a registered pair is a market when the helper returns depth for it. */
    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      const cands: ElfMarket[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym, chain), quote = legFor(qSym, chain);
        if (base && quote) cands.push({ market: pair.symbol, base, quote });
      }
      if (!cands.length) return;
      const res = await client.multicall({ contracts: cands.map((m) => book(ctx, m)), allowFailure: true });
      if (res.every((r) => r.status !== 'success') && markets.length) return; // the RPC, not the venue
      const found = cands.filter((_, i) => {
        const r = res[i];
        if (r.status !== 'success') return false;
        const b = (r.result as readonly [{ askCumulativeLevels: readonly unknown[]; bidCumulativeLevels: readonly unknown[] }, bigint, bigint])[0];
        return b.askCumulativeLevels.length > 0 || b.bidCumulativeLevels.length > 0;
      });
      const byMarket = new Map(markets.map((m) => [m.market, m]));
      for (const m of found) byMarket.set(m.market, m); // merge, never replace
      const before = markets.length;
      markets = [...byMarket.values()];
      if (markets.length !== before || before === 0) {
        ctx.note('venue.discovery', `ElfomoFi (${chain}): ${markets.length} market(s) — ${markets.map((m) => m.market).join(', ') || 'none'}`);
      }
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      const res = await client.multicall({ contracts: markets.map((m) => book(ctx, m)), allowFailure: true });
      // a venue that goes dark must say why
      const failed = res.every((r) => r.status !== 'success');
      if (failed && !outageNoted) {
        outageNoted = 'helper call failed for every market';
        ctx.note('venue.quote.unavailable', `ElfomoFi (${chain}): no quotes — ${outageNoted}`);
      } else if (!failed && outageNoted) {
        outageNoted = null;
        ctx.note('venue.quote.recovered', `ElfomoFi (${chain}): quoting again`);
      }

      const rows: QuoteRow[] = [];
      const ts = Date.now();
      markets.forEach((m, i) => {
        const mid = ctx.pricer.pairMid(m.market);
        if (mid <= 0) return; // reference not warm — no comparable row
        const r = res[i];
        const b = r.status === 'success' ? (r.result as readonly [{ askCumulativeLevels: readonly CumulativeLevel[]; bidCumulativeLevels: readonly CumulativeLevel[] }, bigint, bigint])[0] : null;
        for (const size of sizesUsd) {
          const side = (which: 'buy' | 'sell'): { px: number; bps: number } | null => {
            if (!b) {
              ctx.miss?.({ market: m.market, sizeUsd: size, side: which, status: 'reverted', reason: 'ElfomoFi helper call failed' });
              return null;
            }
            // BUY base: spend quote against the asks. SELL base: spend base against the bids.
            const inLeg = which === 'buy' ? m.quote : m.base, outLeg = which === 'buy' ? m.base : m.quote;
            const inHuman = ctx.pricer.tokenForUsd(inLeg.tok, size);
            const amountIn = BigInt(Math.round(inHuman * 10 ** inLeg.dec));
            const out = fillFromLevels(which === 'buy' ? b.askCumulativeLevels : b.bidCumulativeLevels, amountIn);
            if (out === null || out <= 0n) {
              ctx.miss?.({ market: m.market, sizeUsd: size, side: which, status: 'no_quote', reason: 'size is past the depth ElfomoFi posts' });
              return null;
            }
            const outHuman = Number(out) / 10 ** outLeg.dec;
            const px = which === 'buy' ? inHuman / outHuman : outHuman / inHuman;
            const bps = (px / mid - 1) * 1e4;
            if (!Number.isFinite(bps) || Math.abs(bps) > PER_SIDE_BAND_BPS) {
              ctx.miss?.({ market: m.market, sizeUsd: size, side: which, status: 'out_of_band', px, reason: `${Number.isFinite(bps) ? bps.toFixed(0) : '∞'}bps from the reference — outside the ±${PER_SIDE_BAND_BPS}bps sanity band` });
              return null;
            }
            return { px, bps };
          };
          const ask = side('buy'), bid = side('sell');
          if (!ask && !bid) continue;
          const row: QuoteRow = {
            venueId: meta.id, market: m.market, sizeUsd: size,
            askPx: ask?.px ?? 0, askBps: ask?.bps ?? 0, bidPx: bid?.px ?? 0, bidBps: bid?.bps ?? 0,
            // the maker's spread is inside the levels; no separate fee is reported
            spreadBps: 0, filledFull: true, feeBps: 0, ts,
          };
          if (ask) row.gasAsk = SWAP_GAS_ESTIMATE;
          if (bid) row.gasBid = SWAP_GAS_ESTIMATE;
          if (ask && bid) row.spreadBps = ask.bps - bid.bps; else row.oneSided = true;
          rows.push(row);
        }
      });
      return rows;
    },
  };
}
