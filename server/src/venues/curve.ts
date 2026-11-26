import { getAddress, parseAbi } from 'viem';
import type { QuoteRow, VenueMeta } from '@shared';
import { PAIRS, TOKENS, tokenKeyForDisplay } from '@shared';
import { evmClient, type VenueAdapter, type AdapterContext } from './adapter.js';
import { createQuoteOutageReporter, legFailure } from './quote-health.js';

/**
 * Curve adapter (Arbitrum) — StableSwap/CryptoSwap pools, direct pairs only.
 *
 *  - discovery asks the MetaRegistry (the aggregator over every Curve pool
 *    registry on the chain) for direct pools per registered pair, probes each
 *    with a $10k round trip and keeps the tightest spread. Only pairs whose
 *    BOTH legs have a token deployment on Arbitrum are candidates.
 *    Re-discovery re-picks as liquidity migrates (merge-safe).
 *  - Curve has TWO get_dy ABIs: StableSwap takes int128 indices, CryptoSwap
 *    (twocrypto/tricrypto) takes uint256 — different selectors, so the wrong
 *    one reverts. Discovery probes both and remembers which works per pool;
 *    quote() reuses the remembered variant.
 *  - get_dy output is fee-inclusive; `feeBps` comes from the MetaRegistry's
 *    get_fees (1e10 denominator), read at discovery — a display label, not an
 *    input to the price math.
 *  - NO multi-hop: WBTC/USDC and ETH/USDC on Arbitrum mostly route through
 *    USDT-legged tricrypto, so find_pools_for_coins may return nothing direct
 *    for them. A pair with no direct pool (or one quoting outside the sanity
 *    band at a size) simply emits no row.
 */

/** Curve MetaRegistry on Arbitrum (docs.curve.finance → registry contracts).
 *  Vyper, but standard ABI encoding — plain view calls via viem. */
const META_REGISTRY = '0x13526206545e2DC7CcfBaF28dC88F440ce7AD3e0' as const;

/** per-side sanity band vs the pair reference — a "quote" thousands of bps out
 *  (drained pool / dust liquidity) is not a comparable execution. */
const PER_SIDE_BAND_BPS = 2000;

const metaRegistryAbi = parseAbi([
  'function find_pools_for_coins(address _from, address _to) view returns (address[])',
  'function get_coin_indices(address _pool, address _from, address _to) view returns (int128, int128, bool)',
  'function get_fees(address _pool) view returns (uint256[10])',
]);
/** the two get_dy shapes — kept as separate ABIs so a multicall entry pins
 *  exactly one selector (an overloaded ABI would let viem pick by args, and
 *  bigint args match both). */
const stableDyAbi = parseAbi([
  'function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)',
]);
const cryptoDyAbi = parseAbi([
  'function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)',
]);
type DySig = 'int128' | 'uint256';
const dyAbiFor = (sig: DySig) => (sig === 'int128' ? stableDyAbi : cryptoDyAbi);

interface CurveMarket {
  market: string;
  pool: `0x${string}`;
  i: bigint;             // base coin index in the pool
  j: bigint;             // quote coin index in the pool
  sig: DySig;            // which get_dy the pool answers (probed at discovery)
  feeBps: number;
  base: { addr: `0x${string}`; dec: number; tok: string };
  quote: { addr: `0x${string}`; dec: number; tok: string };
}

/** token leg for a pair-symbol side on Arbitrum (undefined = not deployed there). */
function legFor(displaySym: string): { addr: `0x${string}`; dec: number; tok: string } | undefined {
  const key = tokenKeyForDisplay(displaySym);
  const dep = TOKENS[key]?.deployments.arbitrum;
  return dep ? { addr: getAddress(dep.address.toLowerCase()), dec: dep.decimals, tok: key } : undefined;
}

