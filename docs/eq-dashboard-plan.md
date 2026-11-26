# Plan: execution quality dashboard on RPC simulation

Date: 2026-11-25. Owner: Seyi. Repository: `apps` (pairwatch). Audience: the agent that built pairwatch.

Read `AGENTS.md` first. All its rules stay in force unless this plan says differently.

## 1. Goal

Change pairwatch from a real-time quote monitor into an execution quality dashboard with history.

The dashboard answers one question: **at the last snapshot, where is each Arbitrum chain in relation to the other chains, for each pair and trade size?**

Dune is not used. All data comes from our RPC calls and the CEX reference feed.

## 2. Decisions

| Topic | Decision |
| --- | --- |
| Data source | RPC simulation from this repository. No Dune. |
| Tick interval | 15 minutes, at :00, :15, :30 and :45 UTC. |
| Storage | PostgreSQL. A local instance on the Mac for now. |
| Repository | This repository. No new repository. |
| Comparison time | The last complete snapshot only. Not a window. |
| Colour | Relative. In each size column, the best is green and the worst is red. |
| KR | A percentile rank against the competition. The target is the 95th percentile. |
| Empty cells | The cell stays empty. An overlay gives the reason. |
| Explore | View by venue and by venue class. |
| Gas | Gas is part of the cost in version 1. The dashboard does not ship without it. |

## 3. Not in scope

- Observed fills, canary trades, MEV and delay.
- RFQ and intent venues.
- A real-time chart. The 5-second stream is not necessary for the dashboard.
- A hosted deployment. The Mac is sufficient today. Keep the Docker path in a working condition.

## 4. Terms

- **Tick:** one snapshot of all chains at one clock time.
- **Row:** one tick, chain, venue, pair, size and side.
- **Cost:** the distance of the executable price from the CEX reference mid, in basis points. Lower is better. Buy cost = `askBps`. Sell cost = `-bidBps`.
- **Liquidity cost:** (buy cost + sell cost) / 2 for one venue, pair and size at one tick. See section 4a.
- **Gas cost:** the gas for one swap in USD, divided by the size, in basis points.
- **Cell cost:** liquidity cost + gas cost.
- **Chain cost:** the lowest cell cost of all venues on the chain that fill the full size.

## 4a. Why the liquidity cost is the mean of the two sides

The CEX mid and the chain state are not at exactly the same moment, also after the alignment in WP2, and a pool can lag the CEX price. Both effects move the buy cost and the sell cost by the same amount in opposite directions. Example: the true cost is 5 bps for each side and the offset is 3 bps. The buy cost shows 8 bps and the sell cost shows 2 bps. The mean is 5 bps.

The offset is different for each chain, because block times are different. A ranking on one side can thus put the chains in a false order. The mean removes the offset.

The offset is also a real signal (price alignment). Do not discard it:

- Store the buy row and the sell row. Never store only the mean.
- The matrix has a Side switch: Mean (default), Buy, Sell.
- The cell view shows the offset, (buy cost - sell cost) / 2, for each venue.

## 5. Work packages

Do them in this order: WP1, WP2, WP3, WP4, WP5, WP6. Gas (WP4) is necessary before the dashboard (WP6) is shown to users. Each package must pass `npm run typecheck` and `npm -w server run test`.

### WP1. Storage

1. Add PostgreSQL through the `pg` package. Read the connection from `DATABASE_URL` in `.env`. Add it to `.env.example`.
2. Add SQL migration files in `server/migrations/` and a script `npm -w server run migrate`.
3. Create these tables:

