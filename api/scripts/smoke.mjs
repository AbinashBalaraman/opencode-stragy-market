/**
 * End-to-end smoke test for the standalone market API.
 *
 *   node scripts/smoke.mjs [--fixture-only] [baseUrl] [universe]
 *
 * Set MARKET_API_TOKEN (or API_ACCESS_TOKEN) when the server has auth enabled.
 * Prints one compact block per endpoint. Fails (exit 1) if health, cache or
 * universes do not answer with success.
 */
const fixtureOnly = process.argv.includes('--fixture-only')
const args = process.argv.slice(2).filter(arg => arg !== '--fixture-only')
const base = (args[0] ?? process.env.MARKET_API_BASE ?? 'http://127.0.0.1:3210').replace(/\/+$/, '')
const universe = args[1] ?? process.env.MARKET_API_UNIVERSE ?? 'NIFTY_50'
if (fixtureOnly) {
  const url = new URL(base)
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Fixture checks require an explicit HTTP loopback origin.')
  }
}
const token = fixtureOnly ? '' : (process.env.MARKET_API_TOKEN ?? process.env.API_ACCESS_TOKEN ?? '').trim()

const call = async (path, init) => {
  const started = Date.now()
  const response = await fetch(base + path, {
    ...init,
    ...(fixtureOnly ? {redirect: 'error'} : {}),
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
  })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { status: response.status, ms: Date.now() - started, body }
}

const fail = (message) => {
  console.error('FAIL:', message)
  process.exit(1)
}

const health = await call('/api/health')
console.log('health', health.status, health.ms + 'ms', health.body)
if (health.status !== 200) fail('health endpoint')
const demo = health.body?.mode === 'demo'
if (fixtureOnly && (!demo || ['marketProvider','marketFallback','quoteProvider'].some(key => health.body[key] !== 'none'))) {
  fail('fixture checks require DATA_MODE=demo and all market/quote providers set to none')
}

const cache = await call('/api/v2/market/cache')
const stats = cache.body?.stats ?? {}
console.log('cache', cache.status, cache.ms + 'ms', {
  symbols: stats.symbols,
  bars: stats.bars,
  range: `${stats.firstDate} -> ${stats.lastDate}`,
  dbMB: stats.dbBytes ? Math.round(stats.dbBytes / 1_048_576) : null,
})
// Generated demo bars are not observed candles. An empty observed cache is valid here.
if (cache.status !== 200 || !Number.isInteger(stats.symbols) || stats.symbols < 0 ||
    !Number.isInteger(stats.bars) || stats.bars < 0 || (!demo && !stats.symbols)) fail('cache endpoint')

const universes = await call('/api/market/universes')
const ids = (universes.body?.universes ?? []).map(entry => entry.id)
console.log('universes', universes.status, universes.ms + 'ms', ids)
if (!ids.includes(universe)) fail(`universe ${universe} is not listed`)

if (fixtureOnly) {
  // A local research smoke: deliberately never call quotes, refresh, scan, strategy or backtest.
  const symbols = await call('/api/market/symbols?q=RELIANCE&limit=1')
  if (symbols.status !== 200 || symbols.body?.symbols?.[0]?.ticker !== 'RELIANCE') fail('fixture catalog lookup')
  const path = '/api/market/series?ticker=RELIANCE&limit=5'
  const first = await call(path), again = await call(path)
  const valid = response => response.status === 200 && response.body?.mode === 'demo' &&
    response.body.provenance?.source === 'DETERMINISTIC_DEMO_V1' && response.body.bars?.length === 5
  if (!valid(first) || !valid(again) || JSON.stringify(first.body.bars) !== JSON.stringify(again.body.bars)) fail('deterministic fixture series')
  console.log('OK: local demo catalog and five repeatable bars with explicit synthetic provenance.')
  process.exit(0)
}

const movers = await call(`/api/market/movers?universe=${encodeURIComponent(universe)}`)
console.log('movers', movers.status, movers.ms + 'ms', {
  status: movers.body?.status,
  asOf: movers.body?.asOfDate,
  gainers: (movers.body?.topGainers ?? []).slice(0, 3).map(row => `${row.ticker} ${row.changePercent}%`),
  coverage: movers.body?.coverage,
})
if (movers.status !== 200) fail('movers endpoint')

const trends = await call(`/api/market/trends?universe=${encodeURIComponent(universe)}`)
console.log('trends', trends.status, trends.ms + 'ms', {
  count: trends.body?.count,
  mode: trends.body?.mode,
  date: trends.body?.date,
})
if (trends.status !== 200) fail('trends endpoint')

const series = await call('/api/market/series?ticker=RELIANCE&limit=5')
console.log('series', series.status, series.ms + 'ms', {
  ticker: series.body?.symbol?.ticker,
  count: series.body?.count,
  totalBars: series.body?.totalBars,
  last: series.body?.bars?.at(-1)?.date,
})
if (series.status !== 200) fail('series endpoint')

const scan = await call('/api/market/scan', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  // A strategy or query is required; the server no longer runs a silent default.
  body: JSON.stringify({ universe, query: 'RSI below 30', limit: 5, maxSymbols: 10 }),
})
console.log('scan', scan.status, scan.ms + 'ms', {
  status: scan.body?.status,
  scanned: scan.body?.scanned,
  matched: scan.body?.matched,
  warnings: (scan.body?.warnings ?? []).slice(0, 2),
})
if (scan.status !== 200) fail('scan endpoint')

console.log('OK')
