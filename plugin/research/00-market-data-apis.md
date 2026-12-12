# Market-data fetch paths in stragy-market-api

Researched 2026-12-03. Scope: only the external APIs this repo actually calls for market data, plus the one parser endpoint. No generic vendor survey.

> **Status:** the P0/P1 findings below were implemented on 2026-12-03: corporate-action overlap detection with a full cache replace, an honest provider-adjusted label, configurable SmartAPI client headers, stale instrument-master fallback, cache-backed dates/calendar, scan echoing its executable strategy, symbol search, template listing, and a local-only parser (no LLM key). The original findings are kept for provenance.
>
> **Follow-up (same day):** the provider's ~2s-per-symbol pacing made a live full-market sweep take about an hour. NSE's daily bhavcopy archive is now the bulk path: one file per session covers the whole exchange, so a 2,000-symbol cache-only sweep runs in ~25s, with a clearly-labelled bhavcopy overlay for the current tail and a one-minute cold backfill for symbols with no provider history. Old/renamed catalog tickers are resolved through NSE's symbol-change report and an unambiguous company-name match.

There is no "OneAPI" identifier in the repo. The market-data API is **Angel One SmartAPI** (Angel's "Open API"); `OpenAPI_File` appears only in the scrip-master URL. If you meant a different "one API", say which and I'll redo this section.

## 1. Inventory

| # | Call | Where | Purpose | Auth |
|---|---|---|---|---|
| 1 | `POST apiconnect.angelbroking.com/rest/auth/angelbroking/user/v1/loginByPassword` | `src/server/data/angelClient.ts` | Create JWT session | API key + client code + PIN + TOTP |
| 2 | `POST .../rest/secure/angelbroking/historical/v1/getCandleData` | same | Daily OHLCV backfill/refresh | Bearer JWT + `X-PrivateKey` |
| 3 | `POST .../rest/secure/angelbroking/market/v1/quote` | same | Live LTP for up to 10 symbols (`mode: FULL`) | Bearer JWT + `X-PrivateKey` |
| 4 | `GET margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json` | `src/server/data/angelSymbols.ts` | Ticker → symbol token map | none (public file) |
| 5 | `GET nsearchives.nseindia.com/content/indices/ind_nifty50list.csv` | `src/server/data/observedUniverse.ts` | Current NIFTY 50 membership | none |
| 6 | `GET query2.finance.yahoo.com/v8/finance/chart/{symbol}?range=3y&interval=1d` | `src/server/data/yahooProvider.ts` | Alternative daily-bar provider (only when `MARKET_PROVIDER=yahoo`) | none |
| 7 | `POST opencode.ai/inference/go/openai/v1/chat/completions` | `src/server/ai/provider.ts` | NL → strategy AST (not market data) | `OPENCODE_API_KEY` |
| 8 | local SQLite `.data/market/candles.db` | `src/server/data/candleStore.ts` | 1,463 symbols / 1,077,371 bars / 172.9 MB | none |

Production config here: `MARKET_PROVIDER=angel`, `QUOTES_PROVIDER=angel`, `DATA_MODE=real`. Yahoo is **not** a fallback; it is a separate provider you must select.

## 2. Angel One SmartAPI

### 2.1 Session
- Login body: `clientcode`, `password` (PIN), `totp` (computed from `ANGEL_TOTP_SECRET`).
- Success returns `jwtToken`, `refreshToken`, `feedToken`.
- **JWT and refresh token are valid until 12 midnight IST** ("Once logged in via the SmartAPI, the tokens are valid till 12 midnight"). The code already re-logs in with a safety margin.
- Only one live JWT per client code: a second login invalidates the first. The code shares one session across worker threads via `BroadcastChannel` — correct.
- Error codes seen in docs: `AG8001` invalid token, `AG8002` token expired, `AG8003` token missing, `AB8050/AB8051` refresh-token errors.
- Headers the docs show: `X-PrivateKey`, `X-UserType: USER`, `X-SourceID: WEB`, `X-ClientLocalIP`, `X-ClientPublicIP`, `X-MACAddress`, `Authorization`, `Accept`, `Content-Type`. The code sends fixed placeholder IP/MAC values (`192.168.1.1`, `106.193.147.98`, `fe80::1`); that works today, but if Angel starts binding those to the registered app it will break.

### 2.2 Rate limits (verified 2026-12-03 from the live docs bundle at `smartapi.angelone.in/static/js/main.7646d7dc.js`)

| Endpoint | /sec | /min | /hour |
|---|---:|---:|---:|
| `loginByPassword` | 1 | — | — |
| `market/v1/quote` | 10 | 500 | 5,000 |
| `historical/v1/getCandleData` | 2 | 40 | 2,000 |
| `jwt/v1/generateTokens` | 1 | — | 1,000 |
| `order/v1/placeOrder` | 9 | 500 | 1,000 |

- Limits are **per client code**, not per API key or process. The code's comment says the same; its limiter is intentionally below the ceiling (candles paced ~30/min, 2 s apart).
- The historical endpoint commonly answers a burst with HTTP **403 "Access denied because of exceeding access rate"**, not 429. The code treats 403 as rate-limit, starts a shared cooldown, and retries with a deadline — correct.
- Practical full backfill: 1,463 symbols at 30/min ≈ **49 minutes** if nothing throttles; one request per symbol covers the 1,100-day cold window.

### 2.3 Historical candles
- `interval: ONE_DAY`; the project only requests daily.
- Request dates are IST strings `YYYY-MM-DD HH:MM`, 09:15 → 15:30. Correct.
- Max days per request by interval (from the same docs bundle): 1-minute 30, 3-minute 60, 5/10-minute 100, 15/30-minute 200, 1-hour 400, **1-day 2,000**.
- Cold load in code = 1,100 days (~3 years), well inside the 2,000-day cap. `MAX_BARS` = 5,000.
- The provider includes the in-progress day; the code drops today's bar until 15:30 IST (`completedAngelBars`), which is correct and important for indicators.

### 2.4 Instrument master
- URL: `https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json`.
- **GET works** (verified: 38,675,382 bytes, ~15,856 NSE/BSE equity+index records selected). **HEAD returns 404** — do not use HEAD for a health check.
- The code caches it for the IST day and re-downloads once per day. That is ~38.7 MB/day (~1.2 GB/month) of bandwidth for a file that changes rarely. Worth revisiting.
- Tokens are the only reliable identifier; tickers change (Zomato → Eternal, Tata demergers). The code keeps a verified static map for 31 names and uses the master for the rest. Good.

### 2.5 WebSocket (not used)
- SmartStream 2.0 is available; community and forum reports put it at **3 concurrent connections per client code, 1,000 token subscriptions per session**. Not used by this repo. If live quotes ever move from polling to streaming, this is the budget.

### 2.6 Static IP and order rules
- Effective **2026-04-01**, Angel only accepts API **order execution** from a registered primary static IP (NSE retail-algo framework). This repo places no orders, so it is not directly affected.
- A forum moderator also told a read-only dashboard builder (2026-11) that "personal use is permitted" but "at this point it still needs a static IP." Treat data-only static-IP requirements as **ambiguous** and confirm with Angel before deploying off a home IP.

### 2.7 Redistribution
- Angel forum moderator, 2026-11-06: *"Angel One as a broker can provide price feed data to our users (you) but this cannot be further re-distributed by Angel One's end user."*
- Implication: this API is fine for the owner's personal research, but **not** a lawful backbone for a public/multi-user product without a licensed data agreement. The repo's `NOTICE.md` already flags this; the forum quote is stronger evidence.

### 2.8 Observed adjustment behaviour — important
The code labels every Angel series **"Unadjusted NSE daily OHLCV"** (`angelProvider.ts`). The observed data does not behave that way. Checked three known corporate actions in the cached series:

| Symbol | Event | Ex-date | Close before | Close on ex-date | 50%/90% gap? |
|---|---|---|---|---:|---:|---|
| HDFCBANK | 1:1 bonus | 2025-08-26 | 982.05 | 973.40 | none |
| WIPRO | 1:1 bonus | 2024-12-03 | 292.28 | 291.65 | none |
| ANGELONE | 1:10 split | 2026-02-26 | 248.99 | 246.50 | none |

If the series were truly unadjusted, the pre-event closes would be roughly 2× / 2× / 10× higher. They are not. **The provider's current history appears split/bonus-adjusted** (likely not dividend-adjusted). Two consequences:

1. The `adjustment: "Unadjusted …"` provenance string is wrong. That violates the repo's own "no invented data" contract and can mislead a backtest reader.
2. More serious: the cache refresh is **append-only with a 2-trading-day overlap** (`OVERLAP_TRADING_DAYS = 2`, `upsertCandles` only writes returned bars). If Angel retroactively adjusts history on a corporate action and the cache already holds pre-event bars, the overlap gets overwritten but older bars keep the old basis → a fake 50–90% drop spliced into the series. The current DB looks clean because it was cold-loaded recently; the next bonus/split can corrupt it.

**Fix (P0):**
- On every incremental refresh, compare the returned overlap bars with the cached overlap. If any OHLC ratio differs by more than ~0.5%, treat it as a corporate-action re-basing and force a cold re-fetch for that symbol (or store and apply an adjustment factor).
- Add a CI/integration test using HDFCBANK 2025-08-26, WIPRO 2024-12-03 and ANGELONE 2026-02-26: assert no unexplained gap and correct provenance.
- Change the label to `Split/bonus-adjusted by provider; not dividend-adjusted` **after** confirming with Angel. Until then, say `Adjustment unverified` rather than asserting "Unadjusted".

## 3. NSE archives CSV

- URL: `https://nsearchives.nseindia.com/content/indices/ind_nifty50list.csv`.
- Verified: **200 with the project's `User-Agent: Stragy-Public-Research/2.0`**, 3,344 bytes, header `Company Name,Industry,Symbol,Series,ISIN Code`, 50 rows. A plain `curl` without a UA failed (`http=000`) in this sandbox, so the UA is doing real work.
- The parser is strict: exact header, exactly 50 rows, `Series=EQ`, ISIN regex; otherwise it falls back to the bundled catalog and labels membership unverified. Good.
- Caveat already encoded: this is **current** membership, so historical scans have survivorship bias. The CSV carries no effective date.
- Licensing: NSE content is proprietary; public download is not a redistribution licence. Same productization constraint as Angel.

## 4. Yahoo Finance chart

- URL used: `https://query2.finance.yahoo.com/v8/finance/chart/{symbol}?range=3y&interval=1d&includePrePost=false`.
- Only active when `MARKET_PROVIDER=yahoo`; not a fallback in this deployment.
- Verified today: **200 with the project UA** (70,016 bytes for RELIANCE.NS, 3y daily); **429** with a browser UA and **429** with no UA. So it is UA-sensitive and rate-limits aggressively; availability is not contractual.
- Yahoo's API terms prohibit selling, sharing, sublicensing, or deriving income from the API, and prohibit excessive/abusive volume (§1.7.4–1.7.5). **Not usable for a product**, and risky even as a daily fallback.
- The code's own warning already says "Public endpoint availability and redistribution rights are not guaranteed." Keep that.

## 5. OpenCode Go (the other external API)

- Endpoint: `https://opencode.ai/inference/go/openai/v1/chat/completions`; default `hy4-flash-free`; fallback chain `openrouter:openrouter/free,opencode-go:deepseek-v4.1-flash`.
- Measured `/api/ai/parse-strategy` today: **33.7 s** for "RSI below 30 with volume above 20-day average" (external model). Local pattern fallback is ~0.4 s.
- The provider layer enforces its own budget: **30 requests/hour default**, max 600 (`AI_MAX_REQUESTS_PER_HOUR`), 20 s timeout, 1,500 output tokens (8,000 for vision). Good guardrails; document them because a slow parse plus a small hourly budget is the first thing a user will hit.
- This is not market data, but it is the only other outbound key in the stack.

## 6. Cache facts (from the running server)

```
symbols 1463 | bars 1077371 | 2023-11-15 → 2026-12-02 | db 172,945,872 B
hits 8761 | misses 1463 | incrementalFetches 2193 | lastFetchAt 2026-12-03T08:17:13Z
```

- Every symbol has missed at least once (`misses == symbols`); the cache was cold-built.
- `market_status` opens the DB and takes ~1.8 s on first call; subsequent calls are fast.
- `/api/market/dates` took **23.3 s** because it calls `loadMarketSeries(NSE_SYMBOLS[0].id)` before reading dates. It is not exposed by the plugin, but any new calendar tool must not inherit that cost.

## 7. Risk register and fixes

| Priority | Risk | Evidence | Fix |
|---|---|---|---|
| P0 | Corporate-action splice in cache | Provider adjusts history; refresh only rewrites 2-day overlap | Overlap-ratio check → cold re-fetch; corporate-action test |
| P0 | Wrong "Unadjusted" provenance | Three ex-dates show no gap | Verify with Angel; relabel; add adjustment test |
| P1 | Productization on retail feed | Angel moderator: no redistribution; Yahoo TOU: no resale | Personal-use only, or licensed vendor/exchange agreement |
| P1 | Scrip master 38.7 MB/day | GET 200; HEAD 404 | Weekly refresh or ETag/If-Modified-Since (server may not support); keep daily only if needed |
| P2 | Hard-coded client IP/MAC headers | `X-ClientPublicIP` etc. are placeholders | Make configurable; verify with Angel support |
| P2 | NSE CSV is current-only | No effective date | Keep survivorship warning; add point-in-time membership later |
| P2 | Yahoo is UA-sensitive | 200 vs 429 on same URL | Never make it a silent fallback |
| P2 | Free AI parser 30 req/h, 34 s | Code + measured latency | Surface budget in status; keep local parser fallback |

## 8. What I would verify next

1. Ask Angel support (or test) whether historical candles are split/bonus-adjusted and whether dividends are included. The label depends on the answer.
2. Force a cold refresh of one symbol around a known bonus and diff the overlap — prove the splice risk or rule it out.
3. Register/confirm the static-IP requirement for **data-only** use, since the forum answer conflicts with the official order-only circular.
4. Check whether the scrip master supports `If-Modified-Since`/ETag; 38.7 MB/day is unnecessary if it does.
5. Decide the deployment boundary now: personal research (current stack is fine) vs. multi-user product (needs a licensed feed; Angel/Yahoo retail terms do not permit it).

## Sources

- Angel SmartAPI docs (live bundle, retrieved 2026-12-03): rate-limit table, interval max-days, session-validity FAQ, error codes.
- Angel One, "What's Changing in Angel One's SmartAPI Access from April 1, 2026" (updated 2026-03-13): static IP for order execution, 10 OPS.
- SmartAPI Forum, "Use of static api", posts 19387/19392 (2026-11): no redistribution; personal use but static IP.
- NSE archives CSV, fetched 2026-12-03 with project UA.
- Yahoo Developer API Terms of Use (REV 3-2022): no resale/redistribution; rate limits at Yahoo's discretion.
- Repo: `angelClient.ts`, `angelProvider.ts`, `angelSymbols.ts`, `candleStore.ts`, `observedUniverse.ts`, `yahooProvider.ts`, `provider.ts`.
