-- Execution quality snapshots: one tick every quarter hour UTC.
-- Beyond docs/eq-dashboard-plan.md's schema: ticks.ref_read_at (reference
-- timing risk), tick_chains.reason/rpc_calls, quotes.block_number (so "every
-- row of an EVM chain shares one block" is checkable per row; null for
-- API-quoted venues, which cannot be pinned).

create table ticks (
  tick_ts      timestamptz primary key,   -- the clock time of the tick
  started_at   timestamptz not null,
  finished_at  timestamptz,
  ref_read_at  timestamptz,               -- when the CEX mids were frozen
  complete     boolean not null default false
);

create table tick_chains (
  tick_ts      timestamptz not null references ticks on delete cascade,
  chain        text not null,
  block_number bigint,                    -- Solana: the slot
  block_ts     timestamptz,
  status       text not null,             -- ok | rpc_down | partial
  reason       text,
  rpc_calls    integer,
  primary key (tick_ts, chain)
);

create table quotes (
  tick_ts      timestamptz not null references ticks on delete cascade,
  chain        text not null,
  venue_id     text not null,
  venue_kind   text not null,             -- amm | propamm | clob | vault
  market       text not null,             -- 'ETH/USDC'
  size_usd     numeric not null,
  side         text not null,             -- buy | sell
  px           numeric,                   -- quote per base
  ref_mid      numeric,                   -- CEX pair mid at the tick
  cost_bps     numeric,                   -- signed so that lower is better
  filled_full  boolean,
  fee_bps      numeric,
  gas_used     bigint,
  gas_usd      numeric,
  gas_bps      numeric,
  block_number bigint,
  method       text not null,             -- quoter | swap_sim | api_quote
  status       text not null,             -- ok | no_quote | reverted | partial | no_reference | out_of_band
  reason       text,                      -- short text for the overlay
  primary key (tick_ts, venue_id, market, size_usd, side)
);
create index quotes_market_size_tick on quotes (market, size_usd, tick_ts);
