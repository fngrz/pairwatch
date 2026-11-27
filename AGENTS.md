# Agent guide — pairwatch

**Execution quality dashboard with history**: every quarter hour UTC a *tick* snapshots every venue's executable buy/sell price at eight notionals, measured in bps against the CEX reference mid (a Binance + Coinbase composite read at each chain's block timestamp), and stores it in PostgreSQL. The dashboard answers one question — at the last complete tick, where is each Arbitrum chain (Arbitrum One, Robinhood Chain) relative to the other chains, per pair and size. Monorepo: `shared/` (types, registries, and the cost/rank/percentile math both sides use), `server/` (Node/TS snapshot collector + REST API), `web/` (Vite + React). Everything is keyed by `venueId` — venues live ONLY in `server/src/venues/` adapters; the core and frontend never hardcode one. Plan of record: [docs/eq-dashboard-plan.md](docs/eq-dashboard-plan.md).

Chains: Arbitrum One, Robinhood Chain, Base, Solana, BNB Chain. **BNB Chain is measured in USDT** (`ETH/USDT`, `BTCB/USDT`, `BNB/USDT`; user decision 2026-11-26) — its USDC pools are thin, so USDC has no BSC deployment in the token registry and no USDC pair is expected there.

**Scope: quotes only.** Adapters implement `discover()` + `quote()`. There is no fill decoding, no volume/markout tracking, no MEV. **Gas is always part of the cost** (user decision 2026-11-25 — there is no toggle). On EVM chains every quoted leg's REAL swap is executed at the pinned block (`chain/swap-sim.ts`): `contracts/SwapExecutor.sol` is injected by an eth_call state override with a faked input-token balance and swaps directly against the pool (v3-style `pool.swap` + callback, v4 `unlock → swap → settle → take`), each leg isolated in a reverting sub-call. Its measured gas + 21,000 intrinsic + calldata + the chain's L1 data cost, priced at the block's base fee (`chain/gas.ts`), becomes `gas_used`/`gas_usd`/`gas_bps`, and the row is stored as `method: 'swap_sim'`. The stored PRICE stays the quoter's; a quoter-vs-executed gap above 0.5 bps raises `venue.sim.divergence` (recovery announced). An adapter only describes the swap (`ctx.swap?.({ leg, quotedOut, … })`) — it contains no simulation logic. Limits to keep in mind: the path is pool-direct, so a router's own dispatch gas is not in it; a leg that cannot be simulated falls back to the quoter's `gasEstimate` and keeps `method: 'quoter'` (noted); Solana is NOT simulated — it uses the flat 5,000-lamport signature fee with no priority fee; a venue with no gas figure at all (Rialto) gets an EMPTY cell, never a gas-free one. Ignore any doc that tells you to write `logSources()`/`decode()`/`backfill()`/`gasSources()`; those belong to the upstream mpamm.wtf project this was forked from (see *Doc drift* below).

## How a tick works

