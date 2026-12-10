-- How long after its quote a leg's transaction was simulated, and the gap
-- with the reference's own movement over that interval taken out.
alter table quotes add column verify_delay_ms integer;
alter table quotes add column verify_net_bps numeric;
