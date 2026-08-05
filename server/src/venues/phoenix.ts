import { PublicKey, type Connection } from '@solana/web3.js';
import * as Phoenix from '@ellipsis-labs/phoenix-sdk';
import type { QuoteRow, VenueMeta } from '@shared';
import { TOKENS } from '@shared';
import type { VenueAdapter, AdapterContext } from './adapter.js';

/**
 * Phoenix adapter — Solana's on-chain central limit order book (Ellipsis Labs).
 *
 *  - ONE market: SOL/USDC. Phoenix has no factory to enumerate; markets are
 *    individually initialized accounts, so the canonical SOL/USDC market is
 *    pinned by address and discovery VALIDATES it instead of finding it
 *    (owner = Phoenix program, mints = registered wSOL/USDC, status Active).
 *    Liveness verified 2026-08-05: non-empty two-sided book bracketing the CEX
 *    mid, order-management transactions within the prior hour.
 *  - quoting is one `getAccountInfo` of the market (the full book lives in the
 *    single 1.7MB account) + an SDK deserialize, then a local taker walk of
 *    both sides at each notional — no simulation round-trips.
 *  - the taker fee comes from the market header (`takerFeeBps`), charged in
 *    quote terms on matched notional: a buy spends `in × (1+fee)` per matched
 *    quote unit, a sell receives `matched × (1−fee)`. Reported prices are
 *    fee-inclusive VWAPs (same convention as the Uniswap v3 adapter), and
 *    `feeBps` carries the header fee for the UI label.
 *  - a leg VWAPing outside the sanity band vs the CEX reference is dropped; a
 *    side that exhausts before the notional marks `filledFull: false` with the
 *    VWAP of what DID fill.
 */

/** canonical Phoenix SOL/USDC market account. */
const SOL_USDC_MARKET = new PublicKey('4DoNfFBfF7UokCC2FQzriy7yHK6DY6NVdYpuekQ5pRgg');
const MARKET_SYMBOL = 'SOL/USDC';
const BASE_TOKEN = 'WSOL';
const QUOTE_TOKEN = 'USDC';

/** per-side sanity band vs the pair reference (same rationale as uniswap-v3). */
const PER_SIDE_BAND_BPS = 2000;

const META: VenueMeta = {
  id: 'phoenix-solana',
  name: 'Phoenix',
  color: { light: '#9F1239', dark: '#FB7185' },
  kind: 'clob',
  role: 'venue',
  chain: 'solana',
  sinceUtc: '2023-02-15',
};

function solanaConn(ctx: AdapterContext): Connection {
  if (!ctx.solana) throw new Error('Solana adapter run without a Connection (core wiring bug)');
  return ctx.solana;
}

/** one taker walk of a book side. `levels` come from the SDK's UiLadder —
 *  price is quote-per-base, quantity is base units, best price first. */
function walkSide(
  levels: readonly Phoenix.UiLadderLevel[],
  budget: number,
  budgetIn: 'base' | 'quote',
): { baseFilled: number; quoteMatched: number; exhausted: boolean } {
  let remaining = budget;
  let baseFilled = 0;
  let quoteMatched = 0;
  for (const { price, quantity } of levels) {
    if (remaining <= 0 || price <= 0 || quantity <= 0) break;
    const levelBudgetInBase = budgetIn === 'base' ? remaining : remaining / price;
    const take = Math.min(quantity, levelBudgetInBase);
    baseFilled += take;
    quoteMatched += take * price;
    remaining -= budgetIn === 'base' ? take : take * price;
    if (remaining <= budget * 1e-9) { remaining = 0; break; }
  }
  return { baseFilled, quoteMatched, exhausted: remaining > 0 };
}