export function createCurveAdapter(): VenueAdapter {
  const meta: VenueMeta = {
    id: 'curve-arbitrum',
    name: 'Curve',
    // red family (Curve's red/blue gradient brand) — checked distinct from the
    // uni pinks, Phoenix's deep rose (#9F1239/#FB7185) and the ambers/golds in
    // both themes.
    color: { light: '#C62828', dark: '#EF5350' },
    kind: 'amm',
    role: 'venue',
    chain: 'arbitrum',
    sinceUtc: '2021-09-10',
  };
  const reportOutage = createQuoteOutageReporter(`${meta.name} (arbitrum)`);
  let markets: CurveMarket[] = [];

  return {
    chain: 'arbitrum',
    venues: () => [meta],

    async discover(ctx: AdapterContext) {
      const client = evmClient(ctx);
      type PairCand = { market: string; base: NonNullable<ReturnType<typeof legFor>>; quote: NonNullable<ReturnType<typeof legFor>> };
      const pairCands: PairCand[] = [];
      for (const pair of PAIRS) {
        const [bSym, qSym] = pair.symbol.split('/');
        const base = legFor(bSym), quote = legFor(qSym);
        if (!base || !quote) continue; // pair not deployed on Arbitrum
        pairCands.push({ market: pair.symbol, base, quote });
      }
      if (!pairCands.length) { markets = []; return; }
      const poolsRes = await client.multicall({
        contracts: pairCands.map((p) => ({
          address: META_REGISTRY, abi: metaRegistryAbi, functionName: 'find_pools_for_coins' as const,
          args: [p.base.addr, p.quote.addr] as const,
        })),
        allowFailure: true,
      });
      type Cand = { pair: PairCand; pool: `0x${string}` };
      const cands: Cand[] = [];
      poolsRes.forEach((r, idx) => {
        if (r.status !== 'success') return;
        const seen = new Set<string>();
        for (const raw of r.result as readonly `0x${string}`[]) {
          const pool = getAddress(raw.toLowerCase());
          if (pool === '0x0000000000000000000000000000000000000000' || seen.has(pool)) continue;
          seen.add(pool);
          cands.push({ pair: pairCands[idx], pool });
        }
      });
      if (!cands.length) { markets = []; ctx.note('venue.discovery', 'Curve (arbitrum): no direct pools for any registered pair'); return; }
      const idxRes = await client.multicall({
        contracts: cands.map((c) => ({
          address: META_REGISTRY, abi: metaRegistryAbi, functionName: 'get_coin_indices' as const,
          args: [c.pool, c.pair.base.addr, c.pair.quote.addr] as const,
        })),
        allowFailure: true,
      });
      type Indexed = Cand & { i: bigint; j: bigint };
      const indexed: Indexed[] = [];
      idxRes.forEach((r, k) => {
        if (r.status !== 'success') return;
        const [i, j, isUnderlying] = r.result as readonly [bigint, bigint, boolean];
        // underlying legs (metapool basset routing) need get_dy_underlying —
        // out of scope, like multi-hop. Direct coin indices only.
        if (isUnderlying) return;
        indexed.push({ ...cands[k], i, j });
      });
      // Probe every pool with a $10k round trip THROUGH BOTH get_dy shapes:
      // the surviving shape identifies the pool family, the numbers score it.
      // A pool where every probe fails/zeroes or lands outside the band
      // (dust/drained) is dropped.
      const PROBE_USD = 10_000;
      type Probe = { c: Indexed; side: 'buy' | 'sell'; sig: DySig; inHuman: number };
      const probes: Probe[] = [];
      const probeCalls: any[] = [];
      for (const c of indexed) {
        const quoteIn = ctx.pricer.tokenForUsd(c.pair.quote.tok, PROBE_USD);
        const baseIn = ctx.pricer.tokenForUsd(c.pair.base.tok, PROBE_USD);
        if (quoteIn <= 0 || baseIn <= 0) continue;
        const dxQuote = BigInt(Math.round(quoteIn * 10 ** c.pair.quote.dec));
        const dxBase = BigInt(Math.round(baseIn * 10 ** c.pair.base.dec));
        for (const sig of ['int128', 'uint256'] as DySig[]) {
          probes.push({ c, side: 'buy', sig, inHuman: quoteIn });
          probeCalls.push({ address: c.pool, abi: dyAbiFor(sig), functionName: 'get_dy', args: [c.j, c.i, dxQuote] });
          probes.push({ c, side: 'sell', sig, inHuman: baseIn });
          probeCalls.push({ address: c.pool, abi: dyAbiFor(sig), functionName: 'get_dy', args: [c.i, c.j, dxBase] });
        }
      }
      const probeRes = probeCalls.length
        ? await client.multicall({ contracts: probeCalls, allowFailure: true })
        : [];
      const sides = new Map<Indexed, Record<DySig, { ask?: number; bid?: number }>>();
      probes.forEach((p, k) => {
        const r = probeRes[k];
        if (r?.status !== 'success') return;
        const out = r.result as bigint;
        if (out === 0n) return;
        const px = p.side === 'buy'
          ? p.inHuman / (Number(out) / 10 ** p.c.pair.base.dec)   // quote in / base out
          : (Number(out) / 10 ** p.c.pair.quote.dec) / p.inHuman; // quote out / base in
        const mid = ctx.pricer.pairMid(p.c.pair.market);
        // band-gate each probed leg (a cold reference can't gate — quote() will)
        if (mid > 0 && Math.abs((px / mid - 1) * 1e4) > PER_SIDE_BAND_BPS) return;
        const bySig = sides.get(p.c) ?? { int128: {}, uint256: {} };
        if (p.side === 'buy') bySig[p.sig].ask = px;
        else bySig[p.sig].bid = px;
        sides.set(p.c, bySig);
      });
      // per pair: tightest probed round-trip spread wins; a one-sided pool
      // ranks behind every two-sided one (same scoring as uniswap-v3.ts).
      const best = new Map<string, { c: Indexed; sig: DySig; score: number }>();
      for (const c of indexed) {
        const bySig = sides.get(c);
        if (!bySig) continue; // all probes failed/zero/out-of-band — not a live pool for us
        // int128 first: a pool answering both shapes (shouldn't happen — the
        // selectors differ) is treated as StableSwap.
        for (const sig of ['int128', 'uint256'] as DySig[]) {
          const s = bySig[sig];
          if (!s.ask && !s.bid) continue;
          const score = s.ask && s.bid && s.bid > 0 ? s.ask / s.bid : 1e9;
          const cur = best.get(c.pair.market);
          if (!cur || score < cur.score) best.set(c.pair.market, { c, sig, score });
          break; // first answering shape is the pool's shape
        }
      }
      const winners = [...best.values()];
      const feeRes = winners.length
        ? await client.multicall({
            contracts: winners.map((w) => ({
              address: META_REGISTRY, abi: metaRegistryAbi, functionName: 'get_fees' as const,
              args: [w.c.pool] as const,
            })),
            allowFailure: true,
          })
        : [];
      const next: CurveMarket[] = winners.map((w, k) => {
        const r = feeRes[k];
        // get_fees[0] = the pool fee, 1e10 denominator → bps = fee / 1e6
        const fee = r?.status === 'success' ? (r.result as readonly bigint[])[0] : 0n;
        return {
          market: w.c.pair.market, pool: w.c.pool, i: w.c.i, j: w.c.j, sig: w.sig,
          feeBps: Number(fee) / 1e6, base: w.c.pair.base, quote: w.c.pair.quote,
        };
      });
      // merge-safe: only replace when discovery succeeded end-to-end (it did if
      // we got here); a transient multicall failure throws before this line.
      markets = next;
      ctx.note('venue.discovery', `Curve (arbitrum): ${markets.length} pool(s) (tightest probed spread per pair; direct pools only)`);
    },

    async quote(ctx: AdapterContext, sizesUsd: readonly number[]): Promise<QuoteRow[]> {
      const client = evmClient(ctx);
      if (!markets.length) return [];
      type Leg = { m: CurveMarket; size: number; side: 'buy' | 'sell'; inHuman: number };
      const legs: Leg[] = [];
      const calls: any[] = [];
      for (const m of markets) {
        if (ctx.pricer.pairMid(m.market) <= 0) continue; // reference not warm — no comparable row
        const abi = dyAbiFor(m.sig);
        for (const size of sizesUsd) {
          // BUY base: exact-in the quote leg; SELL base: exact-in the base leg.
          const quoteIn = ctx.pricer.tokenForUsd(m.quote.tok, size);
          const baseIn = ctx.pricer.tokenForUsd(m.base.tok, size);
          if (quoteIn <= 0 || baseIn <= 0) continue;
          legs.push({ m, size, side: 'buy', inHuman: quoteIn });
          calls.push({ address: m.pool, abi, functionName: 'get_dy', args: [m.j, m.i, BigInt(Math.round(quoteIn * 10 ** m.quote.dec))] });
          legs.push({ m, size, side: 'sell', inHuman: baseIn });
          calls.push({ address: m.pool, abi, functionName: 'get_dy', args: [m.i, m.j, BigInt(Math.round(baseIn * 10 ** m.base.dec))] });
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
        const out = r.result as bigint;
        if (out === 0n) continue;
        const mid = ctx.pricer.pairMid(l.m.market);
        // realized pair-terms price for the leg (get_dy output is fee-inclusive)
        const px = l.side === 'buy'
          ? l.inHuman / (Number(out) / 10 ** l.m.base.dec)   // quote in / base out
          : (Number(out) / 10 ** l.m.quote.dec) / l.inHuman; // quote out / base in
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
        else row.oneSided = true; // one leg failed the band/pool — show the real side only
      }
      return rows.filter((r) => r.bidPx > 0 || r.askPx > 0);
    },
  };
}
