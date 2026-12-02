import type { ReactNode } from 'react';
import { REF_SOURCES, REF_SOURCE_NAME } from '@shared';
import { C, SANS } from '../theme';
import { useDashboard } from '../store';
import { Panel, SectionHead, NextUpdate, PAGE_PAD } from '../components/ui';
import { sizeLabel } from '../lib/format';

/**
 * How the numbers on the dashboard are made, in the order a reader meets
 * them: what is measured, against what, what is added, how venues become a
 * chain figure, and what the method does not see. Facts that the API knows
 * (sizes, chains, cadence) are read from it so this page cannot drift from
 * what is collected; the rest restates server/src and shared/src — change
 * those and this together.
 */

const MAX = 760;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Panel>
      <SectionHead title={title} />
      <div style={{ padding: '12px 14px 14px', display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13, lineHeight: 1.55, color: C.text, maxWidth: MAX }}>{children}</div>
    </Panel>
  );
}
const P = ({ children }: { children: ReactNode }) => <p style={{ margin: 0 }}>{children}</p>;
const B = ({ children }: { children: ReactNode }) => <b style={{ color: C.textStrong, fontWeight: 600 }}>{children}</b>;
function List({ items }: { items: ReactNode[] }) {
  return <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 6 }}>{items.map((it, i) => <li key={i}>{it}</li>)}</ul>;
}
function Formula({ children }: { children: ReactNode }) {
  return <div style={{ padding: '8px 12px', border: `1px solid ${C.line2}`, borderRadius: 4, fontSize: 12.5, color: C.textStrong, overflowX: 'auto', whiteSpace: 'nowrap' }}>{children}</div>;
}

