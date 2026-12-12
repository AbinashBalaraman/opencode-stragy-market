# Notice and data provenance

## Code

`stragy-market-api` is extracted from the Stragy research codebase. The copied
files under `src/server/` and `src/shared/` retain their original behaviour and
warnings; `src/market-server.ts` and `scripts/` are new. No open-source licence
is asserted for the extracted code here. Treat it under the same terms as the
source project.

The OpenCode plugin in `plugin/` is a separate,
new client and is marked MIT in its own `package.json`.

## Market data

The candle cache and quote responses are derived from:

- **Angel One SmartAPI** historical and quote endpoints, using the account
  owner's credentials.
- **Yahoo Finance public chart** endpoints when the configured fallback
  provider is used for daily bars.
- **NSE** published Nifty 50 constituent CSV for membership, with a bundled
  fallback catalog.
- **NSE daily bhavcopy archives** for bulk end-of-day screening and for
  backfilling catalog symbols that have no provider history. Bhavcopy rows are
  exchange EOD prices; they are not a provider-adjusted series.

Angel One, Yahoo and NSE terms govern access, display and redistribution of
this data. Nothing in this repository grants a right to redistribute it. Before exposing
the API beyond the account owner's private research, verify:

- your market-data entitlement and any vendor attribution requirements;
- whether delayed/end-of-day data may be shown to each audience;
- whether derived indicators, scans and backtests count as redistributed data.

The repository deliberately does not bundle credentials, and it makes no claim
that the cache is licensed for public redistribution.

## Research only

Nothing here is investment advice. Backtests are single-symbol, long-only,
daily simulations with unverified fee assumptions; scans and movers are
descriptive, not recommendations. There are no order, position, fund-transfer
or portfolio-write paths.

## Strategy drafts

`POST /api/parse-strategy` (alias `/api/ai/parse-strategy`) uses a local
keyword/pattern parser. It does not call an external model, needs no API key,
and returns `method: "local_heuristic"`. Drafts are unverified research inputs,
and the response carries the parser's caveats and the engine's warnings. Review
every draft before using it.

## Price adjustment

Angel One daily bars appear split/bonus-adjusted when checked against known
ex-dates; dividend treatment is unverified. Every series carries an
`adjustment` string and a warning. If an incremental refresh detects a re-based
overlap, the API re-fetches the full history and replaces the cached series
rather than splicing two price bases together.

Bhavcopy-backed history is **approximate**: the backfill rescales earlier bars
when an ex-date shows the split/bonus signature (a large price drop with a
roughly inverse volume jump), using the observed close ratio. That removes most
of the distortion but is not an exchange-certified adjustment factor, and
bhavcopy is not dividend-adjusted. Symbols built this way are labelled
`NSE_BHAVCOPY`; a live provider refresh remains the authoritative confirmation.
