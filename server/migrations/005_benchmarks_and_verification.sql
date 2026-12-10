-- Rows that are measured like venues but must not take part in the chain and
-- venue comparisons: a router quoted with its propAMM sources excluded
-- ('baseline'), and a centralised exchange's order book walked at each size
-- ('cex', chain = 'cex'). Every existing read filters to role = 'venue'.
alter table quotes add column role text not null default 'venue';
-- (quoted − simulated) / quoted in bps, for an API quote whose transaction
-- was executed in a simulation; null = not simulated.
alter table quotes add column verify_bps numeric;
