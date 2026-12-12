# Changelog

All notable changes are documented here. This project follows
[Semantic Versioning](https://semver.org/) for the plugin, and the API contract
may change between `0.x` minor versions.

## [0.3.0] — 2026-12-12

Initial public repository.

### Added

- OpenCode plugin with 12 `market_*` tools: status, universes, symbol search,
  strategy templates, local parser, calendar, movers, trends, quotes, series,
  scans and backtests.
- Local Express API with an SQLite daily-candle cache.
- Angel One SmartAPI primary provider, Yahoo public-chart fallback, and NSE
  bhavcopy bulk history.
- Full-market `cacheOnly` + `fullCatalog` + `bhavcopyOverlay` scan path
  (2,051 NSE symbols, roughly 20–25 seconds on a warm cache).
- Ten strategy templates and a deterministic local keyword/pattern parser.
- Scan-to-backtest binding, warm-up-aware indicator loading, and explicit
  `cagrPercent` units.
- Per-series and per-match provenance: source, adjustment basis, freshness,
  provisional flag, observation date and checksum.
- Coverage, staleness and warning summaries; unknown-symbol and invalid-date
  errors return stable 4xx codes.

### Fixed

- Full-catalog scans can no longer silently cover only the default index.
- Stale matches are excluded from a current screen rather than presented as
  current.
- Forced refreshes fail closed unless the broker feed supplies the bars.
- Bhavcopy-backed bars are labelled as such instead of being served as Angel
  data.
- Backtests load pre-start warm-up history instead of truncating indicators.
