# stragy-market-api

Standalone Indian market data API for research. It is extracted from the Stragy
research engine and keeps only the market-data path: observed NSE/BSE daily
bars, universe metadata, movers, live quotes, rule scans, natural-language
strategy drafts and single-symbol research backtests.

This directory is the `api/` half of
[opencode-stragy-market](https://github.com/AbinashBalaraman/opencode-stragy-market).

- No order placement, real trades, portfolio, or broker write paths.
- No frontend. Any HTTP client works; the companion OpenCode plugin is one.
- Every response carries `mode`, observed dates, coverage and the engine's own
  warnings. Missing values are `null`, never invented.

## What is in here

```
src/
  market-server.ts        new HTTP surface
  server/
    config.ts             env parsing (copied)
    data/                 Angel/yahoo providers, candle store, universes (copied)
    backtest/             indicators, rules, scanner, snapshot, engine (copied)
    ai/                   local NL strategy parser; provider plumbing is legacy
    db/                   optional Postgres pool used by legacy provider storage
  shared/                 strategy types, schema, templates, symbol catalog (copied)
.data/market/candles.db   daily-bar cache (~180 MB, not for git)
scripts/smoke.mjs         end-to-end endpoint check
scripts/refresh-cache.ts  optional cache backfill/maintenance CLI
```

`market-server.ts` and `scripts/` are the only hand-written code. Everything
under `src/server` and `src/shared` is a straight copy of the corresponding
Stragy modules, so the numbers and warnings match the engine exactly.

## Requirements

- Node **22.5+**. `node:sqlite` is still flagged experimental; the npm scripts
  suppress its startup warning with `--disable-warning=ExperimentalWarning`.
  Run `npx tsx src/market-server.ts` directly if you want to see it.
- The candle database. This checkout already has a consistent copy at
  `.data/market/candles.db` (about 1,840 symbols / 1.18M bars,
  2023-11-15 → 2026-12-02). Coverage is uneven: some symbols are stale or never
  cached, and the API reports that per symbol instead of hiding it. To copy the
  database from another Stragy checkout, use SQLite's own consistent copy
  instead of `cp` while the engine is running:

  ```sh
  node -e "const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync('/path/to/stragy-code/.data/market/candles.db',{readOnly:true});
    db.exec(\"VACUUM INTO '.data/market/candles.db'\");"
  ```

## Setup

```sh
npm install
cp .env.example .env      # optional; defaults are local real-data mode
npm start                 # http://127.0.0.1:3210
```

Defaults if `.env` is absent:

| Setting | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | local-only bind |
| `PORT` | `3210` | change with `PORT=…` |
| `DATA_MODE` | `real` | observed bars, not synthetic demo data |
| `MARKET_PROVIDER` | `angel` | cache-backed primary; required even for cache reads |
| `MARKET_FALLBACK_PROVIDER` | `yahoo` | public delayed fallback when the primary fails; `none` fails closed |
| `API_ACCESS_TOKEN` | unset | optional bearer token; required for non-loopback binds |

### Authentication

Set `API_ACCESS_TOKEN` to protect every route except `/api/health`:

```sh
API_ACCESS_TOKEN=$(openssl rand -hex 32) npm start
curl -H "Authorization: Bearer $API_ACCESS_TOKEN" \
  'http://127.0.0.1:3210/api/market/movers?universe=NIFTY_50'
```

`X-API-Key: <token>` works too. `MARKET_API_TOKEN` is accepted as a fallback
name. Constant-time comparison is used, and health stays public for liveness
probes. Binding to a non-loopback host without a token is refused unless
`MARKET_ALLOW_UNAUTHENTICATED=1` is set for a trusted gateway.

### Credentials stay external

The project contains no secrets. To refresh stale or missing candles, point it
at an existing env file:

```sh
MARKET_ENV_FILE=/path/to/market-credentials.env npm start
```

Or copy only the keys you need into `.env`:

```sh
ANGEL_API_KEY=...
ANGEL_CLIENT_CODE=...
ANGEL_PASSWORD=...
ANGEL_TOTP_SECRET=...
```

No LLM key is needed. Natural-language scans use a local keyword/pattern
parser (deterministic, no network); an OpenCode agent should prefer passing a
`strategy` object from `/api/strategy/templates`.

Without Angel credentials the API still serves every symbol whose cached
coverage is fresh. Stale symbols go to the configured fallback provider, and
only fail if that also fails; failures are counted in `errors`/`unavailable` and
are never back-filled with guesses.

## Market data providers and failover

| Layer | Source | Role |
|---|---|---|
| 1. Candle cache | SQLite (Angel-observed bars) | served first when coverage is fresh; zero network |
| 2. Primary | Angel One SmartAPI | broker daily candles; live LTP |
| 3. Fallback | Yahoo Finance public chart | delayed daily bars when Angel fails |
| Membership | NSE constituent CSV → bundled catalog | NIFTY 50 membership, labelled verified/unverified |

`MARKET_FALLBACK_PROVIDER` defaults to `yahoo`. For each symbol the chain tries
Angel first (10 s budget), then Yahoo (15 s budget), and then reports the
failure. A slow, rate-limited Angel call that exceeds 10 s is served by Yahoo
instead of waiting; `provenance.source` makes that visible. The fallback applies
to daily bars (series, movers, scans, backtests), not to `market_quote`, which
remains Angel-only.

The source is never hidden:

- `provenance.source` is `ANGEL_SMARTAPI` or `YAHOO_PUBLIC_CHART`.
- Scans report `sourceCoverage` counts per source, so a mixed run is visible.
- Yahoo bars are public, delayed, split-adjusted and may differ from the broker
  close; the provenance carries that warning.

Set `MARKET_FALLBACK_PROVIDER=none` to fail closed, or `MARKET_PROVIDER=yahoo`
to use Yahoo as the only provider (it does not read or write the candle cache).
On a symbol that needs fallback, the Angel budget can be consumed before Yahoo
starts; a broad scan with Angel down is therefore slow. Yahoo-only mode avoids
that wait.

**Not integrated:** Twelve Data. A `TWELVE_DATA_API_KEY` exists in the old
Stragy `.env`, but no code path uses it; its Basic plan returned 404 for NSE
quotes, so it was never wired in. FYERS was also skipped because it requires a
daily browser OAuth login.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/health` | liveness, data mode, primary/fallback/quote provider |
| `GET` | `/api/v2/market/cache` | symbols, bars, date range, DB size, hit counters |
| `GET` | `/api/market/universes` | 12 universe IDs with evaluated caps |
| `GET` | `/api/market/symbols?q=RELIANCE&limit=10` | ticker/name search with catalog ids |
| `GET` | `/api/strategy/templates` | built-in strategy templates (full ASTs) |
| `GET` | `/api/market/dates` | recent observed sessions (cache-backed) |
| `GET` | `/api/market/calendar?date=YYYY-MM-DD` | nearest session resolution |
| `GET` | `/api/market/trends?universe=NIFTY_50[&date=…][&cacheOnly=true]` | full per-symbol trend snapshot; cacheOnly is instant and never calls a provider |
| `GET` | `/api/market/movers?universe=NIFTY_50[&date=…][&cacheOnly=true]` | gainers (positive), losers (negative), volume shockers (>1.25×), 52-week extremes, breadth, all sectors |
| `GET` | `/api/market/quote?tickers=RELIANCE,TCS` or `?symbolIds=1,9` | broker-polled live LTP for up to 10 symbols (requires Angel credentials) |
| `GET` | `/api/market/series?ticker=RELIANCE[&start=…&end=…&limit=…]` | daily OHLCV bars with provenance and cache evidence |
| `POST` | `/api/market/scan` (alias `/api/scan`) | rule scan; `cacheOnly` + `fullCatalog` + `bhavcopyOverlay` sweeps every cached symbol without provider calls |
| `POST` | `/api/backtest` | single-symbol daily research backtest |
| `POST` | `/api/parse-strategy` (alias `/api/ai/parse-strategy`) | plain English → strategy draft, local keyword/pattern lookup only |

Universe defaults are `NIFTY_50` (fast). `ALL`/`NSE` are bounded to 200
symbols for a *live* scan; raise `maxSymbols` deliberately or use the cache
sweep below. `fullCatalog` only expands `NSE`/`ALL`; it does not turn NIFTY_50
into the market. The bundled BSE catalog currently has 30 names, not 200.

### Full-market sweep without an hour of provider requests

Angel paces historical calls at roughly one symbol every two seconds, so a
2,000-symbol live refresh takes about an hour. Two opt-in flags make a
full-market screen fast and keep the provenance honest:

```sh
curl -s -X POST http://127.0.0.1:3210/api/market/scan \
  -H 'content-type: application/json' \
  -d '{
    "universe": "NSE",
    "strategy": { "...": "a full StrategyAST" },
    "cacheOnly": true,
    "fullCatalog": true,
    "bhavcopyOverlay": true,
    "maxSymbols": 2500,
    "limit": 25
  }'
