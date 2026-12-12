# opencode-stragy-market

An [OpenCode V2](https://opencode.ai/docs/build/plugins) server plugin that turns the companion **stragy-market-api** into research-only agent tools. OpenCode is the interface — there is no separate UI.

This package is the `plugin/` half of [opencode-stragy-market](https://github.com/AbinashBalaraman/opencode-stragy-market). See the repository README for the full local stack.

## Requirements

- The market API running on `http://127.0.0.1:3210` (configurable). The full toolset (templates, symbol search, local parser, calendar, trends) requires this API. The plugin is a thin HTTP client and can talk to any engine exposing the same contract.
- Node.js 20+.
- OpenCode V2.

## Install

Add the plugin to `opencode.json(c)`:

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

Restart nothing — OpenCode reloads plugins when the config changes. Configured options:

| Option | Default | Meaning |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:3210` | Market API base URL (also `STRAGY_MARKET_API`). |
| `defaultUniverse` | `NIFTY_50` | Universe used when a tool call omits one. |
| `timeoutMs` | `240000` | Hard per-request timeout. |
| `apiToken` | empty | Bearer token when the API has `API_ACCESS_TOKEN` set (also `STRAGY_MARKET_TOKEN`). |

## Tools

All tools live in the `market` namespace. There are no order or trade tools. Reads may extend the local candle cache; `refreshSymbols` explicitly invalidates cached proofs and reloads.

| Tool | What it does |
|---|---|
| `market_status` | Cache coverage, bar count, first/last observed date, age, data mode, primary/fallback provider. |
| `market_universes` | Valid universe IDs and their evaluated-symbol caps. |
| `market_symbols` | Ticker/name search with catalog ids, `hasData`, last cached date and source. |
| `market_strategy` | List built-in strategy templates, or return one full StrategyAST. |
| `market_parse` | Local keyword/pattern rule parser (no LLM, no key); returns candidate ASTs. |
| `market_calendar` | Latest observed session and nearest-session resolution for a date. |
| `market_movers` | Gainers, losers, volume shockers, 52-week extremes, breadth and sector heatmap. `cacheOnly` gives an instant local snapshot; BSE/ALL default to it. |
| `market_trends` | Full trend snapshot: breadth, sector heatmap, trend/signal counts, leaders/laggards. `cacheOnly` gives an instant local snapshot; BSE/ALL default to it. |
| `market_quote` | Broker-polled live LTP for up to 10 tickers/symbol ids (needs Angel credentials). |
| `market_series` | Daily OHLCV bars with provenance, adjustment basis, checksum and cache evidence. |
| `market_scan` | Scan a supplied strategy or a local-parser draft. `cacheOnly` + `fullCatalog` + `bhavcopyOverlay` sweeps the whole market in seconds; `symbolIds` re-checks a shortlist (max 20 with `refreshSymbols`). Each match carries its data `source`. |
| `market_backtest` | Single-symbol daily research backtest with metrics, costs, robustness, series provenance and `cagrPercent` units. Ticker must be exact; ticker+symbolId is rejected. |

Each result carries `asOf`, `mode`, coverage/counts and the engine's warnings. Nothing is traded, and no tool mutates the cache.

## Agent

The plugin registers a `market-analyst` subagent whose instructions require citing `asOf`/`mode`/warnings and defaulting to `NIFTY_50`.

## Examples

```
@market-analyst What does the data freshness look like?
@market-analyst Show me the top 5 gainers and losers in NIFTY_50 today.
@market-analyst What is the live price of RELIANCE and TCS?
@market-analyst Show me RELIANCE daily bars for the last 3 months.
@market-analyst Scan NIFTY_50 for RSI below 30 on the daily timeframe.
@market-analyst Sweep the whole NSE catalog for the RSI trendline breakout near lows, then re-check the matches live.
@market-analyst Backtest the Supertrend template on RELIANCE for 2025.
@market-analyst Which names are near their 52-week low this week?
@market-analyst Show me the sector breadth and the momentum leaders in NIFTY_50.
```

## Behavior notes

- **`NIFTY_50` is fast** (a scan is seconds). A live `ALL`/`NSE` scan is capped at 200 symbols and is provider-paced; `fullCatalog` without `cacheOnly` is refused (`SLOW_SCAN`) because it would take about an hour, and `fullCatalog` is only accepted with `universe: "NSE"` or `"ALL"` (it does not expand NIFTY_50). Use `universe: "NSE"` + `cacheOnly: true` + `fullCatalog: true` + `bhavcopyOverlay: true` for a whole-market sweep (about 25 seconds for 2,051 catalog entries), then confirm the shortlist with `symbolIds` and no `cacheOnly`.
- **Full-market sweep requires the right universe.** Use `universe: "NSE"` or `"ALL"` with `fullCatalog`; index universes are not expanded. `market_scan` refuses the misleading NIFTY_50 + `fullCatalog` combination.
- **Full-market overlay is provisional.** Official NSE bhavcopy sessions are appended to cached bars so the screen is current without one provider request per symbol. Those tail rows are unadjusted exchange closes; the scanner fails closed if the official previous close disagrees with the cached basis. Re-check candidates via `market_series` or a `symbolIds` scan so the provider-adjusted bars decide.
- **Live quotes are a broker poll.** `market_quote` needs `QUOTES_PROVIDER=angel` and credentials on the engine. It returns `available: false` with a reason rather than a guessed price. Daily bars remain end-of-day.
- **No LLM is involved.** `market_parse` and the `query` path in `market_scan` use a deterministic local keyword/pattern parser (`/api/parse-strategy`), with no model, API key or network call. It is fast but only covers known patterns; prefer `market_strategy` + an explicit `strategy` object for anything complex. A `market_scan` result includes the exact `strategy` it ran, bound to the **first match** (`strategyUniverse.mode: "first-match"`); pass `ticker`/`symbolId` to `market_backtest` to choose a different match.
- **Backtests are research only.** `market_backtest` accepts a `strategy` object or a `template` id, plus `ticker`/`symbolId` to choose the instrument. It runs the engine's single-symbol, long-only daily simulation, never places orders, and reports the engine's own warnings; `recentTrades` is capped at the last 20. `includeEquityCurve`/`includeLedger` return the larger artifacts only when asked.
- **Adjustment is provider-observed.** Angel daily bars appear split/bonus-adjusted; dividend treatment is unverified. Bhavcopy-backed history is approximately adjusted and labelled `NSE_BHAVCOPY`; it is not the broker feed. `market_series` and `market_backtest` return `adjustment`/`provenance`, and an incremental refresh that detects a re-based overlap re-fetches the full history instead of splicing bases.
- **Provider fallback is server-side.** Angel One is primary; Yahoo public chart is the default fallback for daily bars. `market_status` reports `provider`/`fallback`, and results label `provenance.source` / `sourceCoverage`, so a Yahoo-sourced answer is visibly different from the broker feed. Live quotes remain Angel-only.
- **Auth is pass-through.** If the API sets `API_ACCESS_TOKEN`, set the same value as `apiToken` (or `STRAGY_MARKET_TOKEN`) here. Health stays public; all other routes require the bearer token.
- **No invented data.** If the engine reports no value, the tool returns `null`; the agent is instructed to say so.
- **Broad snapshots default to the cache.** `market_movers`/`market_trends` on BSE or ALL use `cacheOnly` unless you pass `cacheOnly:false`; this avoids 1–4 minute provider-paced builds. Check `cacheOnlyDefaulted` in the result.
- **Warnings are summarized, not silently dropped.** The plugin prioritizes freshness/coverage/risk warnings, collapses repeated "Entry skipped" messages, and reports `warningsTotal`/`warningsTruncated`.
- **Research-only.** There is no order or trade tool. Reads may extend the local candle cache when the provider is contacted; `cacheOnly` never does.

## Development

The tool logic is plain `fetch`, so it can be exercised without OpenCode:

```sh
# with a stub node_modules/@opencode/plugin exporting Plugin.define
node --experimental-strip-types test-runner.mjs
```

`market_status`, `market_universes`, `market_symbols`, `market_strategy`, `market_calendar`, `market_movers`, `market_trends`, `market_quote` and `market_series` are fast. `market_parse` is a local lookup (typically well under a second); `market_scan` adds the bounded scan, and `market_backtest` takes roughly a second for a few hundred daily bars.

## License

MIT
