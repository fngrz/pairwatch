# Agent guide — pairwatch

Real-time **execution comparison** across chains: for every registered pair, each venue's live bid/ask at a set of notionals, measured in bps against the Binance reference mid. Monorepo: `shared/` (types + chain/pair/token registries), `server/` (Node/TS quote poller + REST/WS API), `web/` (Vite + React). Everything is keyed by `venueId` — venues live ONLY in `server/src/venues/` adapters; the core and frontend never hardcode one.

Chains: Arbitrum, Base, BSC (adapters registered but currently commented out), Solana, Robinhood Chain.

**Scope: quotes only.** Adapters implement `discover()` + `quote()`. There is no database, no fill decoding, no volume/markout/gas tracking — the service holds the current quote matrix in memory and streams it. Ignore any doc that tells you to write `logSources()`/`decode()`/`backfill()`/`gasSources()`; those belong to the upstream mpamm.wtf project this was forked from (see *Doc drift* below).

## Commands

```bash
npm run dev                 # live backend :8787 + Vite :5173
DATA_SOURCE=sim npm run dev # fully offline deterministic simulator
npm run typecheck           # BOTH workspaces — run after every change
npm -w server run test      # vitest (no network). There is no root `test` script.
npm run build               # frontend build
VENUES=<id,id> npm run dev  # single-adapter dev loop (references stay on)
```

Node ≥ 22. The backend needs `API_PORT` free (default 8787); a stale `tsx watch` is the usual cause of EADDRINUSE.

**The simulator is registry-driven and useless for correctness.** `DATA_SOURCE=sim` fabricates spreads by *venue registry order* (venue 0 tightest, each subsequent +0.9bps), so it is fine for UI wiring and actively misleading about which venue is competitive. Any claim about real spreads must come from `live`.

## Environment

All optional; defaults in `server/src/config.ts`. Copy `.env.example` → `.env` (gitignored, auto-loaded by every server script).

- `RPC_HTTP_URL_<CHAIN>` / `RPC_BACKUP_URLS_<CHAIN>` — per-chain overrides (`ARBITRUM`, `BASE`, `BSC`, `SOLANA`, `ROBINHOOD`).
- `ALCHEMY_API_KEY` — used for every chain with an Alchemy slug when no explicit override is set. Priority: explicit override → Alchemy → the chain's keyless public endpoint, with public endpoints kept as backups so an Alchemy outage degrades instead of taking a chain down.
- `JUPITER_API_KEY` (keyless lite tier works), `RIALTO_API_KEY` (**required** — Rialto's `/quote` is key-gated; without it that venue stays dark).
- `QUOTE_INTERVAL_MS` (5000), `REDISCOVER_MS` (600000), `BINANCE_TAKER_BPS` (2.25), `DATA_SOURCE`, `VENUES`, `API_PORT`, `WEB_DIST`.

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

`VenueMeta`: `{ id, name, color: { light, dark }, kind: 'amm'|'propamm'|'clob'|'vault'|'cex', role: 'venue'|'reference'|'baseline', chain?, sinceUtc? }`. `id` is lowercase kebab-case and unique across every adapter — `validateRegistry()` fails loud at boot on a collision, because two venues sharing an id would silently merge.

## Conventions & gotchas

- **Comments explain constraints, not narration.** Match the existing density/voice — most files open with a "why it is this way" header comment.
- **References are pair-terms** ([docs/architecture.md](docs/architecture.md)): never compare an on-chain USDC price to a raw USDT CEX print. `pairMid` applies the wrap basis (WBTC/BTC) and the stable cross (USDC/USDT is real, ~±10bps — not a $1 peg), so it is the only sound bps anchor. Pairs with no CEX basis market (cbBTC, BTCB, USDG) assume 1:1 redeemability and say so in the UI's basis notes.
- **Binance is reached via `data-api.binance.vision`**, its official public market-data mirror — identical engine data, but `api.binance.com` returns HTTP 451 from US IPs. Only public market data is consumed.
- **`state.notes` is developer-facing telemetry** (`/api/markets` + stdout, never the dashboard UI). Each note is `{ ts, level, code, venue?, msg }` (`@shared`: `StateNote`). Raise one with the code that matches the event (`ctx.note(code, msg)`); the buffer stamps the time, derives the level from the code (`NOTE_LEVEL`), strips URLs so an RPC key can never leak, and drops verbatim repeats. An adapter can only append, so a degradation that heals must be announced.
- **Frontend reads ONLY the API** (`store.tsx`); tabs compute view-models from contract data. Venue colors come from `VenueMeta.color` per theme; per-chain colors for the grouped view live in `web/src/theme.ts` (`CHAIN_COLORS`). New colors must be distinct and CVD-safe in **both** themes and ≥3:1 against the panel surfaces they render on (light `#FCFBF8`, dark `#0A0C10`).
- **Chart series and the legend must agree.** Both read the same field — currently `spreadBps` (round-trip bid/ask). If you change what "spread" means, change `store.tsx`'s series buffer and the legend column together, or the chart silently disagrees with the numbers beside it.
- **Deploy is one Docker image** (`Dockerfile` + `railway.json`): the build compiles the frontend, and one Node process serves the API/WS *and* `web/dist` same-origin, so the SPA's relative `/api` + `/stream` URLs work. Railway injects `$PORT`, which the CMD maps to `API_PORT`. Healthcheck is `/api/health`.

## Verification bar

"Done" means demonstrated: `npm run typecheck` + `npm -w server run test` green, and the change exercised end-to-end — live RPC for chain paths, browser preview for UI. For anything touching money math, hand-verify one real example against the chain/explorer. If a path could not be exercised (a missing credential, a venue that is dark), **say so explicitly** rather than implying it was verified.

## Doc drift

`docs/adapters.md`, `docs/architecture.md`, `docs/spec.md` and `server/src/venues/ADAPTERS.md` were inherited from the upstream Monad project and are **partly fiction here**: they describe fills/volume/markouts/gas tracking, a SQLite schema, `poe.ts`/`clober.ts`/`hanji.ts` reference adapters, a `_template.ts`, and `npm -w server run verify-adapter` — none of which exist in this repo. Treat this file and the actual source as authoritative; fix a stale doc when you touch its area rather than propagating it.