```

- `cacheOnly` reads the durable candle table and never contacts a provider.
- `fullCatalog` removes the per-universe 200-symbol evaluation cap.
- `bhavcopyOverlay` appends the last published official NSE bhavcopy sessions
  to the cached history, so the sweep is current without one request per
  symbol. Bhavcopy rows are unadjusted exchange closes; the scanner checks the
  official previous close against the cached close and fails closed on a
  corporate-action basis mismatch. Treat a match as a candidate and confirm it
  with a provider refresh (`POST /api/market/scan` with `symbolIds` and no
  `cacheOnly`).

The same `symbolIds` field re-checks a shortlist directly:

```json
{ "strategy": { "...": "..." }, "symbolIds": [285, 32, 56], "limit": 20 }
```

### Examples

```sh
curl -s http://127.0.0.1:3210/api/v2/market/cache
curl -s 'http://127.0.0.1:3210/api/market/movers?universe=NIFTY_50'
curl -s 'http://127.0.0.1:3210/api/market/trends?universe=BANK_NIFTY'
curl -s 'http://127.0.0.1:3210/api/market/quote?tickers=RELIANCE,TCS'
curl -s 'http://127.0.0.1:3210/api/market/series?ticker=RELIANCE&start=2026-09-01&limit=120'
```

Quote responses are honest about availability: `available: false` plus a
`reason` means no broker quote was obtained (not that the price is zero). The
daily bars remain end-of-day even when a live LTP is available.

`movers`/`trends` on BSE or ALL can take a minute or more when their symbols
have never been cached, because every symbol is provider-paced. Add
`cacheOnly=true` for an instant snapshot of the local bars; symbols with no
cache are reported unavailable rather than fetched.

Series responses include the full `provenance` block (source, freshness,
adjustment, checksum, cache evidence, warnings) and return the most recent
`limit` bars when the range is longer, with `truncated: true`.

Scan with a plain-English rule (local parser) or a strategy object. A missing
strategy and query is rejected; the API never silently runs a default strategy:

```sh
curl -s -X POST http://127.0.0.1:3210/api/market/scan \
  -H 'content-type: application/json' \
  -d '{"universe":"NIFTY_50","query":"RSI below 30","limit":10,"maxSymbols":50}'
