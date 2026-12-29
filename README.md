# opencode-stragy-market

**Indian market research inside OpenCode.** A local plugin and API that give an agent 12 tools for NSE/BSE data: symbol search, RSI and momentum scans, full-market sweeps, broker-polled quotes, and daily backtests.

No LLM key. No cloud database. No order path.

![plugin license](https://img.shields.io/badge/plugin_license-MIT-blue.svg)
![API](https://img.shields.io/badge/API-source--available-lightgrey.svg)
[![CI](https://github.com/AbinashBalaraman/opencode-stragy-market/actions/workflows/ci.yml/badge.svg)](https://github.com/AbinashBalaraman/opencode-stragy-market/actions/workflows/ci.yml)
![node](https://img.shields.io/badge/node-%3E%3D22.5-339933)

> **Research only.** Nothing here places orders, moves funds, or writes a portfolio. Scans, movers and backtests are descriptive, not investment advice.

## Why this exists

Most "AI stock" setups hide a cloud model or a paid data key between the question and the answer. This project keeps the whole path local and inspectable:

- **Agent-native tools**, not a chat wrapper. OpenCode calls `market_scan`, `market_series`, `market_backtest` directly, and gets a `market-analyst` subagent with a research-focused prompt.
- **Deterministic parser.** Plain-English rules are matched by a local keyword/pattern parser (`local_heuristic`), with no model call and no API key.
- **Honest provenance.** Every series, scan match and backtest carries its `source`, `adjustment` basis, observation date and warnings.
- **Full-market coverage.** A warm cache sweep evaluates 2,051 NSE symbols in roughly 20–25 seconds.
- **Warm-up-correct backtests.** Indicators are computed with history before the requested start date, not from the start date forward.

## Architecture

```text
┌────────────────────┐      market_* tools       ┌─────────────────────────┐
│ OpenCode agent     │ ────────────────────────▶ │ plugin/index.ts         │
└────────────────────┘                           └───────────┬─────────────┘
                                                             │ HTTP · 127.0.0.1:3210
                                                             ▼
                                                 ┌─────────────────────────┐
                                                 │ api/ · Express + SQLite │
                                                 │  ├─ scans / backtests   │
                                                 │  ├─ candle cache        │
                                                 │  ├─ Angel SmartAPI      │
                                                 │  ├─ Yahoo fallback      │
                                                 │  └─ NSE bhavcopy        │
                                                 └─────────────────────────┘
```

The plugin is a thin, typed client. The API owns the data, indicators, scan engine and backtest simulator. Either can be used independently over HTTP.

## Quick start

### 1. Start the local API

Requires **Node.js 22.5+** (the candle store uses `node:sqlite`).

```bash
git clone https://github.com/AbinashBalaraman/opencode-stragy-market.git
cd opencode-stragy-market/api
npm ci

# Optional: copy the example and fill in provider credentials.
# The API runs without credentials using cached bars and the Yahoo fallback.
cp .env.example .env

npm start
# → listening on http://127.0.0.1:3210
```

Verify it:

```bash
curl -s http://127.0.0.1:3210/api/health
curl -s http://127.0.0.1:3210/api/v2/market/cache
```

### Offline fixture check (no accounts or price feeds)

To verify a fresh installation without contacting a market-data provider, use a separate demo process from `api/` (POSIX shell):

```sh
NODE_ENV=test HOST=127.0.0.1 PORT=3210 MARKET_ENV_FILE=/dev/null STRAGY_MARKET_DB=:memory: \
  DATA_MODE=demo MARKET_PROVIDER=none MARKET_FALLBACK_PROVIDER=none QUOTES_PROVIDER=none AI_PROVIDER=none npm start
```

In a second terminal, run `cd api && npm run smoke:fixture`. It checks the local health, observed-cache structure, universes, symbol lookup and five repeatable daily bars marked `DETERMINISTIC_DEMO_V1`. **Zero observed bars is normal in demo mode.** The check refuses non-loopback URLs or enabled price providers, sends no token, and does not call quotes, refresh, strategies, scans or backtests. Stop the temporary server with Ctrl+C. The existing full `npm run smoke` remains available for a suitably prepared environment.

### 2. Register the plugin in OpenCode

Add the local plugin directory to `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-stragy-market/plugin",
      "options": {
        "baseUrl": "http://127.0.0.1:3210",
        "defaultUniverse": "NIFTY_50",
        "timeoutMs": 240000,
        "apiToken": ""
      }
    }
  ]
}
```

OpenCode reloads plugins when the config changes. The tools appear under the `market` namespace.

### 3. Ask a question

```text
Which NIFTY 50 stocks have RSI above 60?
```

The agent calls `market_scan` with an RSI(14) rule and returns the matches, their observation dates, and the exchange source for each. No separate UI is involved.

## Tools

All tools are under the `market` namespace. There are no order or trade tools. Reads may extend the local candle cache; `refreshSymbols` explicitly invalidates cached proofs and reloads.

| Tool | What it does |
|---|---|
| `market_status` | Cache coverage, bar count, first/last date, age, stale-symbol count, provider mode. |
| `market_universes` | Valid universe IDs and their evaluated-symbol caps. |
| `market_symbols` | Ticker/name search with catalog ids, `hasData`, last cached date and source. |
| `market_strategy` | List the 10 built-in strategy templates, or return one full StrategyAST. |
| `market_parse` | Local keyword/pattern rule parser (no LLM, no key); returns candidate ASTs. |
| `market_calendar` | Latest observed session and nearest-session resolution; accepts `today`/`yesterday`. |
| `market_movers` | Gainers, losers, volume shockers, 52-week extremes, breadth and sector heatmap. |
| `market_trends` | Full trend snapshot: breadth, sector heatmap, trend/signal counts, leaders/laggards. |
| `market_quote` | Broker-polled live LTP for up to 10 tickers/symbol ids (needs Angel credentials). |
| `market_series` | Daily OHLCV bars with provenance, adjustment basis, checksum and cache evidence. |
| `market_scan` | Rule scan over a universe; `cacheOnly` + `fullCatalog` + `bhavcopyOverlay` sweeps the market. |
| `market_backtest` | Single-symbol daily research backtest with metrics, costs, robustness and provenance. |

### Examples

**RSI screen**

```jsonc
// market_scan
{
  "query": "RSI above 60",
  "universe": "NIFTY_50",
  "cacheOnly": true,
  "limit": 55
}
```

**Full-market sweep** (warm cache, ~20–25s for 2,051 NSE symbols)

```jsonc
// 1) get the strategy
//    market_strategy { "id": "rsi_trendline_breakout_near_lows" }
// 2) scan with the returned .strategy object
{
  "strategy": { /* StrategyAST from market_strategy */ },
  "universe": "NSE",
  "cacheOnly": true,
  "fullCatalog": true,
  "bhavcopyOverlay": true,
  "maxSymbols": 2500,
  "limit": 30
}
```

**Backtest a match**

```jsonc
// market_backtest — pass the ticker explicitly to choose a match
{
  "template": "rsi_trendline_breakout_recent",
  "ticker": "REDTAPE",
  "start": "2025-01-01",
  "end": "2026-12-04",
  "simulations": 100
}
```

## Data and provenance

| Source | Used for | Label |
|---|---|---|
| **Angel One SmartAPI** | Primary daily candles and live quotes (account owner's entitlement) | `ANGEL_SMARTAPI` |
| **Yahoo Finance public chart** | Delayed daily-bar fallback when the primary provider fails | `YAHOO_PUBLIC_CHART` |
| **NSE bhavcopy archives** | Bulk end-of-day screening and backfilling symbols with no provider history | `NSE_BHAVCOPY`, `NSE_BHAVCOPY_OVERLAY` |

- No market data is bundled in this repository. The SQLite cache is created locally under `api/.data/` and is git-ignored.
- Bhavcopy history is **provisional**: split/bonus adjustment is inferred from observed price/volume signatures, and dividends are not adjusted. Scan matches carry `provisional: true`; confirm with a provider refresh.
- Angel bars are provider-adjusted for splits/bonuses; dividend treatment is unverified.
- A forced `refreshSymbols` fails closed if the broker feed is unavailable instead of silently substituting delayed data.
- Market data remains subject to Angel One, Yahoo and NSE terms. This repository grants no redistribution rights.

## Configuration

### API environment

Copy `api/.env.example` to `api/.env`, or point `MARKET_ENV_FILE` at an existing env file outside the repository.

| Variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. Non-loopback binds require authentication. |
| `PORT` | `3210` | HTTP port. |
| `DATA_MODE` | `real` | `real` = observed bars; `demo` = synthetic fixtures. |
| `MARKET_PROVIDER` | `angel` | Primary candle provider. |
| `MARKET_FALLBACK_PROVIDER` | `yahoo` | Fallback for daily bars; `none` fails closed. |
| `QUOTES_PROVIDER` | `angel` | Live quote provider. |
| `API_ACCESS_TOKEN` | unset | Optional bearer token for every route except `/api/health`. |
| `ANGEL_API_KEY` … | unset | SmartAPI credentials for refresh and quotes. |
| `MARKET_ENV_FILE` | unset | Path to an existing env file with credentials. |
| `STRAGY_MARKET_DB` | `api/.data/market/candles.db` | Alternative candle-cache location. |

### Plugin options

| Option | Default | Meaning |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:3210` | Market API base URL (also `STRAGY_MARKET_API`). |
| `defaultUniverse` | `NIFTY_50` | Universe used when a tool call omits one. |
| `timeoutMs` | `240000` | Per-request timeout. |
| `apiToken` | empty | Bearer token when the API has `API_ACCESS_TOKEN` set. |

## Security

- The API binds to loopback by default. Binding to a non-loopback address without `API_ACCESS_TOKEN` is refused.
- Credentials live in environment variables or an external env file. `.env` is git-ignored and never committed.
- No secrets, API keys, private paths or cached market data are present in the repository.
- Outbound calls go only to the configured market-data providers.
- Report vulnerabilities privately via GitHub Security Advisories; do not open a public issue with credentials.

See [SECURITY.md](SECURITY.md) for details.

## Repository layout

```text
opencode-stragy-market/
├── plugin/               # OpenCode plugin (TypeScript, MIT)
│   ├── index.ts          # 12 market tools, guards, response shaping
│   ├── package.json
│   └── research/         # market-data API notes
├── api/                  # local research API (source-available)
│   ├── src/
│   │   ├── market-server.ts
│   │   ├── server/       # providers, candle store, scanner, backtest engine
│   │   └── shared/       # strategy AST, templates, symbol catalog
│   └── scripts/          # smoke test, cache refresh, bhavcopy backfill
├── .github/              # CI workflow and issue/PR templates
└── README.md
```

## Development

```bash
# API
cd api
npm ci
npm run typecheck
npm run smoke          # starts against a running server

# Plugin
cd plugin
npm ci
npm run typecheck
```

CI runs both typechecks on every push and pull request.

## Limitations

- **0.x software.** The HTTP contract and tool payloads may change between minor versions.
- **NSE-focused.** The bundled BSE catalog has 30 names; `NSE`/`ALL` are the full-market universes.
- **Not every catalog entry has history.** Dead or renamed tickers are reported as unavailable rather than given fabricated bars.
- **Daily bars only.** No intraday candles or streaming.
- **Single-symbol backtests.** Long-only, daily, market orders; the fee schedule is an assumption, not a broker contract.
- **Provider-paced cold starts.** Broad BSE/ALL snapshots default to cache-only; a live rebuild can take minutes.
- **Approximate bhavcopy adjustment.** Treat provisional matches as leads, not confirmed signals.
- **Not investment advice.** Verify every number against your broker before using it.

## License

Licensing is split by component:

- **`plugin/`** — MIT License. See [plugin/LICENSE](plugin/LICENSE).
- **`api/`** — source-available, all rights reserved. See [api/LICENSE](api/LICENSE) and [api/NOTICE.md](api/NOTICE.md).
- **Market data** — not bundled; governed by the provider terms listed in [api/NOTICE.md](api/NOTICE.md).

Copyright © 2026 Abinash Balaraman.