```sql
create table ticks (
  tick_ts      timestamptz primary key,   -- the clock time of the tick
  started_at   timestamptz not null,
  finished_at  timestamptz,
  complete     boolean not null default false
);

create table tick_chains (
  tick_ts      timestamptz references ticks,
  chain        text not null,
  block_number bigint,                    -- null for Solana (use slot)
  block_ts     timestamptz,
  status       text not null,             -- ok | rpc_down | partial
  primary key (tick_ts, chain)
);

create table quotes (
  tick_ts      timestamptz not null,
  chain        text not null,
  venue_id     text not null,
  venue_kind   text not null,             -- amm | propamm | clob | vault
  market       text not null,             -- 'ETH/USDC'
  size_usd     numeric not null,
  side         text not null,             -- buy | sell
  px           numeric,                   -- quote per base
  ref_mid      numeric,                   -- CEX pair mid at the block timestamp of the chain
  ref_ts       timestamptz,               -- receive time of that mid
  cost_bps     numeric,                   -- signed so that lower is better
  filled_full  boolean,
  fee_bps      numeric,
  gas_used     bigint,                    -- WP4
  gas_usd      numeric,                   -- WP4
  gas_bps      numeric,                   -- WP4
  method       text not null,             -- quoter | swap_sim | api_quote
  status       text not null,             -- ok | no_quote | reverted | partial | no_reference | out_of_band
  reason       text,                      -- short text for the overlay
  primary key (tick_ts, venue_id, market, size_usd, side)
);
create index on quotes (market, size_usd, tick_ts);
```

4. Write a row also when a quote fails. Set `status` and `reason`. The dashboard needs the reason for empty cells.

### WP2. Snapshot collector

1. Add a scheduler that starts a tick at each quarter hour UTC.
2. For each EVM chain, read the latest block number one time at the start of the tick. Pass that `blockNumber` to every multicall and `eth_call` of the tick. Today the adapters call the latest block, so venues in one tick can see different states.
3. For Solana, record the slot. Block pinning does not apply to the Jupiter path.
4. Align the reference price with the pinned block of each chain:
   1. Keep the last 60 seconds of reference mids (`pairMid`) in memory for each pair, each with its receive time. The Binance stream already supplies them.
   2. For each chain, read the timestamp of the pinned block.
   3. Use the reference mid at that block timestamp for all venues on that chain. Do not use one mid for all chains: the latest block has a different age on each chain.
   4. Store the mid in `ref_mid` and its time in `ref_ts`. If the buffer has no value within 2 seconds of the block timestamp, write the rows with `status = no_reference`.
   5. For Solana, use the block time of the recorded slot.
5. Call `quote()` of each adapter one time for each tick. Write buy and sell as two rows.
6. Set `ticks.complete = true` when all chains are finished or have a recorded failure. A tick has a time limit of 5 minutes.
7. Keep `discover()` on its 10-minute cycle.
8. Do not start the 5-second poller by default. Put it behind an environment flag, `LIVE_STREAM=1`.

Adapter interface change: `quote(ctx, sizesUsd)` gets the pinned block through `ctx`. Do this in one place. Do not write the block logic in each adapter more than is necessary.

### WP3. Sizes and coverage

1. Change `SIZES_USD` to `10, 100, 1000, 5000, 10000, 25000, 50000, 100000`.
2. Make the BSC adapters active again. `AGENTS.md` says that they are registered but commented out.
3. Chains for version 1: Arbitrum One, Robinhood Chain, Base, BSC, Solana.
4. Keep the sanity band (±2000 bps). Write a rejected quote with `status = out_of_band`.

### WP4. Gas (necessary for version 1)

1. Make the swap simulator in `verify-evm.ts` general. It must execute the real swap of each EVM venue through `eth_call` with state overrides at the pinned block.
2. Record `gas_used`. Calculate `gas_usd` from the gas price of the block and the native token price. On an L2, add the L1 data fee.
3. Set `method = swap_sim` on these rows.
4. If the simulated output and the quoter output differ by more than 0.5 bps, raise a note. Do not hide the difference.
5. For Solana, use the simulation path in `verify-solana.ts`. Include the priority fee.
6. If the gas of a venue cannot be simulated, write the row with `gas_bps` null and a `reason`. The cell then shows the liquidity cost with a "no gas" mark. It does not get a rank.

### WP5. API

Replace the stream endpoints for the dashboard with REST endpoints that read PostgreSQL:

