import { useEffect, useState, type ReactNode } from 'react';
import { CEX_TAKER_FEE_BPS, REF_SOURCE_NAME, cexFeeBps, type BenchmarksResponse, type CexFeeTier, type Product } from '@shared';
import { C, chainColor } from '../theme';
import { useDashboard } from '../store';
import { fetchBenchmarks } from '../lib/api';
import { ChainLogo, MoreInfo, NextUpdate, Panel, SectionHead, Select } from '../components/ui';
import { fmtBps, sizeLabel } from '../lib/format';

/**
 * Three comparisons that are not venues, each a median over the page's span
 * (the last 24 hours, or the selected date range). All of the maths is the
 * server's (`benchmarks` in @shared); this file only lays the answers out.
 *  - Value of PropAMMs: each router quoted with and without its propAMM sources.
 *  - Router Quotes Against Simulation: the quote against its own transaction,
 *    executed in a simulation.
 *  - Centralised Exchanges: each exchange's order book walked at every size,
 *    plus the taker fee of the chosen tier.
 */

const th = { textAlign: 'right', padding: '8px 10px', fontSize: 10, color: C.text3, fontWeight: 500 } as const;
const first = { textAlign: 'left', padding: '8px 12px', fontSize: 9, letterSpacing: '.08em', color: C.faint2, fontWeight: 400 } as const;

interface Row { key: string; label: ReactNode; cells: Record<number, { main: string | null; sub?: string; tone?: 'good' | 'bad'; title: string }> }

/** the dashboard's hover card (the same box the overviews use), shared by every table here. */
type TipFn = (e: React.MouseEvent | React.FocusEvent, text: string) => void;
/** hover/focus handlers that show `text` in the card. */
const tipProps = (show: TipFn, hide: () => void, text: string | undefined) => (text
  ? { onMouseEnter: (e: React.MouseEvent) => show(e, text), onMouseLeave: hide, onFocus: (e: React.FocusEvent) => show(e, text), onBlur: hide }
  : {});

