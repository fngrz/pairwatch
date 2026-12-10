import { useEffect, useRef, useState } from 'react';
import { TOKENS, pairOf, wrapBasisFor } from '@shared';
import { C } from '../theme';

/** ⚠ unit-conversion notes for a set of pairs — each venue's cost is measured
 *  against its OWN pair's reference, built from the @shared registries. */
export function basisNotesFor(markets: string[], refName = 'Binance'): string[] {
  const notes: string[] = [];
  if (markets.length > 1) notes.push(`This view compares ${markets.join(', ')} across chains. Each venue's cost is measured against the reference of the pair it actually trades, so the costs are like-for-like — but they are different tokens.`);
  for (const m of markets) {
    const p = pairOf(m);
    if (!p) continue;
    const wrapSym = wrapBasisFor(p);
    const [baseSym, quoteSym] = p.symbol.split('/');
    if (wrapSym) notes.push(`${m} trades a wrapped asset — the ${refName} reference is adjusted by the ${wrapSym} mid (wrapped/native basis).`);
    else if (p.wrapBasisOverride === '') notes.push(`${m} trades ${baseSym}, a wrapped asset with NO CEX basis market — the reference assumes parity with native ${p.base} (1:1 mint/redeemable, typically sub-bp).`);
    if (quoteSym === 'USDG') notes.push(`${m} is quoted in USDG. OKX and Kraken list USDG, so their part of the reference uses the real USDG price; Binance and Coinbase list none, and theirs assumes USDG ≈ USDC or USD (1:1-redeemable USD stables).`);
  }
  const crossSym = markets.map((m) => TOKENS[pairOf(m)?.quote ?? '']?.usdtCross).find(Boolean);
  if (crossSym) notes.push(`Pairs are quoted in a USD stable but the ${refName} book is USDT — the reference is converted by the live ${crossSym} mid (the basis is real, ~±10bps), not a $1 peg.`);
  notes.push('Gas is always included. On EVM chains the swap behind each quote is executed in a simulation at the tick block as the transaction a user would send to the venue\'s own router; its gas, plus the 21,000 transaction base and that transaction\'s calldata and L1 data fee, is priced at what that block\'s users actually paid per gas (the median effective gas price in its receipts — base fee plus any priority fee the chain collected, read the same way on every chain) and shown as bps of the size. The wallet is assumed to have approved the router already; a different router would cost a different amount.');
  notes.push('Solana is not simulated. Its sending cost is what recent Jupiter swaps actually paid — signature fee, priority fee and Jito tip, the median over the latest blocks — applied as one figure to every Solana row. A tip paid off-chain is not seen, and the quotes are quotes: whether a swap would land at that price is not measured.');
  notes.push('Cost = distance of the executable price from the reference mid, in bps; lower is better. Per trade it is (buy cost + sell cost) / 2; per round trip it is their sum. The reference is the median of the Binance, Coinbase, OKX and Kraken mids at each chain\'s block timestamp (a source far from the others is left out), so one side can be off by a second of market movement — the two-sided cost barely depends on it.');
  return notes;
}

/** The notes, tucked behind a "⚠ NOTES" button + popover. */
export function BasisNotes({ notes }: { notes: string[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  // right-anchored to the button, shifted back into view near the left edge.
  const [shift, setShift] = useState(0);
  useEffect(() => {
    if (!open) { setShift(0); return; }
    const r = popRef.current?.getBoundingClientRect();
    if (r && r.left < 8) setShift(r.left - 8);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);
  if (!notes.length) return null;
  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)} style={{
        display: 'flex', alignItems: 'center', gap: 5, padding: '4px 8px', borderRadius: 4, cursor: 'pointer',
        fontSize: 9, letterSpacing: '.05em', whiteSpace: 'nowrap',
        border: '1px solid color-mix(in srgb, var(--amber) 45%, transparent)', color: C.amber, background: 'transparent',
      }}>
        ⚠ NOTES ({notes.length})
      </button>
      {open && (
        <div ref={popRef} role="dialog" aria-label="basis notes" style={{
          position: 'absolute', top: 'calc(100% + 4px)', right: shift, zIndex: 80,
          width: 'min(460px, 86vw)', background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4,
          padding: '10px 12px', boxShadow: '0 6px 24px rgba(0,0,0,0.18)',
        }}>
          {notes.map((n, i) => (
            <div key={i} style={{ fontSize: 9.5, color: C.amber, lineHeight: 1.5, padding: i ? '8px 0 0' : 0 }}>⚠ {n}</div>
          ))}
        </div>
      )}
    </div>
  );
}
