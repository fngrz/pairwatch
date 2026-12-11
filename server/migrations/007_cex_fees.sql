-- The taker-fee schedules the "compare with CEX" view uses: one row per
-- exchange and tier. Written from the code's own table at every boot
-- (`CEX_FEE_SCHEDULE` in @shared), so what the dashboard applies and what
-- research reads here cannot drift apart.
create table cex_fees (
  exchange   text not null,
  tier       text not null,          -- entry | mid | top
  taker_bps  numeric not null,       -- bps of the trade
  volume     text not null,          -- the 30-day volume the tier stands for
  source     text not null,
  read_on    date not null,
  confirmed  boolean not null,       -- false = not from the exchange's own page
  primary key (exchange, tier)
);
ALTER TABLE cex_fees ENABLE ROW LEVEL SECURITY;