| Endpoint | Returns |
| --- | --- |
| `GET /api/snapshot/latest?market=` | The last complete tick: all rows for the market, the tick time, the status of each chain. |
| `GET /api/history?market=&size=&from=&to=` | The chain cost and the venue cell cost for each tick. |
| `GET /api/meta` | Chains, venues, markets, sizes. |
| `GET /api/health` | No change. Add the time of the last complete tick. |

### WP6. Dashboard

The frontend reads only the API. Replace `Execution.tsx` with three views.

**Overview**

- Four tiles:
  1. KR status: the percentile of the best Arbitrum One venue, and of the best Robinhood Chain venue. See section 6.
  2. Rank of each Arbitrum chain among the chains, for the selected pair.
  3. Change against the tick 7 days before.
  4. Data age: the time of the last complete tick. Show a warning when the age is more than 30 minutes.
- Filters: Pair, and Type (Best, AMM, PropAMM). Show only the classes that are in the data.
- Matrix: one row for each chain, one column for each size. Arbitrum One and Robinhood Chain are the first rows.
- Cell text: the chain cost in bps (liquidity cost + gas cost), the distance from the best in the column, and the rank number.
- Cell colour: relative in the column. Best = green, worst = red, the others in proportion. Do not use colour as the only signal: the rank number is always shown.
- Empty cell: no value and no colour. An overlay on hover shows `reason` (for example "no venue fills 100k", "RPC down at this tick").
- A Side switch: Mean (default), Buy, Sell.
- A Cost switch: Total (default), Liquidity only, Gas only.

**Cell view** (click a cell: one pair, one size)

- Cost through time, one line for each chain. Each point is one tick. Do not calculate an average across ticks.
- Venue table at the last tick: venue, chain, class, buy cost, sell cost, liquidity cost, offset, gas cost, cell cost, rank, status.

**Explore**

- A selector: by chain, by venue class, or by venue.
- Cost against size curves at the last tick, one line for each selected item, log scale on the size axis.
- The same view for a tick in the past (a tick selector).

Remove the SPREAD chart, the BID_ASK_DEPTH panel and the ROLLING_STATS panel. Keep the basis notes.

## 6. KR percentile

Definition for version 1 (an assumption, Seyi to confirm):

- Population: all venues on all chains that fill the full size, for one pair and one size, at the last complete tick.
- Percentile of a venue = the share of the population that has a higher (worse) cell cost.
- The tile shows the percentile of the best venue on each Arbitrum chain, and the number of cells where it is at or above 95.

Put the calculation in one shared function with tests.

## 7. Acceptance

1. The collector runs for 24 hours on the Mac and writes 96 complete ticks.
2. For one tick, all rows of one EVM chain have the same block number, and `ref_ts` is within 2 seconds of the block timestamp.
3. One quote for each EVM venue is verified by hand against the chain, as `AGENTS.md` requires. The gas of one simulated swap for each chain is compared with a real swap on a block explorer.
4. The matrix shows the last complete tick, and its time is on the page.
5. A venue that fails gives an empty cell with a reason, not a zero and not a missing row.
6. With `DATA_SOURCE=sim`, the dashboard operates without a network and without PostgreSQL data from live chains.

## 8. Risks

- **Reference timing.** WP2 aligns the CEX mid with the block timestamp. EVM block timestamps are in whole seconds, so the Buy and Sell views keep a noise of approximately 1 bps (an estimate from typical ETH volatility). Report the measured gap between `ref_ts` and `block_ts`. The Mean view is not affected.
- **RPC load.** Eight sizes and two sides make each tick larger than today. Measure the calls for each tick and report them.
- **History starts at zero.** There is no history from before the first tick.
- **Licence.** The repository is AGPL-3.0.

## 9. Questions to Seyi

1. Is the population in section 6 correct?
2. Which pairs are in version 1? The registry has ETH/USDC, ETH/USDG, WBTC/USDC, cbBTC/USDC, BTCB/USDC, BNB/USDC, SOL/USDC.