- `collector/index.ts` owns the clock (`:00/:15/:30/:45` UTC) and the write; `DataSource.collectTick()` owns the content. A tick is stored atomically and marked `complete`; the API only ever serves complete ticks. Time limit 5 min — a venue that has not answered is recorded as a failure, never awaited.
- **One block per chain.** `collectChain` (datasource/live.ts) reads each EVM head once and hands adapters a client wrapped by `pinClient` (chain/rpc.ts), which adds that `blockNumber` to every multicall/eth_call. Adapters contain no block logic — do not add any.
- **One reference per chain per tick, at the block's timestamp.** The reference is a composite of Binance and Coinbase (`venues/ref-composite.ts`: their mean when they agree within `REF_DIVERGENCE_BPS`, the survivor when one is down — status `single`, Binance when they disagree — status `diverged`; `reference.degraded` is raised and its recovery announced). Both sources' pair-terms mids are recorded once a second (`RefRecorder`, 15 min), and `collectChain` freezes the composite AT THE PINNED BLOCK'S TIMESTAMP (`REFERENCES.refForPair(market, blockTs)`) into the chain's `ctx.pricer`; it is stored per row as `ref_mid`, and its provenance per chain as `tick_chains.ref_ts` / `refs`. An API-quoted row (no block) is measured against the reference at the quote's own timestamp (`midAt` in `collector/rows.ts`). Residual error on a single side is about a second of price movement; the two-sided COST barely depends on the reference at all.
- **The stored grid is complete.** Every venue × expected market × size × side gets a row; a leg with no price carries `status` + `reason` (collector/rows.ts). The dashboard explains empty cells from those rows, so a failure must never be a missing row. Adapters report failed legs with `ctx.miss?.(…)`.
- API-quoted venues (Jupiter, Rialto) cannot be pinned: `method: 'api_quote'`, no block number, and inside a tick (`ctx.snapshot` set) they must AWAIT their leg rotation instead of serving the cache.
- **Cost**: buy = `px/mid − 1`, sell = `1 − px/mid` (bps, lower is better). Cell cost = mean of the two, only when both sides fill the full size. Chain cost = the BEST venue's cell cost on the chain (what a router would hit). The **View** decides which moment represents a chain: `Last snapshot` (`chainMatrix`), or `24h median` / `7d median` (`windowMatrix`, served by `/api/matrix`) — the median over a rolling window of each snapshot's best-venue cost, so one lucky snapshot cannot flatter a chain; a chain that filled a size in under half the window's snapshots gets an empty cell. The **Chains** and **Venues** dropdowns restrict which chains and venues take part everywhere (the matrix, both charts, the table; `/api/matrix` takes the same selection as `venues=`/`chains=`); Venues carries quick picks per venue class (All AMMs / All PropAMMs) for like-for-like comparison — coverage is uneven (propAMMs are tracked only on Robinhood Chain and Solana). KR percentile = share of the OTHER venues that are worse. All of it lives in `shared/src/index.ts` with tests in `server/src/__tests__/eq-math.test.ts` — never re-derive it in a view.
- **Products**: chains are compared per base asset (`PRODUCTS`: ETH = ETH/USDC + ETH/USDG, BTC = WBTC + cbBTC), because exact pairs barely overlap between chains. Each venue is still measured against its own pair's reference.

## Commands

```bash
npm run dev                 # live backend :8787 + Vite :5173 (needs DATABASE_URL)
DATA_SOURCE=sim npm run dev # fully offline simulator — no network, no database
TICK_ON_BOOT=1 npm run dev  # collect the current quarter hour's tick at boot (dev)
npm -w server run migrate   # apply server/migrations/*.sql (also runs at boot)
npm -w server run verify-tick # re-derive one stored price per EVM venue from raw chain output
npm run typecheck           # BOTH workspaces — run after every change
npm -w server run test      # vitest (no network). There is no root `test` script.
npm run build               # frontend build
VENUES=<id,id> npm run dev  # single-adapter dev loop (references stay on)
```

Node ≥ 22. The backend needs `API_PORT` free (default 8787); a stale `tsx watch` is the usual cause of EADDRINUSE.

**The simulator is registry-driven and useless for correctness.** `DATA_SOURCE=sim` fabricates spreads by *venue registry order* (venue 0 tightest, each subsequent +0.9bps), so it is fine for UI wiring and actively misleading about which venue is competitive. It boots with 7 days of fabricated ticks in memory (including partial fills, one revert and synthetic gas) and never touches PostgreSQL. Any claim about real costs must come from `live`.

## Environment

All optional; defaults in `server/src/config.ts`. Copy `.env.example` → `.env` (gitignored, auto-loaded by every server script).

