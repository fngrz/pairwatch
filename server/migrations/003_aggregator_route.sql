-- Aggregator venues (KyberSwap, 0x): a row is what a trader gets by sending
-- the size to the aggregator, and `route` records where it went —
-- [{ "venue": "<the aggregator's name for the path>", "share": 0.33 }, …].
-- venue_kind gains 'aggregator'.
alter table quotes add column route jsonb;
