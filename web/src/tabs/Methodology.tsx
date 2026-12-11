import type { ReactNode } from 'react';
import { CEX_TAKER_FEE_BPS, REF_SOURCES, REF_SOURCE_NAME } from '@shared';
import { C } from '../theme';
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
/** a formula block: real monospace, with spacing kept so the terms line up. */
const MONO_STACK = "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
function Formula({ children }: { children: ReactNode }) {
  return <div style={{ padding: '10px 12px', border: `1px solid ${C.line2}`, borderRadius: 4, fontFamily: MONO_STACK, fontSize: 12.5, lineHeight: 1.7, color: C.textStrong, overflowX: 'auto', whiteSpace: 'pre' }}>{children}</div>;
}

export function MethodologyTab() {
  const d = useDashboard();
  const minutes = Math.round((d.meta?.tickIntervalMs ?? 15 * 60_000) / 60_000);
  const sizes = d.sizes.length ? d.sizes.map(sizeLabel).join(', ') : '$10 to $100k';
  const chains = d.chainIds.length ? d.chainIds.map((c) => d.chainName(c)).join(', ') : 'each chain';
  const sources = REF_SOURCES.map((k) => REF_SOURCE_NAME[k]).join(', ');

  return (
    <div style={{ padding: `14px ${PAGE_PAD}px 24px`, display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 960, margin: '0 auto', boxSizing: 'content-box' }}>
      <Section title="What Is Measured">
        <P>Every {minutes} minutes a <B>snapshot</B> is taken of {chains}. For every venue, pair and size, it records the price to <B>buy</B> the size and the price to <B>sell</B> it.</P>
        <List items={[
          <>Sizes: <B>{sizes}</B>, in US dollars.</>,
          <><B>Nothing is traded.</B> On the EVM chains every price is a <B>simulation</B>: the venue's own contract is run for that exact size at the snapshot's block, and the transaction a user would send to the venue's router is then executed in a simulation at the same block to measure its gas. If the two disagree by more than 0.5 bps, it is flagged.</>,
          <>Aggregator prices are <B>quotes</B> from the aggregator's API. Each quote is then checked: the transaction the aggregator built for it is executed in a simulation, and the gap is shown under Router Quotes Against Simulation. DFlow is the exception and is not simulated.</>,
          <>All of a chain's venues are read at <B>one block</B>, so they are comparable with each other.</>,
        ]} />
      </Section>

      <Section title="The Reference Price">
        <P>Each price is compared with a <B>reference</B>: the mid price (halfway between the best bid and best ask) on centralised exchanges, read at the timestamp of the chain's block.</P>
        <List items={[
          <>Sources: <B>{sources}</B>. The reference is their <B>median</B>.</>,
          <>By default the dashboard then adds the <B>spread from the order book</B> at the trade size, so the comparison is with a price you could actually trade at before fees. See Reference Choices below.</>,
          <>A source that sits far from the others is left out. If only one source is available it is used alone, and the snapshot records that.</>,
          <>The reference is expressed in the pair's own terms. A USDC pair is compared with a USDC price, not a USDT one; the difference between stablecoins is real and is taken from live markets.</>,
          <><B>WBTC</B> is adjusted by its market price against BTC.</>,
          <><B>cbBTC and BTCB</B> have no market against BTC on any of the four exchanges, so they are assumed to be worth exactly one BTC.</>,
          <><B>USDG</B> trades on OKX and Kraken, and their part of the reference uses that price. Binance and Coinbase do not list it; their part assumes USDG is worth the same as USDC or one dollar.</>,
        ]} />
      </Section>

      <Section title="Calculating Cost">
        <P>Cost is the distance between the price you get and the reference, in <B>basis points</B> (bps; 1 bps = 0.01%). Lower is better.</P>
        <Formula>
          <div>Buy Cost  = Buy Price ÷ Reference − 1</div>
          <div>Sell Cost = 1 − Sell Price ÷ Reference</div>
        </Formula>
        <List items={[
          <><B>Per trade</B> (the default): the average of the buy cost and the sell cost, i.e. what one swap of that size costs.</>,
          <><B>Round trip</B>: their sum, i.e. what buying and then selling back costs. It is exactly twice the per-trade figure.</>,
          <>The two-sided cost barely depends on the reference: an error in it makes the buy look worse and the sell look better by the same amount.</>,
          <>A cost can be slightly <B>negative</B>, when a venue's price is on the favourable side of the reference at that block.</>,
          <>A size counts only when the venue can fill <B>all</B> of it. A partial fill leaves the cell empty, with the reason on hover.</>,
        ]} />
      </Section>

      <Section title="Gas">
        <P>The cost of sending the transaction is <B>always included</B>, converted to bps of the trade size. It dominates small trades and is negligible for large ones. This section covers the EVM chains; Solana has its own section below.</P>
        <List items={[
          <><B>How much gas.</B> Each swap is executed in a simulation at the snapshot's block as the transaction a user would send to the venue's own router (Uniswap's SwapRouter and Universal Router, PancakeSwap's, Aerodrome's, WOOFi's, Metric's), with a 0.5% slippage limit. The gas it used is measured, so the router's share is included. The fixed cost of any transaction and of that transaction's data is added.</>,
          <><B>At what price.</B> The median price per unit of gas that the block's transactions really paid, as recorded in their receipts, i.e. the base fee plus any priority fee the chain collected. It is read the same way on every chain.</>,
          <><B>Data posted to Ethereum.</B> Arbitrum One, Robinhood Chain and Base also charge for publishing the transaction to Ethereum. That is read from each chain for the swap's own transaction and added, so a venue whose transactions are larger pays more.</>,
          <><B>Approvals are not counted.</B> The wallet is assumed to have already approved the router, as it would after its first trade.</>,
        ]} />
      </Section>

      <Section title="Venues">
        <List items={[
          <><B>AMMs</B> (Uniswap, PancakeSwap, Aerodrome and others): priced by the pool's own on-chain quoter at the block.</>,
          <><B>PropAMMs</B>: pools priced by a market maker. Only those whose real swap can be simulated are included.</>,
          <><B>Aggregators</B> (KyberSwap, 0x, Jupiter, DFlow): the price a trader gets by sending the whole size to the router, which may split it across pools. These come from the aggregator's API, so they are tied to a moment rather than a block.</>,
          <><B>LunarBase is excluded</B> from every KyberSwap and 0x quote. Routes through it gave very different prices depending on the router (0x's were 20 to 240 bps worse than its own alternative), so it is left out until that is understood.</>,
        ]} />
      </Section>

      <Section title="Solana">
        <P>Solana is measured differently from the EVM chains, so its figures are less exact.</P>
        <List items={[
          <><B>Aggregators only.</B> Prices are Jupiter's and DFlow's quotes for the whole size. Individual Solana pools are not measured.</>,
          <><B>Quotes, checked by simulation where possible.</B> The stored price is the quote. Jupiter's transaction for it is then simulated using a real funded wallet, for trades that spend USDC or SOL; other trades, and all of DFlow's, are not simulated. Without a Jupiter API key only three sizes are simulated, to stay inside its rate limit.</>,
          <><B>A moment, not a block.</B> Each quote is compared with the reference at the time the quote was made.</>,
          <><B>Sending cost.</B> It is what recent Jupiter swaps actually paid: the signature fee, the priority fee and any Jito tip, taken as the median over the latest blocks. The same figure is applied to every Solana quote, whatever its route.</>,
        ]} />
      </Section>

      <Section title="Router Quotes Against Simulation">
        <P>A router's price is a promise from its API. To see whether the promise holds, its own transaction is executed in a simulation right after each quote.</P>
        <List items={[
          <><B>EVM chains.</B> The transaction KyberSwap or 0x returns is sent in a simulation at the chain's latest state, from a wallet given the tokens for the purpose. What arrives is compared with what was quoted. 0x is simulated at every size; KyberSwap at three (the smallest, a middle one and the largest), because each of its simulations costs an extra API call.</>,
          <><B>The figure</B> is how much less arrived than was quoted, in bps. Negative means more arrived. A transaction that fails is counted separately.</>,
          <><B>Timing.</B> The simulation runs as soon as the router's transaction is in hand: with the quote for 0x, and after one more API call for KyberSwap and Jupiter. The delay is measured for every trade and shown per router.</>,
          <><B>Net of price movement.</B> The price can move during that delay. A second figure takes out how far the reference price moved between the quote and the simulation (a rising price hurts a buy and helps a sell). The reference is recorded once a second, so this changes little when the delay is under a second.</>,
          <><B>Too late to count.</B> A simulation that ran more than 5 seconds after its quote is discarded, and so is one the chain's node refused to run. Those trades are shown as not simulated, never as failed.</>,
          <><B>Direction.</B> The count of trades that came back short is shown too. Price movement goes both ways; a router that overstates its quotes comes back short nearly every time.</>,
          <><B>What it cannot show.</B> It says the quote was executable when it was made. It does not say what a real transaction would get after waiting to be included.</>,
        ]} />
      </Section>

      <Section title="Value of PropAMMs">
        <P>To measure what propAMMs add, each router is asked for the same trade twice, back to back: once normally, and once with its propAMM sources excluded.</P>
        <List items={[
          <><B>The figure</B> is the cost with propAMMs minus the cost without them. Minus means propAMMs made that router's quote cheaper; plus means they made it more expensive. Both costs are shown under it.</>,
          <><B>Same router, same moment, same size.</B> Only the set of allowed sources changes, so the difference is the propAMMs' contribution to that router.</>,
          <>A trade whose route sent less than 1% through propAMMs is not asked twice; its difference is zero.</>,
          <><B>What counts as a propAMM.</B> A pool whose price is set by a market maker's own model. Signed-quote systems (RFQ) and on-chain order books are not counted. A new propAMM that is not on the list yet is treated as an ordinary pool, which understates propAMMs.</>,
          ...Object.entries(d.meta?.propAmmLists ?? {}).map(([id, list]) => <><B>{({ kyberswap: 'KyberSwap', zeroex: '0x', jupiter: 'Jupiter' } as Record<string, string>)[id] ?? id}</B> sources excluded: <span style={{ color: C.text3 }}>{list.join(', ')}</span>.</>),
          <><B>Limits.</B> Two calls to a router a moment apart can differ on their own, so single snapshots are noisy; read the median over a day or more. It does not show whether a propAMM's price would still be there when a real transaction lands.</>,
        ]} />
      </Section>

      <Section title="Centralised Exchanges">
        <P>The reference price has no size and no fee. To compare with an actual trade on a centralised exchange, each exchange's order book is read at every snapshot.</P>
        <List items={[
          <><B>The book is walked</B> at each size: the average price to buy the size and to sell it, against that book's own mid price. That is the spread plus the depth the trade uses up.</>,
          <><B>Books used.</B> The deepest dollar book per asset: USDT on Binance and OKX, USD on Coinbase and Kraken.</>,
          <><B>The taker fee</B> is added on top and depends on the account, so it is a choice on the dashboard: none, or one of three tiers. <B>Retail</B> is a new account, <B>mid-tier</B> trades about $1M a month, <B>best trader</B> is the top published tier. Retail / mid-tier / best, in bps: {Object.entries(CEX_TAKER_FEE_BPS).map(([ex, f]) => `${REF_SOURCE_NAME[ex as keyof typeof REF_SOURCE_NAME]} ${f.entry} / ${f.mid} / ${f.top}`).join(', ')}. Coinbase's figures are from third-party trackers and are unconfirmed.</>,
          <><B>Not included:</B> deposit and withdrawal costs, and the time they take.</>,
        ]} />
      </Section>

      <Section title="Reference Choices">
        <P>The <B>Reference</B> control sets what every on-chain cost is measured against. Each choice subtracts what the same trade would cost on a centralised exchange, so a negative number means the on-chain trade was cheaper.</P>
        <List items={[
          <><B>Default.</B> The mid price plus the spread from the exchange's order book: the book is walked at the trade size, so a buy is compared with the asks and a sell with the bids. No fee is assumed.</>,
          <><B>Retail, mid-tier and best trader fees.</B> The same, plus that kind of trader's taker fee (see Centralised Exchanges above).</>,
          <><B>Pure mid.</B> The mid price alone, with no size, no spread and no fee.</>,
          <><B>How it is combined.</B> For each snapshot, asset, size and side, each exchange's book cost and fee are added, and the median of the four exchanges is taken, since a trader is on one exchange and pays both parts there.</>,
          <><B>Gas stays in.</B> The on-chain side still includes its gas.</>,
          <><B>Rankings barely change.</B> Every chain trading the same asset gets the same amount subtracted at a given size. Only comparisons across different assets (the gas-token view) can change order.</>,
          <><B>Older snapshots.</B> Order books have been stored since 10 December 2026. Snapshots before that have a value only under Pure mid.</>,
          <><B>Front-end fees are not included.</B> A wallet or app may add its own fee to an on-chain swap; the on-chain figures here are for trading with the venue or router directly.</>,
          <><B>Raw data.</B> The book walks are stored per snapshot and exchange, and the fee schedules are in a table of their own, so anyone can redo the calculation with different assumptions.</>,
        ]} />
      </Section>

      <Section title="From Venues to a Chain">
        <P>The Chain Overview shows one figure per chain and size.</P>
        <List items={[
          <><B>Best venue</B> (the default): the cheapest venue to buy on and the cheapest venue to sell on, each ranked with its gas, then averaged. The two can be different venues, because a trader buying does not care where selling is cheapest. Hovering a cell names both venues and shows each one's cost.</>,
          <><B>Same venue</B>: the one venue with the lowest cost when it fills both sides. The chain's figure then equals the cheapest row in the Venue Overview.</>,
          <><B>Pairs.</B> Chains are compared per asset, because the exact pair differs between chains (ETH/USDC on one, ETH/USDT on another). Each venue is still measured against the reference for its own pair.</>,
          <><B>Over a date range</B> the figure is the <B>median</B> of each snapshot's chain cost, so one lucky moment cannot flatter a chain. A chain that filled the size in fewer than half the snapshots shows no value.</>,
        ]} />
      </Section>

      <Section title="What This Does Not Measure">
        <List items={[
          <><B>Whether a trade would land.</B> Prices can move between a quote and a real transaction; that slippage is not seen.</>,
          <><B>Other routers.</B> Gas is measured through each venue's own router. A wallet or aggregator that sends the trade through a different router pays a different amount.</>,
          <><B>Off-chain tips</B> on Solana, and a per-route Solana cost.</>,
          <><B>Protection from front-running</B>, failed transactions, and the time a trade takes.</>,
          <><B>Real fills.</B> Nothing here measures trades that actually happened: their prices, their failures, or what was lost to other traders.</>,
        ]} />
        <NextUpdate />
      </Section>
    </div>
  );
}