- `RPC_HTTP_URL_<CHAIN>` / `RPC_BACKUP_URLS_<CHAIN>` — per-chain overrides (`ARBITRUM`, `BASE`, `BSC`, `SOLANA`, `ROBINHOOD`).
- `ALCHEMY_API_KEY` — used for every chain with an Alchemy slug when no explicit override is set. Priority: explicit override → Alchemy → the chain's keyless public endpoint, with public endpoints kept as backups so an Alchemy outage degrades instead of taking a chain down.
- `JUPITER_API_KEY` (keyless lite tier works), `RIALTO_API_KEY` (**required** — Rialto's `/quote` is key-gated; without it that venue stays dark), `ZEROEX_API_KEY` (required for the 0x aggregator venues; KyberSwap needs none).
- `DATABASE_URL` — PostgreSQL for the snapshots. **Required for live**; boot fails loud without it. Locally: Homebrew `postgresql@17`, database `pairwatch`.
- `TICK_ON_BOOT=1` (dev: don't wait for the next quarter hour), `LIVE_STREAM=1` (also run the old 5-second poller + WS stream; off by default, nothing in the dashboard reads it).
- `QUOTE_INTERVAL_MS` (5000, stream only), `REDISCOVER_MS` (600000), `BINANCE_TAKER_BPS` (2.25), `REF_DIVERGENCE_BPS` (10), `COINBASE_REST_URL` / `COINBASE_WS_URL`, `DATA_SOURCE`, `VENUES`, `API_PORT`, `WEB_DIST`.

## The task most contributors have: add a venue adapter

One new file in `server/src/venues/` + one line in `registry.ts`. **No core edits.** The interface is the whole contract (`server/src/venues/adapter.ts`):

```ts
interface VenueAdapter {
  readonly chain: ChainId;                                   // the core routes the right client into ctx
  venues(): VenueMeta[];                                     // usually one
  discover(ctx): Promise<void>;                              // find markets/pools; hold your own state
  quote(ctx, sizesUsd): Promise<QuoteRow[]>;                 // live bid/ask per market × size
}
```

`ctx` carries `client` (viem, EVM chains — use `evmClient(ctx)` to assert it), `solana` (`Connection`, SVM only), `pricer`, `config`, `note`. Use them instead of importing globals.

The non-negotiables:

- **Only emit REGISTERED pairs** (`@shared` `PAIRS`; resolve with `pairOf`). An unregistered market has no reference row and is dropped.
- **bps are vs `ctx.pricer.pairMid(market)`**, never a raw USDT print — see *References are pair-terms* below. `px` is quote-per-base.
- **`discover()` must MERGE**, never replace: it re-runs every `REDISCOVER_MS` (10 min), and a partial/failed refresh must not shrink the quoting set.
- **Set `oneSided: true`** when only one side is executable, **`filledFull: false`** when liquidity exhausts before the notional. Never fabricate the missing side.
- **A venue that goes dark must say why.** Returning `[]` is how a venue leaves the grid and is indistinguishable from an adapter you broke. The core notices the silence on its own (`checkQuoteOutage` in `datasource/live.ts`: 20 consecutive empty cycles ⇒ `venue.quote.unavailable`), but it cannot know the *reason* — `allowFailure` multicalls swallow the per-leg revert that carries it. Dig it out with `createQuoteOutageReporter` (`venues/quote-health.ts`), which notes the shared revert once. Recovery is **announced** (`venue.quote.recovered`), never retracted.
- **Sanity-band every side.** A quote thousands of bps off mid is a decimals/scaling bug, not alpha — drop it rather than plotting it (existing adapters use ±2000bps).
- **Verify units against the real chain before claiming done** — recompute one quote's `px` by hand from the raw amounts. Decimals are where every adapter bug lives (USDG is 6dp, WETH 18dp, 8dp WBTC, SVM `u64`s).

**API-quoted venues** (`jupiter.ts`, `rialto.ts`) are a distinct shape from on-chain quoters: quote endpoints are rate-limited per key, while one poll tick wants `sizes × 2 sides × markets`. Those adapters therefore push legs through a **serial spacing queue on a background rotation** and have `quote()` serve the **cached** legs immediately, so the 5s tick is never held behind HTTP. Each row carries the timestamp of its **oldest** leg and stale legs age out rather than lie. Copy that structure rather than awaiting HTTP inside `quote()`.

**Aggregators are venues of kind `aggregator`** (`server/src/venues/aggregator/`): a row is what a trader gets by sending the size to that router, and its `route` (path → share of input, in the aggregator's own venue names) is stored on the row (`quotes.route`). The tree is `source.ts` (the interface: `route()` + optional `build()`), `engine.ts` (everything shared — one paced queue PER SOURCE across all its chains, sizes × sides × pairs, price maths, the sanity band, verification by simulation) and one file per aggregator (`kyberswap.ts` — keyless, Arbitrum/Base/Robinhood/BSC; `zeroex.ts` — needs `ZEROEX_API_KEY`; Arbitrum/Base/BSC; its free tier takes a 0.15% fee out of the quote, and its quotes are not yet verified by simulation because its transaction does not return the amount received). Adding one is a source file plus a `createAggregatorAdapter(source, chain)` line per chain in `registry.ts`. They are QUOTES, not fills: a propAMM or signed-quote leg can reprice before a real transaction lands, and nothing here sees that.

**API quotes are verified against transaction simulation.** An on-chain quoter IS a simulation, but an API quote is a promise — the one venue class whose quote can diverge from what the chain would fill. On a slow cadence (`VERIFY_INTERVAL_MS`, default 10 min) each API-quoted venue's largest-size quotes are re-executed as the real swap transaction — Jupiter's `/swap` build simulated via `simulateTransaction` impersonating a verified funded wallet (`verify-solana.ts`), Rialto's settlement tx via `eth_call` under probed balance/allowance state overrides (`verify-evm.ts`). The signed divergence lands on rows as `verifyBps` (positive = fill worse than quote) and threshold crossings (`VERIFY_WARN_BPS`) raise `venue.verify.*` notes with announced recovery (`verify.ts`). An API-quoted adapter you add should wire the same `FidelityLedger` in.

`VenueMeta`: `{ id, name, color: { light, dark }, kind: 'amm'|'propamm'|'aggregator'|'clob'|'vault'|'cex', role: 'venue'|'reference'|'baseline', chain?, sinceUtc? }`. `id` is lowercase kebab-case and unique across every adapter — `validateRegistry()` fails loud at boot on a collision, because two venues sharing an id would silently merge.

## Conventions & gotchas

- **Comments explain constraints, not narration.** Match the existing density/voice — most files open with a "why it is this way" header comment.
- **References are pair-terms** ([docs/architecture.md](docs/architecture.md)): never compare an on-chain USDC price to a raw USDT CEX print. `pairMid` applies the wrap basis (WBTC/BTC) and the stable cross (USDC/USDT is real, ~±10bps — not a $1 peg), so it is the only sound bps anchor. Pairs with no CEX basis market (cbBTC, BTCB, USDG) assume 1:1 redeemability and say so in the UI's basis notes.
- **Binance is reached via `data-api.binance.vision`**, its official public market-data mirror — identical engine data, but `api.binance.com` returns HTTP 451 from US IPs. Only public market data is consumed.
- **Coinbase is the second reference source** (`server/src/coinbase.ts`, public Exchange API, no key): USD books, and Coinbase treats USDC ≡ USD, so a USDC pair is read with no USDT cross; a USDT pair divides by `USDT-USD`. It lists no WBTC book — the wrap basis is Binance's `WBTCBTC` on both paths. If Coinbase is unreachable the composite degrades to Binance alone; boot never waits on it.
- **`state.notes` is developer-facing telemetry** (`/api/markets` + stdout, never the dashboard UI). Each note is `{ ts, level, code, venue?, msg }` (`@shared`: `StateNote`). Raise one with the code that matches the event (`ctx.note(code, msg)`); the buffer stamps the time, derives the level from the code (`NOTE_LEVEL`), strips URLs so an RPC key can never leak, and drops verbatim repeats. An adapter can only append, so a degradation that heals must be announced.
- **Frontend reads ONLY the API** (`store.tsx`); tabs compute view-models from contract data. Venue colors come from `VenueMeta.color` per theme; per-chain colors live in `web/src/theme.ts` (`CHAIN_COLORS`) and are the chains' BRAND colours, identical in both themes and used everywhere a chain appears (matrix row edge, chart lines, legend and dropdown swatches) — a user decision of 2026-11-25 that knowingly breaks the contrast rule below (Robinhood green ~1.3:1 on the light panel, Arbitrum navy ~1.5:1 on the dark one). New colors must be distinct and CVD-safe in **both** themes and ≥3:1 against the panel surfaces they render on (light `#FCFBF8`, dark `#0A0C10`).
- **One long page, one filter bar** (`web/src/tabs/Dashboard.tsx`): Chain Overview (chain × size) → Cost Through Time per venue → Cost Against Size per venue → Venue Overview (venue × size, grouped by chain, each size column shaded on its own across every venue in it — cheapest green, most expensive red, log distance between (user decisions 2026-11-27); a venue with no value at any size is left out of it). Pair, Time, Size, Chains and Venues drive the page. **Two time controls, one job each.** TIME (`store.range`) picks the SPAN: `Latest` (null) = the last snapshot for the Chain Overview and the last 24 hours for everything time-based; a date range (UTC days) = the Chain Overview becomes the MEDIAN over the range (`/api/matrix?from=&to=`) and the chart covers it. The Venue Overview's SLIDER picks a MOMENT inside the span (one stop per snapshot, `/api/ticks`); `store.pin(tickTs)` fetches that snapshot as `snap`, which the venue table and Cost Against Size show (`latest` stays what the Chain Overview shows in Latest mode). Its `Aggregate` checkbox replaces the moment with the span's median / best / worst per venue (`/api/venue-matrix?from=&to=&stat=`, `venueWindowMatrix`). Everything is derived with the shared functions, never re-derived in the view. In the matrix only a size column's two ends are filled — best flat green, worst flat red (`--best-bg` / `--worst-bg`) — so it reads the same with any number of chains; the distance from the best chain is printed in red, the rank is in the hover text and the cell's label, the selected size column is tinted top to bottom, and an empty cell has no value, only its hover reason. Chart lines are coloured by chain and dashed for propAMMs; the legend sits to the right of the plot and names appear in the hover readout (no end labels). Chain marks load from `web/public/chains/<chainId>.png`, with an initial badge as the fallback.
- **Deploy is one Docker image** (`Dockerfile` + `railway.json`): the build compiles the frontend, and one Node process runs the collector and serves the API *and* `web/dist` same-origin. It needs `DATABASE_URL` at run time. Railway injects `$PORT`, which the CMD maps to `API_PORT`. Healthcheck is `/api/health` (it also reports `lastCompleteTick`). Not deployed anywhere today — the collector runs on the Mac.

## Verification bar

"Done" means demonstrated: `npm run typecheck` + `npm -w server run test` green, and the change exercised end-to-end — live RPC for chain paths, browser preview for UI. For anything touching money math, hand-verify one real example against the chain/explorer. If a path could not be exercised (a missing credential, a venue that is dark), **say so explicitly** rather than implying it was verified.

## Doc drift

`docs/adapters.md`, `docs/architecture.md`, `docs/spec.md` and `server/src/venues/ADAPTERS.md` were inherited from the upstream Monad project and are **partly fiction here**: they describe fills/volume/markouts/gas tracking, a SQLite schema, `poe.ts`/`clober.ts`/`hanji.ts` reference adapters, a `_template.ts`, and `npm -w server run verify-adapter` — none of which exist in this repo (the database here is PostgreSQL, schema in `server/migrations/`). Treat this file and the actual source as authoritative; fix a stale doc when you touch its area rather than propagating it.