export function MethodologyTab() {
  const d = useDashboard();
  const minutes = Math.round((d.meta?.tickIntervalMs ?? 15 * 60_000) / 60_000);
  const sizes = d.sizes.length ? d.sizes.map(sizeLabel).join(', ') : '$10 to $100k';
  const chains = d.chainIds.length ? d.chainIds.map((c) => d.chainName(c)).join(', ') : 'each chain';
  const sources = REF_SOURCES.map((k) => REF_SOURCE_NAME[k]).join(', ');

  return (
    <div style={{ padding: `14px ${PAGE_PAD}px 24px`, display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 960, margin: '0 auto', boxSizing: 'content-box' }}>
      <div style={{ fontFamily: SANS, fontSize: 13, lineHeight: 1.55, color: C.text3, maxWidth: MAX, padding: '2px 2px 0' }}>
        The dashboard answers one question: what does it cost to trade a given size on each chain, compared with a fair market price at the same moment? This page describes how each number is made and what it leaves out.
      </div>

      <Section title="What is measured">
        <P>Every {minutes} minutes a <B>snapshot</B> is taken of {chains}. For every venue, pair and size, it records the price to <B>buy</B> the size and the price to <B>sell</B> it.</P>
        <List items={[
          <>Sizes: <B>{sizes}</B>, in US dollars.</>,
          <>A buy spends that many dollars of the stablecoin; a sell sells that many dollars' worth of the asset, sized at the reference price.</>,
          <>Prices are <B>quotes, not fills</B>: nothing is traded. They are what the venue would give at that moment.</>,
          <>All of a chain's venues are read at <B>one block</B>, so they are comparable with each other.</>,
        ]} />
      </Section>

      <Section title="The reference price">
        <P>Each price is compared with a <B>reference</B>: the mid price (halfway between the best bid and best ask) on centralised exchanges, read at the timestamp of the chain's block.</P>
        <List items={[
          <>Sources: <B>{sources}</B>. The reference is their <B>median</B>.</>,
          <>A source that sits far from the others is left out. If only one source is available it is used alone, and the snapshot records that.</>,
          <>The reference is expressed in the pair's own terms. A USDC pair is compared with a USDC price, not a USDT one; the difference between stablecoins is real and is taken from live markets.</>,
          <>WBTC is adjusted by its market price against BTC. cbBTC, BTCB and USDG have no such market and are assumed to be worth exactly their underlying.</>,
          <>The reference is never traded. It is a yardstick, not the cost of doing the same trade on an exchange.</>,
        ]} />
      </Section>

      <Section title="Cost">
        <P>Cost is the distance between the price you get and the reference, in <B>basis points</B> (bps; 1 bps = 0.01%). Lower is better.</P>
        <Formula>buy cost = buy price ÷ reference − 1 &nbsp;&nbsp;·&nbsp;&nbsp; sell cost = 1 − sell price ÷ reference</Formula>
        <List items={[
          <><B>Per trade</B> (the default): the average of the buy cost and the sell cost — what one swap of that size costs.</>,
          <><B>Round trip</B>: their sum — what buying and then selling back costs. It is exactly twice the per-trade figure.</>,
          <>The two-sided cost barely depends on the reference: an error in it makes the buy look worse and the sell look better by the same amount.</>,
          <>A cost can be slightly <B>negative</B>, when a venue's price is on the favourable side of the reference at that block.</>,
          <>A size counts only when the venue can fill <B>all</B> of it. A partial fill leaves the cell empty, with the reason on hover.</>,
        ]} />
      </Section>

      <Section title="Gas">
        <P>The cost of sending the transaction is <B>always included</B>, converted to bps of the trade size. It dominates small trades and is negligible for large ones.</P>
        <List items={[
          <><B>How much gas.</B> On the EVM chains each quoted swap is actually executed in a simulation at the snapshot's block, and the gas it used is measured. The fixed cost of any transaction and of its data is added.</>,
          <><B>At what price.</B> The median price per unit of gas that the block's transactions really paid, as recorded in their receipts — base fee plus any priority fee the chain collected. It is read the same way on every chain.</>,
          <><B>Data posted to Ethereum.</B> Arbitrum One, Robinhood Chain and Base also charge for publishing the transaction to Ethereum; that is read from each chain and added.</>,
          <><B>Solana.</B> Swaps are not simulated. The cost used is what recent Jupiter swaps actually paid — the signature fee, the priority fee and any Jito tip — taken as the median over the latest blocks and applied to every Solana quote.</>,
        ]} />
      </Section>

      <Section title="Venues">
        <List items={[
          <><B>AMMs</B> (Uniswap, PancakeSwap, Aerodrome and others): priced by the pool's own on-chain quoter at the block.</>,
          <><B>PropAMMs</B>: pools priced by a market maker. Only those whose real swap can be simulated are included.</>,
          <><B>Aggregators</B> (KyberSwap, 0x, Jupiter, DFlow): the price a trader gets by sending the whole size to the router, which may split it across pools. These come from the aggregator's API, so they are tied to a moment rather than a block.</>,
          <>Solana is measured only through aggregators.</>,
        ]} />
      </Section>

      <Section title="From venues to a chain">
        <P>The Chain Overview shows one figure per chain and size.</P>
        <List items={[
          <><B>Best per side</B> (the default): the cheapest venue to buy on and the cheapest venue to sell on, each ranked with its gas, then averaged. The two can be different venues — a trader buying does not care where selling is cheapest.</>,
          <><B>Single venue</B>: the one venue with the lowest cost when it fills both sides.</>,
          <><B>Pairs.</B> Chains are compared per asset, because the exact pair differs between chains (ETH/USDC on one, ETH/USDT on another). Each venue is still measured against the reference for its own pair.</>,
          <><B>Over a date range</B> the figure is the <B>median</B> of each snapshot's chain cost, so one lucky moment cannot flatter a chain. A chain that filled the size in fewer than half the snapshots shows no value.</>,
        ]} />
      </Section>

      <Section title="What this does not measure">
        <List items={[
          <><B>Whether a trade would land.</B> Prices can move between a quote and a real transaction; that slippage is not seen.</>,
          <><B>Router overhead.</B> On EVM chains the swap is simulated directly against the pool, so the few thousand gas a router adds is left out.</>,
          <><B>Off-chain tips</B> on Solana, and a per-route Solana cost: every Solana quote carries the same sending cost.</>,
          <><B>Protection from front-running</B>, failed transactions, and the time a trade takes.</>,
          <><B>The cost of the same trade on a centralised exchange.</B> The reference is a mid price with no size and no fees.</>,
        ]} />
        <NextUpdate />
      </Section>
    </div>
  );
}
