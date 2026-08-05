# pairwatch — cross-chain execution monitor

A real-time tracker of key trading pairs across chains and venues: live
bid/ask/spread comparison for the same product on **Arbitrum, Base and BNB
Chain**, benchmarked against a **Binance (VIP9 taker)** reference expressed in
each pair's own terms. Fork of [mpamm.wtf](https://github.com/haythemsellami/mpamm.wtf)
(the Monad propAMM execution monitor), re-cored for multi-chain.

```
┌──────── per-chain RPCs (Arbitrum · Base · BSC) ────────┐   Binance WS
│  Multicall3 eth_call quotes (venue quoter contracts)   │   depth + crosses
└──────────────────────────┬─────────────────────────────┘        │
                    ┌──────▼──────────────────────────────────────▼──┐
                    │  server/ — per-chain quote poller, reference    │
                    │  registry (pair-terms conversion), REST + WS    │
                    └──────┬─────────────────────────────────────────┘
                    ┌──────▼──────┐
                    │    web/     │  Execution comparison: chain filter,
                    └─────────────┘  quote bands, depth ladder, rolling stats
```

Tracked pairs: ETH/USDC (all chains), WBTC/USDC (Arbitrum), cbBTC/USDC (Base),
BTCB/USDC (BSC), BNB/USDC (BSC). Different wrappers of one asset are distinct
markets so each gets its own honest reference basis (WBTCBTC live basis for
WBTC; parity with a caveat for cbBTC/BTCB).

## Quick start

```bash
npm install
npm run dev          # backend (live) on :8787 + Vite on :5173 → open http://localhost:5173
```

The backend runs **live** by default against the keyless public RPCs — fine for
dev, rate-limited for production (set `RPC_HTTP_URL_<CHAIN>` in `.env`, see
`.env.example`). To run fully offline against the deterministic simulator:

```bash
DATA_SOURCE=sim npm run dev
```

`npm run typecheck` typechecks all workspaces · `npm -w server run test` runs
the tests · `npm run build` builds the frontend.

## Add a venue

Every venue is a composable adapter: one file + one registry line
(`server/src/venues/`). An adapter declares its chain, discovers its pools for
the registered pairs, and answers `quote(sizesUsd)` with executable bid/ask
rows in bps vs the pair's CEX reference mid. See
`server/src/venues/uniswap-v3.ts` for the reference implementation and
[docs/adapters.md](docs/adapters.md) for the (upstream, partially stale)
walkthrough.

## Scope

Execution-only for now: live quotes and depth comparison. The upstream fills
tape / volume / markouts / leaderboard machinery was removed in this fork's
history and can be reintroduced per-chain later.

## License

[AGPL-3.0-only](LICENSE), inherited from upstream. If you run a modified
version as a network service, offer your users the corresponding source.