export function createPhoenixAdapter(): VenueAdapter {
  let market: Phoenix.MarketState | null = null;
  /** quote-outage latch — note once when quoting goes dark, announce recovery. */
  let outage: string | null = null;

  return {
    chain: 'solana',
    venues: () => [META],

    async discover(ctx: AdapterContext) {
      const conn = solanaConn(ctx);
      const info = await conn.getAccountInfo(SOL_USDC_MARKET, 'confirmed');
      if (!info) {
        market = null;
        ctx.note('venue.market.unlisted', `Phoenix: SOL/USDC market account ${SOL_USDC_MARKET.toBase58()} not found`);
        return;
      }
      if (!info.owner.equals(Phoenix.PROGRAM_ID)) {
        market = null;
        ctx.note('venue.market.unlisted', `Phoenix: market account owned by ${info.owner.toBase58()}, not the Phoenix program`);
        return;
      }
      const next = Phoenix.MarketState.load({ address: SOL_USDC_MARKET, buffer: info.data });
      const header = next.data.header;
      const baseMint = TOKENS[BASE_TOKEN]?.deployments.solana?.address;
      const quoteMint = TOKENS[QUOTE_TOKEN]?.deployments.solana?.address;
      if (header.baseParams.mintKey.toBase58() !== baseMint || header.quoteParams.mintKey.toBase58() !== quoteMint) {
        market = null;
        ctx.note('venue.market.unlisted', `Phoenix: market mints ${header.baseParams.mintKey.toBase58()}/${header.quoteParams.mintKey.toBase58()} don't match registered ${MARKET_SYMBOL}`);
        return;
      }
      if (Phoenix.toNum(header.status) !== Phoenix.MarketStatus.Active) {
        market = null;
        ctx.note('venue.market.unlisted', `Phoenix: ${MARKET_SYMBOL} market status is ${Phoenix.toNum(header.status)} (not Active)`);
        return;
      }
      market = next;
      ctx.note('venue.discovery', `Phoenix: ${MARKET_SYMBOL} live (taker fee ${next.data.takerFeeBps} bps, tick ${next.ticksToFloatPrice(1)}, seq ${next.getMarketSequenceNumber()})`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      if (!market) return [];
      const mid = ctx.pricer.pairMid(MARKET_SYMBOL);
      if (mid <= 0) return []; // reference not warm — no comparable row

      const conn = solanaConn(ctx);
      let slot: number;
      try {
        const res = await conn.getAccountInfoAndContext(SOL_USDC_MARKET, 'confirmed');
        if (!res.value) throw new Error('market account missing');
        market.reload(res.value.data);
        slot = res.context.slot;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (outage !== reason) {
          outage = reason;
          ctx.note('venue.quote.unavailable', `Phoenix quotes unavailable — market fetch failed with "${reason}"`);
        }
        return [];
      }
      if (outage) {
        ctx.note('venue.quote.recovered', `Phoenix quoting again (was "${outage}")`);
        outage = null;
      }

      // full-depth L2, expiry-filtered against the fetch's own slot/clock
      const ladder = market.getUiLadder(-1, slot, Math.floor(Date.now() / 1000));
      const feeBps = market.data.takerFeeBps;
      const feeMul = feeBps / 1e4;
      const ts = Date.now();
      const rows: QuoteRow[] = [];

      for (const size of sizesUsd) {
        const quoteIn = ctx.pricer.tokenForUsd(QUOTE_TOKEN, size);
        const baseIn = ctx.pricer.tokenForUsd(BASE_TOKEN, size);
        if (quoteIn <= 0 || baseIn <= 0) continue;

        const row: QuoteRow = {
          venueId: META.id, market: MARKET_SYMBOL, sizeUsd: size,
          bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0,
          filledFull: true, feeBps, ts,
        };

        // BUY base: spend the quote notional into the asks. The fee is levied
        // on matched quote, so only in/(1+fee) is available to match; the
        // reported VWAP is all-in quote spent per base received.
        const buy = walkSide(ladder.asks, quoteIn / (1 + feeMul), 'quote');
        if (buy.baseFilled > 0) {
          const askPx = (buy.quoteMatched * (1 + feeMul)) / buy.baseFilled;
          const askBps = (askPx / mid - 1) * 1e4;
          if (Number.isFinite(askBps) && Math.abs(askBps) <= PER_SIDE_BAND_BPS) {
            row.askPx = askPx;
            row.askBps = askBps;
            if (buy.exhausted) row.filledFull = false;
          }
        }

        // SELL base: put the base notional through the bids; receive matched
        // quote less the fee. VWAP is quote received per base sold.
        const sell = walkSide(ladder.bids, baseIn, 'base');
        if (sell.baseFilled > 0) {
          const bidPx = (sell.quoteMatched * (1 - feeMul)) / sell.baseFilled;
          const bidBps = (bidPx / mid - 1) * 1e4;
          if (Number.isFinite(bidBps) && Math.abs(bidBps) <= PER_SIDE_BAND_BPS) {
            row.bidPx = bidPx;
            row.bidBps = bidBps;
            if (sell.exhausted) row.filledFull = false;
          }
        }

        const hasBid = row.bidPx > 0, hasAsk = row.askPx > 0;
        if (!hasBid && !hasAsk) continue; // neither side executable at this size
        if (hasBid && hasAsk) row.spreadBps = row.askBps - row.bidBps;
        else row.oneSided = true;
        rows.push(row);
      }
      return rows;
    },
  };
}
