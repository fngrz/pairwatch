import { useMemo, useRef } from 'react';
import { SIZES_USD, TOKENS, CHAINS, pairOf, wrapBasisFor, type ChainId, type VenueMeta, type QuoteRow } from '@shared';
import { useDashboard } from '../store';
import { comboKey } from '../store';
import { useViewport } from '../lib/viewport';
import { C, hexA, pill, venueColor, chainColor, KIND_LABEL } from '../theme';
import { Panel, PanelHead, Field, MultiSelect, TogglePill } from '../components/ui';
import { QuoteCanvas } from '../components/QuoteCanvas';
import { sgn, sizeLabel, percentile, stdev } from '../lib/format';

const AX = 22; // bps axis half-range for the depth ladder

/** one legend/panel row: an active venue quoting one selected pair. */
export interface Combo { v: VenueMeta; pair: string; key: string }

export function ExecutionTab() {
  const d = useDashboard();
  const { mobile } = useViewport();
  const size = d.size;
  const allMarkets = d.state?.markets ?? [];
  const selectedPairs = d.selectedPairs;

  // (venue, market) combos a venue has EVER quoted this session — STICKY, so a
  // momentary gap in a WS frame can't hide a market or pop chips in/out.
  const seenVenuePairs = useRef(new Set<string>());
  useMemo(() => {
    if (!d.quotes) return;
    for (const r of d.quotes.rows) if (r.bidPx > 0 || r.askPx > 0) seenVenuePairs.current.add(`${r.venueId}|${r.market}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.quotes]);

  // filters: chain (dropdown), venue TYPE (dropdown), per-venue chips.
  const chainOk = (v: VenueMeta) => !v.chain || d.chainToggles[v.chain] !== false;
  const kindOk = (v: VenueMeta) => v.role === 'reference' || d.kindSel[v.kind] !== false;
  const visible = (v: VenueMeta) => chainOk(v) && kindOk(v);

  // chains carried by the registry — the CHAIN dropdown options.
  const chainOpts = useMemo(() => {
    const seen = new Set<ChainId>();
    for (const v of [...d.displayVenues, ...d.baselines]) if (v.chain) seen.add(v.chain);
    return [...seen].map((c) => ({ value: c, label: CHAINS[c].name }));
  }, [d.displayVenues, d.baselines]);

  // venue kinds present — the TYPE dropdown options.
  const kindOpts = useMemo(() => {
    const seen = new Set<string>();
    for (const v of [...d.displayVenues, ...d.baselines]) seen.add(v.kind);
    return [...seen].map((k) => ({ value: k, label: KIND_LABEL[k] ?? k.toUpperCase() }));
  }, [d.displayVenues, d.baselines]);

  // PAIR dropdown options: a pair with no quoting venue on any ENABLED chain is
  // disabled (still listed, greyed) rather than hidden.
  const pairOpts = useMemo(() => allMarkets.map((m) => {
    const available = [...d.displayVenues, ...d.baselines].some((v) =>
      chainOk(v) && seenVenuePairs.current.has(`${v.id}|${m}`));
    return { value: m, label: m, disabled: !available && d.quotes != null };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [allMarkets, d.displayVenues, d.baselines, d.chainToggles, d.quotes]);

  // venue chips: venues passing the chain/type filters that quote ANY selected pair.
  const quotesAnySelected = (v: VenueMeta) => selectedPairs.some((m) => seenVenuePairs.current.has(`${v.id}|${m}`));
  const shown = d.displayVenues.filter(visible).filter((v) => !d.quotes || quotesAnySelected(v));
  const shownBaselines = d.baselines.filter(visible).filter((v) => quotesAnySelected(v));
  const ref = d.reference;
  const chips: VenueMeta[] = [...shown, ...shownBaselines, ...(ref ? [ref] : [])];
  const active = chips.filter((v) => d.venueToggles[v.id]);
  const refName = ref?.name ?? 'the CEX reference';
  const taker = (d.state?.takerBps ?? 2.25).toFixed(2);

  // the active (venue, pair) combos — every panel renders from this list.
  const combos: Combo[] = useMemo(() => {
    const out: Combo[] = [];
    for (const v of active) {
      for (const m of selectedPairs) {
        if (v.role !== 'reference' && d.quotes && !seenVenuePairs.current.has(`${v.id}|${m}`)) continue;
        out.push({ v, pair: m, key: comboKey(v.id, m) });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active.map((v) => v.id).join(','), selectedPairs.join(','), d.quotes]);

  const row = (c: Combo, s: number): QuoteRow | undefined =>
    d.quotes?.rows.find((r) => r.venueId === c.v.id && r.market === c.pair && r.sizeUsd === s);

  // label = venue name (+ pool tier) + chain; the pair is appended when more
  // than one pair is on screen (it's the only ambiguity then).
  const comboName = (c: Combo): string => {
    const chainSuffix = c.v.chain ? ` · ${CHAINS[c.v.chain].name}` : '';
    const r = d.quotes?.rows.find((x) => x.venueId === c.v.id && x.market === c.pair);
    const tierSuffix = c.v.kind === 'amm' && r && r.feeBps > 0 ? ` ${(r.feeBps / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%` : '';
    const pairSuffix = selectedPairs.length > 1 ? ` · ${c.pair}` : '';
    return `${c.v.name}${tierSuffix}${chainSuffix}${pairSuffix}`;
  };
  const comboColor = (c: Combo): string =>
    d.grouped && c.v.role !== 'reference' ? chainColor(c.v.chain, d.theme) : venueColor(c.v, d.theme);

  // legend — active combos at the selected size, sorted by spread
  const legend = useMemo(() => {
    const leg = combos.map((c) => {
      const r = row(c, size);
      return {
        key: c.key, name: comboName(c), color: comboColor(c), baseline: c.v.role === 'baseline',
        spread: r?.spreadBps ?? 0, bid: r?.bidBps ?? 0, ask: r?.askBps ?? 0,
        vsCex: r?.cexAskBps, has: !!r,
        oneSided: !!r?.oneSided, hasBid: (r?.bidPx ?? 0) > 0, hasAsk: (r?.askPx ?? 0) > 0,
        full: r?.filledFull ?? true,
      };
    }).filter((x) => x.has);
    const rank = (x: { oneSided: boolean; full: boolean }) => (x.oneSided ? 2 : !x.full ? 1 : 0);
    leg.sort((a, b) => rank(a) - rank(b) || a.spread - b.spread);
    return leg;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [combos, size, d.frame, d.theme, d.grouped]);
  const tight = legend.find((x) => !x.oneSided && x.full && !x.baseline)?.key;

  // depth ladder — per size, per combo bar widths
  const depth = useMemo(() => SIZES_USD.map((sz) => {
    const segsBid: { w: number; color: string; full: boolean }[] = [];
    const segsAsk: { w: number; color: string; full: boolean }[] = [];
    for (const c of combos) {
      const r = row(c, sz);
      if (!r) continue;
      const wb = Math.min(50, Math.abs(Math.min(0, r.bidBps)) / AX * 50);
      const wa = Math.min(50, Math.max(0, r.askBps) / AX * 50);
      const color = comboColor(c);
      segsBid.push({ w: wb, color, full: r.filledFull });
      segsAsk.push({ w: wa, color, full: r.filledFull });
    }
    segsBid.sort((a, b) => b.w - a.w); segsAsk.sort((a, b) => b.w - a.w);
    return { label: sizeLabel(sz), highlight: sz === size, segsBid, segsAsk };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [combos, size, d.frame, d.theme, d.grouped]);

  // rolling stats — percentiles of the spread sample buffer per combo
  const stats = useMemo(() => {
    const rows = combos.map((c) => {
      const a = d.samples[c.key] ?? [];
      return {
        key: c.key, name: comboName(c), color: comboColor(c), baseline: c.v.role === 'baseline',
        p5: percentile(a, .05), p25: percentile(a, .25), p50: percentile(a, .5),
        p75: percentile(a, .75), p95: percentile(a, .95),
        avg: a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0, sd: stdev(a), n: a.length,
      };
    });
    const eligible = rows.filter((r) => !r.baseline && r.n > 0);
    const tightest = eligible.length ? eligible.reduce((m, r) => (r.p50 < m.p50 ? r : m), eligible[0]).key : null;
    return { rows, tightest };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [combos, d.frame, d.theme, d.grouped]);

  // ⚠ unit-conversion notes per selected pair — the CEX reference is shown in
  // each pair's OWN terms, driven by the @shared registries.
  const basisNotes = useMemo(() => {
    const notes: string[] = [];
    for (const m of selectedPairs) {
      const p = pairOf(m);
      if (!p) continue;
      const wrapSym = wrapBasisFor(p);
      const baseSym = p.symbol.split('/')[0];
      if (wrapSym) notes.push(`${m} trades a wrapped asset — the ${refName} reference is adjusted by the ${wrapSym} mid (wrapped/native basis), so the CEX line is shown in wrapped terms for a like-for-like comparison.`);
      else if (p.wrapBasisOverride === '') notes.push(`${m} trades ${baseSym}, a wrapped asset with NO CEX basis market — the ${refName} reference assumes parity with native ${p.base} (1:1 mint/redeemable, typically sub-bp).`);
    }
    // one stable-cross note covers every USDC pair (they share the same cross).
    const crossSym = selectedPairs.map((m) => TOKENS[pairOf(m)?.quote ?? '']?.usdtCross).find(Boolean);
    if (crossSym) notes.push(`Pairs are quoted in USDC but the ${refName} book is USDT — the reference is converted by the live ${crossSym} mid (the USDC/USDT basis is real, ~±10bps), not a $1 peg.`);
    return notes;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPairs.join(','), refName]);

  const pairsLabel = selectedPairs.length === allMarkets.length ? 'all pairs' : selectedPairs.join(' · ') || 'no pairs';

  return (
    <div>
      <div style={{ padding: '18px 18px 10px' }}>
        <div style={{ fontSize: 14, fontWeight: 600, letterSpacing: '.06em' }}>REALTIME EXECUTION COMPARISON</div>
        <div style={{ fontSize: 11, color: C.dim3, marginTop: 6, lineHeight: 1.55, maxWidth: 880 }}>
          Last 60s of quotes for the selected pairs at the chosen notional, as <span style={{ color: C.text3 }}>deltas vs the {refName} reference mid (bps)</span> — 0 is the CEX fair price, asks sit above, bids below.{' '}
          <span style={{ color: C.text3 }}>{refName}</span> walks its live book for the same size and overlays the taker fee ({taker} bps each side) — realized-vs-realized.
        </div>
      </div>

      {/* controls */}
      <div style={{ display: 'flex', alignItems: 'center', gap: mobile ? 10 : 16, flexWrap: 'wrap', padding: '6px 18px 16px' }}>
        <MultiSelect label="CHAIN" options={chainOpts}
          isOn={(c) => d.chainToggles[c] !== false}
          onToggle={(c) => d.toggleChain(c)}
          onSetAll={(cs, on) => d.setChains(cs, on)} />
        <MultiSelect label="PAIR" options={pairOpts}
          isOn={(m) => d.pairSel[m] !== false}
          onToggle={(m) => d.togglePair(m)}
          onSetAll={(ms, on) => d.setPairs(ms, on)} />
        <MultiSelect label="TYPE" options={kindOpts}
          isOn={(k) => d.kindSel[k] !== false}
          onToggle={(k) => d.toggleKind(k)}
          onSetAll={(ks, on) => d.setKinds(ks, on)} />
        <Field label="SIZE">
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {SIZES_USD.map((s) => <button key={s} type="button" aria-pressed={size === s} onClick={() => d.set('size', s)} style={pill(size === s)}>{sizeLabel(s)}</button>)}
          </div>
        </Field>
        <Field label="STYLE">
          <TogglePill label="GROUP BY CHAIN" on={d.grouped} onClick={() => d.set('grouped', !d.grouped)}
            title="on: color = chain, line type = venue type (AMM solid · PropAMM dashed · CLOB dotted); the CEX reference keeps its own color" />
        </Field>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', padding: '0 18px 16px' }}>
        <Field label="VENUES">
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {chips.map((v) => {
              const on = d.venueToggles[v.id];
              const color = d.grouped && v.role !== 'reference' ? chainColor(v.chain, d.theme) : venueColor(v, d.theme);
              const label = `${v.name}${v.chain ? ` · ${CHAINS[v.chain].name}` : ''}`.toUpperCase();
              return (
                <button key={v.id} type="button" aria-pressed={!!on} onClick={() => d.toggleVenue(v.id)} style={{
                  display: 'flex', alignItems: 'center', gap: 6, padding: '4px 9px', borderRadius: 4, cursor: 'pointer',
                  fontSize: 11, whiteSpace: 'nowrap',
                  border: `1px solid ${on ? hexA(color, 0.5) : 'var(--pill-border)'}`,
                  color: on ? C.text : C.faint2, background: on ? hexA(color, 0.12) : 'transparent',
                }}>
                  <span style={{ width: 7, height: 7, borderRadius: '50%', background: on ? color : C.ghost }} />
                  {label}
                </button>
              );
            })}
          </div>
        </Field>
      </div>

      {/* QUOTE — delta vs CEX */}
      <Panel style={{ margin: '0 18px 14px' }}>
        <PanelHead icon="~" title="DELTA_VS_CEX" sub={`${pairsLabel} · ${sizeLabel(size)} · last 60s · bps vs ${refName} mid`}
          right={<div style={{ fontSize: 9, color: C.faint2 }}>{d.grouped ? 'color = chain · line type = venue type · asks above 0, bids below' : 'solid = ask · dashed = bid'} · ★ = tightest</div>} />
        <div style={{ display: 'flex', flexDirection: mobile ? 'column' : 'row', alignItems: mobile ? 'stretch' : 'flex-start', padding: '8px 8px 4px' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <QuoteCanvas combos={combos} colorOf={comboColor} />
          </div>
          <div style={{ flex: 'none', width: mobile ? 'auto' : 420, margin: mobile ? '10px 4px 4px' : '6px 8px 0 14px', background: C.overlay, border: `1px solid ${C.line}`, padding: '8px 10px', maxHeight: 360, overflowY: 'auto' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 42px 42px 42px 50px', gap: '2px 6px', fontSize: 8.5, color: C.faint2, letterSpacing: '.05em', paddingBottom: 5, borderBottom: `1px solid ${C.line}` }}>
              <div>VENUE</div><div style={{ textAlign: 'right' }}>SPREAD</div><div style={{ textAlign: 'right' }}>BID</div><div style={{ textAlign: 'right' }}>ASK</div><div style={{ textAlign: 'right' }}>vs CEX</div>
            </div>
            {legend.map((r) => (
              <div key={r.key} style={{ display: 'grid', gridTemplateColumns: '1fr 42px 42px 42px 50px', gap: '2px 6px', fontSize: 11, padding: '4px 0', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: r.color, flex: 'none' }} />
                  <span style={{ color: C.text2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{r.name}</span>
                  {!r.full
                    ? <span title="liquidity exhausts before the full notional — the price shown is for a partial fill" style={{ flex: 'none', fontSize: 7.5, color: C.amber, border: `1px solid color-mix(in srgb, var(--amber) 45%, transparent)`, borderRadius: 3, padding: '0 3px', letterSpacing: '.04em' }}>PARTIAL</span>
                    : r.key === tight
                      ? <span style={{ flex: 'none', fontSize: 9, color: C.green }}>★</span>
                      : null}
                </div>
                <div style={{ textAlign: 'right', color: r.oneSided || !r.full ? C.faint2 : r.key === tight ? C.green : C.text, fontWeight: 600 }}>{r.oneSided ? '—' : r.spread.toFixed(2)}</div>
                <div style={{ textAlign: 'right', color: r.hasBid ? C.red : C.faint2 }}>{r.hasBid ? sgn(r.bid) : 'n/a'}</div>
                <div style={{ textAlign: 'right', color: r.hasAsk ? C.green : C.faint2 }}>{r.hasAsk ? sgn(r.ask) : 'n/a'}</div>
                <div style={{ textAlign: 'right', color: r.vsCex == null ? C.faint2 : r.vsCex > 0.05 ? C.red : r.vsCex < -0.05 ? C.green : C.dim, fontWeight: 600 }}>
                  {r.vsCex == null ? '—' : sgn(r.vsCex)}
                </div>
              </div>
            ))}
          </div>
        </div>
        {basisNotes.map((n, i) => (
          <div key={i} style={{ padding: '0 14px 10px', fontSize: 9.5, color: C.amber, lineHeight: 1.5 }}>
            ⚠ {n}
          </div>
        ))}
      </Panel>

      {/* BID_ASK_DEPTH */}
      <Panel style={{ margin: '0 18px 14px' }}>
        <PanelHead icon="≡" title="BID_ASK_DEPTH" sub={`${pairsLabel} · spread vs ${refName} mid (bps) by trade size`} />
        <div style={{ padding: '16px 18px 8px' }}>
          <div style={{ display: 'flex', paddingLeft: 64, marginBottom: 10 }}>
            <div style={{ flex: 1, textAlign: 'center', fontSize: 9, color: C.faint2, letterSpacing: '.1em' }}>BIDS — below mid</div>
            <div style={{ flex: 1, textAlign: 'center', fontSize: 9, color: C.faint2, letterSpacing: '.1em' }}>ASKS — above mid</div>
          </div>
          {depth.map((rowd) => (
            <div key={rowd.label} style={{ display: 'flex', alignItems: 'center', gap: 10, height: 34, background: rowd.highlight ? 'var(--accent-row)' : undefined }}>
              <div style={{ width: 54, textAlign: 'right', fontSize: 11, color: C.dim }}>{rowd.label}</div>
              <div style={{ position: 'relative', flex: 1, height: 20 }}>
                <div style={{ position: 'absolute', left: '50%', top: -3, bottom: -3, width: 1, background: 'var(--green-line)', zIndex: 5 }} />
                {rowd.segsBid.map((s, i) => <div key={'b' + i} style={{ position: 'absolute', top: 2, height: 16, right: '50%', width: `${s.w.toFixed(2)}%`, background: hexA(s.color, s.full ? 0.9 : 0.32), borderRadius: '2px 0 0 2px' }} />)}
                {rowd.segsAsk.map((s, i) => <div key={'a' + i} style={{ position: 'absolute', top: 2, height: 16, left: '50%', width: `${s.w.toFixed(2)}%`, background: hexA(s.color, s.full ? 0.9 : 0.32), borderRadius: '0 2px 2px 0' }} />)}
              </div>
            </div>
          ))}
          <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
            <div style={{ width: 54 }} />
            <div style={{ position: 'relative', flex: 1, height: 16 }}>
              {[-20, -15, -10, -5, 0, 5, 10, 15, 20].map((t) => (
                <div key={t} style={{ position: 'absolute', top: 0, left: `${50 + t / AX * 50}%`, transform: 'translateX(-50%)', fontSize: 8.5, color: t === 0 ? C.green : C.faint2 }}>{(t > 0 ? '+' : '') + t}</div>
              ))}
            </div>
          </div>
        </div>
      </Panel>

      {/* ROLLING_STATS */}
      <Panel style={{ margin: '0 18px 14px' }}>
        <PanelHead icon="#" title="ROLLING_STATS" sub={`last 5m · spread distribution by venue · ${sizeLabel(size)} · ${pairsLabel}`} />
        <div style={{ padding: '6px 14px 12px', overflowX: 'auto' }}>
          <div style={{ minWidth: 620 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1.4fr repeat(7, 1fr) 0.8fr', gap: 6, padding: '9px 6px', fontSize: 9, color: C.faint2, letterSpacing: '.05em', borderBottom: `1px solid ${C.line}` }}>
            <div>VENUE</div><div style={{ textAlign: 'right' }}>P5</div><div style={{ textAlign: 'right' }}>P25</div><div style={{ textAlign: 'right' }}>P50</div><div style={{ textAlign: 'right' }}>P75</div><div style={{ textAlign: 'right' }}>P95</div><div style={{ textAlign: 'right' }}>AVG</div><div style={{ textAlign: 'right' }}>σ</div><div style={{ textAlign: 'right' }}>N</div>
          </div>
          {stats.rows.map((r) => (
            <div key={r.key} style={{ display: 'grid', gridTemplateColumns: '1.4fr repeat(7, 1fr) 0.8fr', gap: 6, padding: '8px 6px', fontSize: 11.5, borderBottom: `1px solid ${C.line3}`, alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <span style={{ width: 8, height: 8, borderRadius: 2, background: r.color, flex: 'none' }} />
                <span style={{ color: C.text2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{r.name}</span>
                {r.key === stats.tightest ? <span style={{ flex: 'none', fontSize: 9, color: C.green }}>★</span> : null}
              </div>
              <div style={{ textAlign: 'right', color: C.dim }}>{r.p5.toFixed(3)}</div>
              <div style={{ textAlign: 'right', color: C.dim }}>{r.p25.toFixed(3)}</div>
              <div style={{ textAlign: 'right', color: r.key === stats.tightest ? C.green : C.text, fontWeight: 600 }}>{r.p50.toFixed(3)}</div>
              <div style={{ textAlign: 'right', color: C.dim }}>{r.p75.toFixed(3)}</div>
              <div style={{ textAlign: 'right', color: C.dim }}>{r.p95.toFixed(3)}</div>
              <div style={{ textAlign: 'right', color: C.dim3 }}>{r.avg.toFixed(3)}</div>
              <div style={{ textAlign: 'right', color: C.dim3 }}>{r.sd.toFixed(4)}</div>
              <div style={{ textAlign: 'right', color: C.faint2 }}>{r.n}</div>
            </div>
          ))}
          <div style={{ fontSize: 9, color: C.faint3, marginTop: 9 }}>p50 = median round-trip spread (bps, bid/ask vs the {refName} mid) · σ = spread stdev · ★ = tightest p50 in window</div>
          </div>
        </div>
      </Panel>
    </div>
  );
}
