/**
 * Backfill the local candle cache for every stale symbol.
 *
 *   MARKET_ENV_FILE=/path/to/.env npx tsx scripts/refresh-cache.ts
 *
 * Options:
 *   --limit N     refresh at most N stale symbols (good for a test run)
 *   --dry-run     report what is stale without calling the provider
 *   --force       refresh every symbol, not just stale coverage
 *   --strict      exit 1 if any symbol fails (default: exit 0 with a summary)
 *   --allow-fallback  permit Yahoo fallback when Angel fails (off by default:
 *                     the backfill must not count Yahoo bars as Angel cache)
 *
 * Writes go through the same provider/cache path the API uses. Runs are
 * sequential on purpose: the provider rate limiter paces the requests, and an
 * interrupted run is safe to resume because coverage is checked per symbol.
 */
import dotenv from 'dotenv'

const envFile = process.env.MARKET_ENV_FILE?.trim()
dotenv.config({ path: envFile || undefined, quiet: true })

process.env.DATA_MODE ??= 'real'
process.env.MARKET_PROVIDER ??= 'angel'
if (!process.argv.includes('--allow-fallback')) process.env.MARKET_FALLBACK_PROVIDER = 'none'

const { ALL_SYMBOLS } = await import('../src/server/data/symbols')
const { getCandleCoverage, getMarketCacheStats, closeMarketCache } =
  await import('../src/server/data/candleStore')
const { lastCompletedSession } = await import('../src/server/data/angelProvider')
const { getAngelCredentialStatus } = await import('../src/server/data/angelClient')
const { runMarketCacheRefresh } = await import('../src/server/data/marketCacheRefresh')

const args = process.argv.slice(2)
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const has = (name: string): boolean => args.includes(name)

const limit = Number(flag('--limit') ?? Number.POSITIVE_INFINITY)
if (!Number.isFinite(limit) && limit !== Number.POSITIVE_INFINITY) {
  console.error('--limit must be a number')
  process.exit(2)
}
const dryRun = has('--dry-run')
const force = has('--force')
const strict = has('--strict')

if (!dryRun) {
  const credentials = getAngelCredentialStatus()
  if (!credentials.configured) {
    console.error(JSON.stringify({
      event: 'refresh_blocked',
      reason: 'Angel One credentials are not configured. Set MARKET_ENV_FILE or ANGEL_* env vars.',
      credentials,
    }, null, 2))
    process.exit(2)
  }
}

const session = lastCompletedSession()
const stale: { id: number; ticker: string; lastDate: string | null; checkedThrough: string | null }[] = []
const readErrors: { id: number; ticker: string; message: string }[] = []

for (const symbol of ALL_SYMBOLS) {
  try {
    const coverage = getCandleCoverage(symbol.id)
    const checked = coverage?.checkedThrough ?? coverage?.lastDate ?? null
    const fresh = Boolean(coverage && coverage.bars > 0 && checked && checked >= session.date)
    if (force || !fresh) {
      stale.push({
        id: symbol.id,
        ticker: symbol.ticker,
        lastDate: coverage?.lastDate ?? null,
        checkedThrough: coverage?.checkedThrough ?? null,
      })
    }
  } catch (error) {
    readErrors.push({ id: symbol.id, ticker: symbol.ticker, message: error instanceof Error ? error.message : String(error) })
  }
}

const selected = Number.isFinite(limit) ? stale.slice(0, Math.max(0, Math.trunc(limit))) : stale

console.log(JSON.stringify({
  event: 'refresh_plan',
  session: session.date,
  symbols: ALL_SYMBOLS.length,
  stale: stale.length,
  selected: selected.length,
  force,
  dryRun,
  sample: selected.slice(0, 5),
  readErrors: readErrors.length,
}, null, 2))

if (dryRun || !selected.length) {
  console.log(JSON.stringify({ event: 'refresh_done', written: 0, reason: dryRun ? 'dry-run' : 'nothing-stale' }))
  closeMarketCache()
  process.exit(0)
}

const CHUNK = 500
const failures: { symbolId: number; ticker: string; code: string; message: string }[] = []
let succeeded = 0
let processed = 0
let lastLog = 0
const started = Date.now()

for (let offset = 0; offset < selected.length; offset += CHUNK) {
  const chunk = selected.slice(offset, offset + CHUNK).map(symbol => symbol.id)
  const state = await runMarketCacheRefresh(
    { symbolIds: chunk, maxSymbols: CHUNK },
    {},
    {
      onProgress: (progress) => {
        processed = offset + progress.processed
        if (progress.processed - lastLog >= 25) {
          lastLog = progress.processed
          console.log(JSON.stringify({
            event: 'refresh_progress',
            processed,
            total: selected.length,
            succeeded: succeeded + progress.succeeded,
            failed: failures.length + progress.failed,
            elapsedSec: Math.round((Date.now() - started) / 1000),
          }))
        }
      },
    },
  )
  succeeded += state.succeeded
  failures.push(...state.errors)
  processed = offset + state.processed
  if (state.warning) console.warn(JSON.stringify({ event: 'refresh_warning', warning: state.warning }))
  if (state.status !== 'done') {
    console.error(JSON.stringify({ event: 'refresh_chunk_stopped', status: state.status, offset }))
    break
  }
}

const stats = getMarketCacheStats()
const byCode = new Map<string, number>()
for (const failure of failures) byCode.set(failure.code, (byCode.get(failure.code) ?? 0) + 1)

console.log(JSON.stringify({
  event: 'refresh_finished',
  elapsedSec: Math.round((Date.now() - started) / 1000),
  attempted: processed,
  succeeded,
  failed: failures.length,
  failureCodes: Object.fromEntries(byCode),
  firstFailures: failures.slice(0, 10),
  cache: {
    symbols: stats.symbols,
    bars: stats.bars,
    firstDate: stats.firstDate,
    lastDate: stats.lastDate,
    dbMB: Math.round(stats.dbBytes / 1_048_576),
    lastFetchAt: stats.lastFetchAt,
  },
}, null, 2))

closeMarketCache()
if (strict && failures.length) process.exit(1)
