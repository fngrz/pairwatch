-- The reference became a composite of Binance + Coinbase, read at each
-- chain's block timestamp. Per chain and tick: the moment it was read at, and
-- per market the composite with each source's own mid and the status
-- (ok | single | diverged) — so a bad reference can be diagnosed afterwards.
alter table tick_chains add column ref_ts timestamptz;
alter table tick_chains add column refs   jsonb;   -- { "<market>": { mid, binance, coinbase, status } }
