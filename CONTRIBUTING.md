# Contributing

Thanks for helping improve `opencode-stragy-market`.

## Ground rules

- **Research only.** Do not add order placement, trade execution, fund transfer,
  portfolio writes, or broker write paths.
- **No secrets or market-data caches.** Never commit `.env`, credentials, the
  SQLite candle database, or downloaded bhavcopy files.
- **Never invent data.** Missing bars, prices, dates or provider evidence must be
  reported as `null`, unavailable, or an explicit error. Do not synthesize a
  plausible value.
- **Keep provenance attached.** A series or scan result must keep its source,
  adjustment basis, observation date, and warnings.
- **Be explicit about coverage.** A partial or stale result must not look like a
  clean full-market result.

## Setup

```bash
git clone https://github.com/AbinashBalaraman/opencode-stragy-market.git
cd opencode-stragy-market

cd api && npm ci && cd ..
cd plugin && npm ci && cd ..
```

The API needs Node.js 22.5+. The plugin needs Node.js 20+.

## Checks

Run both before opening a pull request:

```bash
cd api && npm run typecheck
cd plugin && npm run typecheck
```

If your change touches the HTTP surface, also start the API and run:

```bash
cd api && npm run smoke
```

## Pull requests

- Keep the change focused; separate plugin, API, and documentation work when possible.
- Describe the behavior change and any data assumption behind it.
- For scan or backtest changes, include the exact input and a reproduction.
- Update the relevant README when a tool argument, response field, or limit changes.
- Do not weaken honesty guards (coverage, provenance, staleness, unknown symbols)
  to make a result look cleaner.