```

Scan a rule drafted from English. This is a local keyword/pattern lookup
(`method: local_heuristic`), not an LLM: no key and no network call.

```sh
curl -s -X POST http://127.0.0.1:3210/api/parse-strategy \
  -H 'content-type: application/json' \
  -d '{"prompt":"RSI below 30 on the daily timeframe","symbolId":1}'
```

Pass the returned `variations[0].strategy` back as `strategy` to
`/api/market/scan` to skip the parser. A scan also echoes the executable
`strategy` it ran. That AST keeps the template's default universe, so when
reusing it for a backtest, pass the chosen match's `symbolId` (or a ticker) in
the strategy before calling `/api/backtest`.

Run a daily backtest with that strategy object:

```sh
curl -s -X POST http://127.0.0.1:3210/api/backtest \
  -H 'content-type: application/json' \
  -d '{
    "strategy": { "...": "strategy JSON from /api/parse-strategy, a scan response, or /api/strategy/templates" },
    "initialCapital": 100000,
    "start": "2025-01-01",
    "end": "2026-12-02",
    "simulations": 100
  }'
```

The response contains `metrics`, `costs`, the full `trades` list, a robustness
suite (`monteCarlo`, `trainTestSplit`, `sensitivityHeatmap`), engine warnings,
the evaluated `range` and the series `provenance` (source/adjustment). `bars`,
`equityCurve`, `ledger` and `indicatorsData` are omitted by default; request
them with `includeBars`, `includeEquityCurve`, `includeLedger` and
`includeIndicators`. Backtests are single-symbol, long-only, daily, and never
place orders.

### Response honesty

- `asOf` / `asOfDate`, `mode`, `status`, `coverage`, `sourceCoverage`,
  `membership`, `deadline`, `warnings` come from the data layer and are not
  recomputed or smoothed by the HTTP layer.
- `status: "unavailable"` means no usable observation; it is **not** a
  zero-match market result. A scan whose `asOf` is after the latest observed
  session is clamped and says so in `warnings`. `status: "partial"` means some symbols or the
  deadline truncated the work.
- NIFTY 50 membership is fetched from the official NSE CSV when possible and
  falls back to the bundled catalog, labelled unverified. It carries
  survivorship-bias warnings for historical research.
- Catalog metadata is only as good as its source: broad fallback tickers with no
  verified company/sector/index data are labelled `sector: UNKNOWN` and belong
  to `ALL` only. The bundled BSE catalog has 30 names, not 200. A dead ticker
  (for example an old code that now trades under a new symbol) reports
  `hasData: false` from `/api/market/symbols` instead of inventing a series.
- Bhavcopy history is **approximate**: split/bonus adjustments are inferred from
  observed price and volume, not exchange-certified, and dividends are not
  adjusted. `provenance.source` is `NSE_BHAVCOPY` (or
  `NSE_BHAVCOPY_OVERLAY` for a cached history plus a bhavcopy tail); a live
  provider refresh remains the authoritative confirmation.
- Angel daily bars are **provider-adjusted**: splits and bonuses appear
  retroactively adjusted (observed against known ex-dates), dividend treatment
  is unverified, and every series carries that warning. An incremental refresh
  that sees a re-based overlap re-fetches the full history instead of splicing
  old and new price bases together.
- Backtest warnings are the engine's own (single-symbol long-only, unverified
  fee schedule, short-horizon annualization, etc.). A negative return is
  reported as-is; nothing is tuned for presentation.

## Performance

Measured on this checkout (warm process, NIFTY 50):

| Call | Time |
|---|---|
| health / universes | ~2 ms |
| cache stats | ~0.6 s first open, then fast |
| movers (cold snapshot) | ~3 s |
| movers (within 5 min cache) | ~80 ms |
| trends | ~10 ms after snapshot |
| scan, 10 symbols | ~0.3 s |
| scan, 20 symbols | ~1.5 s |
| full NSE, cacheOnly + fullCatalog, 2,051 symbols | ~26 s |
| same, + bhavcopy overlay (301 sessions cached) | ~26 s |
| bhavcopy history backfill, 592 cold symbols / 320 sessions | ~53 s |
| series, 500 bars | ~0.2 s warm |
| backtest, 476 bars + 20 simulations | ~1 s |
| backtest, 476 bars + 100 simulations | ~2–4 s |
| parse-strategy, local lookup | ~10–400 ms |

Snapshots are cached for 5 minutes when complete, 1 minute when partial, and
are not cached when unavailable, so a retry can reach the provider again.

Backtests run in-process on the HTTP event loop. They are bounded (single
symbol, daily bars, capped simulations) but can add a second or two of latency
to concurrent requests. Put a queue or process gateway in front if you need hard
isolation.

## Cache maintenance

Cache reads are zero-write when coverage is fresh. Stale or missing symbols are
refreshed from Angel only when credentials are configured, and the backfill
CLI does that deliberately rather than on every request:

```sh
MARKET_ENV_FILE=/path/to/.env npm run refresh:cache -- --dry-run
MARKET_ENV_FILE=/path/to/.env npm run refresh:cache -- --limit 50
MARKET_ENV_FILE=/path/to/.env npm run refresh:cache
```

It is sequential on purpose (provider pacing), safe to interrupt and resume,
and prints per-symbol failure codes instead of hiding them. Nothing runs on a
timer.

Symbols that have **never** been cached can be filled from official NSE
bhavcopy archives instead. One file per session covers the whole exchange, so a
year of history takes about a minute rather than one provider request per
symbol:

```sh
npm run backfill:bhavcopy -- --dry-run
npm run backfill:bhavcopy -- --sessions 320
```

Rows written this way are labelled `NSE_BHAVCOPY`, approximately back-adjusted
for splits/bonuses from observed price and volume, and **not** a replacement for
the provider-adjusted Angel history on symbols that already have it. The script
only fills symbols with fewer than 30 cached bars unless `--force` is given.

## What is deliberately absent

- Order placement, broker sessions, funds, positions.
- Cache-refresh and job-runner **HTTP** routes. Refreshing is a maintenance CLI,
  not a public endpoint; the provider may still extend the local candle store as
  a side effect of a read when credentials are present.
- Multi-tenancy. There is one optional shared bearer token, not per-user keys.
- Live tick streaming. Data is observed daily bars, delayed/end-of-day; quotes
  are broker polls.
- Parameter optimization and portfolio backtests. Only single-symbol daily
  backtests are exposed.

## Smoke test

```sh
npm start                 # terminal 1
node scripts/smoke.mjs http://127.0.0.1:3210 NIFTY_50

# with auth enabled:
MARKET_API_TOKEN=... node scripts/smoke.mjs http://127.0.0.1:3210 NIFTY_50
```

The script checks health, cache, universes, movers, trends, series and a bounded
scan, and prints the observed `asOf`, counts and warnings.

## Using it from OpenCode

The companion plugin in [`../plugin`](../plugin) registers
`market_status`, `market_universes`, `market_symbols`, `market_strategy`,
`market_parse`, `market_calendar`, `market_movers`, `market_trends`,
`market_quote`, `market_series`, `market_scan` and `market_backtest`, plus a
`market-analyst` subagent. Point its `baseUrl` at this server and, when
`API_ACCESS_TOKEN` is set, give it the same value as `apiToken` (or
`STRAGY_MARKET_TOKEN`). No AI key is needed for any of them.

## Data licensing

The candle cache is derived from Angel One SmartAPI observations and NSE
constituent files. Before exposing this API publicly, review your market-data
entitlement and redistribution terms. This repository makes no claim that the
data is licensed for public redistribution. See [NOTICE.md](NOTICE.md) for the
full provenance and code/data licensing split.
