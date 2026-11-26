# pairwatch — cross-chain execution quality dashboard

Every quarter hour UTC, pairwatch snapshots what it would cost to buy and sell
the same product on **Arbitrum One, Robinhood Chain, Base and Solana** at eight
sizes ($10 → $100k), in bps against a **Binance** reference mid expressed in
each pair's own terms, and stores it in PostgreSQL. The dashboard shows where
each Arbitrum chain stands against the others at the last complete snapshot.
Fork of [mpamm.wtf](https://github.com/haythemsellami/mpamm.wtf).

```
 per-chain RPCs (one pinned block per chain per tick)      Binance WS
 quoter eth_calls · Jupiter / Rialto quote APIs            mids frozen per tick
            └──────────────┬─────────────────────────────────────┘
                    ┌──────▼──────────────────────────────┐
                    │ server/ — 15-min snapshot collector │──► PostgreSQL
                    │ REST: /api/snapshot · /api/history   │◄──  (ticks, quotes)
                    └──────┬──────────────────────────────┘
                    ┌──────▼──────┐  one page: chain × size matrix (last
                    │    web/     │  snapshot / 24h / 7d median), cost through
                    └─────────────┘  time, cost against size, venue table
```

Chains are compared per base asset: ETH (ETH/USDC, and ETH/USDG on Robinhood
Chain), BTC (WBTC on Arbitrum, cbBTC on Base), SOL. Each venue is measured
against the reference of the pair it actually trades.

## Quick start

```bash
npm install
brew install postgresql@17 && brew services start postgresql@17 && createdb pairwatch
echo 'DATABASE_URL=postgres://localhost/pairwatch' >> .env
TICK_ON_BOOT=1 npm run dev   # backend (live) on :8787 + Vite on :5173 → http://localhost:5173
```

The backend runs **live** by default and needs `DATABASE_URL` (the schema is
applied at boot). Without `TICK_ON_BOOT=1` the first snapshot is stored at the
next quarter hour. RPCs default to keyless public endpoints — set
`ALCHEMY_API_KEY` or `RPC_HTTP_URL_<CHAIN>` in `.env` (see `.env.example`).
To run fully offline with fabricated history and no database:

```bash
DATA_SOURCE=sim npm run dev
```

`npm run typecheck` typechecks all workspaces · `npm -w server run test` runs
the tests · `npm run build` builds the frontend.

## Add a venue

Every venue is a composable adapter: one file + one registry line
(`server/src/venues/`). An adapter declares its chain, discovers its pools for
the registered pairs, and answers `quote(sizesUsd)` with executable bid/ask
rows in bps vs the pair's CEX reference mid. See `AGENTS.md` and
`server/src/venues/uniswap-v3.ts` for the reference implementation and
[docs/adapters.md](docs/adapters.md) for the (upstream, partially stale)
walkthrough.

## Scope

Quotes plus simulated execution: prices come from on-chain quoters and venue
APIs, and on EVM chains each quoted swap is also executed in a simulation at the
tick's block for its gas, which is always included in the cost. No observed
fills, MEV, or RFQ/intent venues; Solana gas is the flat signature fee.

## License

[AGPL-3.0-only](LICENSE), inherited from upstream. If you run a modified
version as a network service, offer your users the corresponding source.