function SizeTable({ head, rows, sizes, empty, show, hide }: { head: string; rows: Row[]; sizes: number[]; empty: string; show: TipFn; hide: () => void }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 920, fontSize: 11 }}>
        <thead><tr><th style={first}>{head}</th>{sizes.map((s) => <th key={s} style={th}>{sizeLabel(s)}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} style={{ borderTop: `1px solid ${C.line2}` }}>
              <td style={{ padding: '7px 12px', whiteSpace: 'nowrap', color: C.text }}>{r.label}</td>
              {sizes.map((s) => {
                const c = r.cells[s];
                return (
                  <td key={s} tabIndex={0} aria-label={c?.title} {...tipProps(show, hide, c?.title)}
                    style={{ padding: '7px 10px', textAlign: 'right', borderLeft: `1px solid ${C.line3}`, whiteSpace: 'nowrap', background: c?.tone === 'good' ? 'var(--best-bg)' : c?.tone === 'bad' ? 'var(--worst-bg)' : 'transparent' }}>
                    {c?.main == null ? <div style={{ fontSize: 13, color: C.faint2 }}>–</div> : <div style={{ fontSize: 13, fontWeight: 600, color: C.textStrong }}>{c.main}</div>}
                    <div style={{ fontSize: 9, color: C.text3, marginTop: 2, minHeight: 11 }}>{c?.sub ?? ''}</div>
                  </td>
                );
              })}
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={sizes.length + 1} style={{ padding: 20, color: C.faint }}>{empty}</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

const FEE_LABEL: Record<CexFeeTier, string> = { none: 'No fee', top: 'Top tier', mid: 'Mid tier', entry: 'Entry tier' };
/** a difference this small is the two quotes being the same route, or noise. */
const FLAT_BPS = 0.05;

export function BenchmarkSections({ product, span, k }: { product: Product; span: { from: number; to: number } | null; k: number }) {
  const d = useDashboard();
  const [data, setData] = useState<BenchmarksResponse | null>(null);
  const [tier, setTier] = useState<CexFeeTier>('top');
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const show: TipFn = (e, text) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setTip({ x: r.left + r.width / 2, y: r.bottom + 6, text });
  };
  const hide = (): void => setTip(null);
  useEffect(() => {
    if (!span) { setData(null); return; }
    let live = true;
    fetchBenchmarks(product.id, span.from, span.to).then((b) => { if (live) setData(b); }).catch(() => { if (live) setData(null); });
    return () => { live = false; };
  }, [product.id, span?.from, span?.to]);

  const sizes = d.sizes;
  const chains = d.chainIds.filter((c) => !d.chainOff[c]);
  const spanText = `${product.label} · median over ${data ? `${data.ticks} snapshots` : 'the span'} (${d.range ? 'the selected date range' : 'the last 24 hours'})`;
  const unit = k === 2 ? 'round trip' : 'per trade';
  const venueLabel = (venueId: string, chain: string): ReactNode => (
    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <ChainLogo chain={chain} name={d.chainName(chain)} color={chainColor(chain, d.theme)} size={16} />
      {d.venuesById[venueId]?.name ?? venueId} <span style={{ color: C.text3 }}>· {d.chainName(chain)}</span>
    </span>
  );
  const order = (a: { chain: string; venueId: string }, b: { chain: string; venueId: string }) => d.chainIds.indexOf(a.chain as never) - d.chainIds.indexOf(b.chain as never) || a.venueId.localeCompare(b.venueId);

  const propRows: Row[] = (data?.propValue ?? []).filter((r) => chains.includes(r.chain)).sort(order).map((r) => ({
    key: r.venueId, label: venueLabel(r.venueId, r.chain),
    cells: Object.fromEntries(sizes.map((s) => {
      const c = r.cells[s];
      if (!c || c.deltaBps == null || c.withBps == null || c.withoutBps == null) return [s, { main: null, title: 'no snapshot in which both quotes filled this size' }];
      const delta = c.deltaBps * k;
      const share = c.propShare ?? 0;
      return [s, {
        // signed like every other figure on the page: the change in COST that
        // propAMMs made (with − without), so minus is cheaper and plus is dearer
        main: Math.abs(delta) <= FLAT_BPS ? '0.00' : fmtBps(-delta, true),
        sub: `${fmtBps(c.withBps * k)} with · ${fmtBps(c.withoutBps * k)} without`,
        tone: delta > FLAT_BPS ? 'good' as const : delta < -FLAT_BPS ? 'bad' as const : undefined,
        title: `With propAMMs ${fmtBps(c.withBps * k)} bps, without ${fmtBps(c.withoutBps * k)} bps (${unit}, gas included). ${delta > FLAT_BPS ? `PropAMMs made this router ${fmtBps(delta)} bps cheaper` : delta < -FLAT_BPS ? `The router was ${fmtBps(-delta)} bps cheaper without propAMMs` : 'No difference'}. ${Math.round(share * 100)}% of the routed size crossed a propAMM. ${c.ticks} snapshots.`,
      }];
    })),
  }));

  const verifyRows: Row[] = (data?.verify ?? []).filter((r) => chains.includes(r.chain)).sort(order).map((r) => ({
    key: r.venueId,
    label: (
      <div>
        {venueLabel(r.venueId, r.chain)}
        {/* how long after the quote the transaction was simulated — what "right after" means */}
        <div tabIndex={0} style={{ display: 'inline-block', fontSize: 11, color: C.text2, marginTop: 3, marginLeft: 24, cursor: 'help', borderBottom: `1px dotted ${C.faint2}` }}
          {...tipProps(show, hide, r.delayMs == null
            ? 'The time between this router\'s quote and its simulation was not recorded in this span.'
            : `This router's transaction was simulated ${(r.delayMs / 1000).toFixed(1)} seconds after its quote arrived (the median over every simulated trade in the span). The price can move in that time, so each cell also shows the gap net of how far the reference price moved between the two moments.`)}>
          {r.delayMs == null ? 'delay not recorded' : `${(r.delayMs / 1000).toFixed(1)}s post quote`}
        </div>
      </div>
    ),
    cells: Object.fromEntries(sizes.map((s) => {
      const c = r.cells[s];
      if (!c || !c.legs) return [s, { main: null, title: 'not simulated at this size' }];
      const ran = c.legs - c.failed;
      const sub = [c.netBps != null ? `net ${fmtBps(c.netBps, true)}` : null, c.failed ? `${c.failed} of ${c.legs} reverted` : null].filter(Boolean).join(' · ');
      return [s, {
        main: c.gapBps == null ? null : fmtBps(c.gapBps, true), sub: sub || undefined,
        tone: c.failed || (c.gapBps != null && c.gapBps > 1) ? 'bad' as const : undefined,
        title: `${c.gapBps == null ? 'No leg executed' : `The simulated transaction returned ${c.gapBps > 0 ? `${fmtBps(c.gapBps)} bps less` : `${fmtBps(-c.gapBps)} bps more`} than the quote (median of each snapshot's worse side)`}. ${c.netBps == null ? '' : `Net of the reference price's movement between the quote and the simulation: ${fmtBps(c.netBps, true)} bps. `}${ran ? `${c.short} of ${ran} legs came back short. ` : ''}${c.legs} legs simulated, ${c.failed} reverted.`,
      }];
    })),
  }));

  const cexRows: Row[] = (data?.cex ?? []).sort((a, b) => a.market.localeCompare(b.market) || a.exchange.localeCompare(b.exchange)).map((r) => ({
    key: `${r.exchange}|${r.market}`,
    label: <span>{REF_SOURCE_NAME[r.exchange]} <span style={{ color: C.text3 }}>· {r.market}</span></span>,
    cells: Object.fromEntries(sizes.map((s) => {
      const c = r.cells[s];
      const fee = cexFeeBps(r.exchange, tier);
      if (!c || c.costBps == null) return [s, { main: null, title: c?.reason ?? 'no order book at this size' }];
      return [s, {
        main: fmtBps((c.costBps + fee) * k), sub: fee ? `book ${fmtBps(c.costBps * k)} + fee ${fmtBps(fee * k)}` : undefined,
        title: `Order book ${fmtBps(c.costBps * k)} bps (spread and depth) + taker fee ${fmtBps(fee * k)} bps, ${unit}. ${c.ticks} snapshots.`,
      }];
    })),
  }));

  return (
    <>
      <Panel>
        <SectionHead title="With PropAMMs vs Without PropAMMs" right={
          <MoreInfo label="About the value of propAMMs">
            <div style={{ color: C.text }}>{spanText}</div>
            <div>Each router is quoted twice, back to back: once as usual, and once with its propAMM sources excluded. Each cell is how much propAMMs changed that router's cost, in bps ({unit}, gas included): the cost with propAMMs minus the cost without. <b>Minus</b> (green) means the quote was that much cheaper with propAMMs; <b>plus</b> (red) means it was that much more expensive. Under it are the two costs themselves, with and without.</div>
            <div>Hover a cell for the share of the routed size that crossed a propAMM. A trade whose route used no propAMM is not asked twice: excluding them would change nothing, so its change is zero.</div>
            <div>This holds the router, the block and the size constant, so it isolates what propAMMs add to a router. It does not say whether a propAMM's price would still be there when a real transaction lands. The list of sources counted as propAMMs is on the Methodology tab.</div>
          </MoreInfo>} />
        <SizeTable show={show} hide={hide} head="ROUTER" rows={propRows} sizes={sizes} empty={data ? `no router was quoted both ways for ${product.label} in this span` : 'loading'} />
        <NextUpdate />
      </Panel>

      <Panel>
        <SectionHead title="Router quotes vs Simulation" right={
          <MoreInfo label="About router quotes against simulation">
            <div style={{ color: C.text }}>{spanText}</div>
            <div>A router's price is a quote from its API. Right after each quote, the transaction the router built for it is executed in a simulation at the chain's latest state, and the amount that arrives is compared with the amount quoted.</div>
            <div>The figure is how much less the simulated transaction returned than the quote, in bps; negative means it returned more. It is the median over the span of each snapshot's worse side. A count of reverted transactions is shown where any failed.</div>
            <div>The line under each router's name is how long after the quote its simulation ran (the median). The price can move in that time, so each cell also shows the gap <b>net</b> of how far the reference price moved between the two moments. The reference is recorded once a second, so for a router simulated in under a second the net figure barely differs from the raw one.</div>
            <div>Hover a cell for how many legs came back short. Price movement goes both ways; a router whose quotes overstate comes back short nearly every time.</div>
            <div>A simulation is not a fill: this shows whether a quote could be executed as promised at that moment, not what a real transaction gets after waiting to be included. DFlow is not simulated, and on Solana only legs spending USDC or SOL are.</div>
          </MoreInfo>} />
        <SizeTable show={show} hide={hide} head="ROUTER" rows={verifyRows} sizes={sizes} empty={data ? `no router transaction was simulated for ${product.label} in this span` : 'loading'} />
        <NextUpdate />
      </Panel>

      <Panel>
        <SectionHead title="Trade vs CEX" right={
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Select label="TAKER FEE" value={tier} options={(['none', 'top', 'mid', 'entry'] as CexFeeTier[]).map((t) => ({ value: t, label: FEE_LABEL[t] }))} onChange={(v) => setTier(v as CexFeeTier)} />
            <MoreInfo label="About the centralised exchange comparison">
              <div style={{ color: C.text }}>{spanText}</div>
              <div>Each exchange's order book is read at every snapshot and walked at each size: the average price to buy the size and to sell it, against that book's own mid price. That is the spread plus the depth the size uses up, in bps ({unit}).</div>
              <div>The taker fee is added on top and depends on the account. Top tier is the lowest published fee for the largest traders; entry tier is what a new account pays. Entry / top, in bps: {Object.entries(CEX_TAKER_FEE_BPS).map(([ex, f]) => `${REF_SOURCE_NAME[ex as keyof typeof REF_SOURCE_NAME]} ${f.entry} / ${f.top}`).join(', ')}. Coinbase's figures come from third-party trackers and are unconfirmed.</div>
              <div>Compare these with the Chain Overview above, which is the on-chain cost with gas. Withdrawal and deposit costs, and the time they take, are not included here.</div>
            </MoreInfo>
          </span>} />
        <SizeTable show={show} hide={hide} head="EXCHANGE" rows={cexRows} sizes={sizes} empty={data ? `no exchange order book for ${product.label} in this span` : 'loading'} />
        <NextUpdate />
      </Panel>

      {tip && (
        <div role="tooltip" style={{
          position: 'fixed', left: Math.max(158, Math.min(tip.x, window.innerWidth - 166)), transform: 'translateX(-50%)',
          top: tip.y, width: 'max-content', maxWidth: 300, zIndex: 90, pointerEvents: 'none',
          background: C.panel, border: `1px solid ${C.line}`, borderRadius: 6, padding: '12px 14px', fontSize: 13, lineHeight: 1.55,
          color: C.text2, boxShadow: '0 6px 24px rgba(0,0,0,0.18)',
        }}>{tip.text}</div>
      )}
    </>
  );
}
