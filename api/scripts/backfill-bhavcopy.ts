/**
 * Backfill NSE symbols that have no cached daily history from official NSE
 * bhavcopy archives.
 *
 *   npx tsx scripts/backfill-bhavcopy.ts [--sessions 320] [--as-of YYYY-MM-DD] [--force] [--dry-run]
 *
 * Why: Angel One paces historical requests at roughly one symbol every two
 * seconds, so a cold backfill of 600 symbols takes ~20 minutes. One bhavcopy
 * file per session covers the whole exchange, and a year of archives builds a
 * 250-session screening history in about a minute. The rows are labelled
 * NSE_BHAVCOPY and approximately back-adjusted; they are not a substitute for
 * the provider-adjusted Angel history on symbols that already have it.
 */
import dotenv from 'dotenv'

const envFile = process.env.MARKET_ENV_FILE?.trim()
dotenv.config({ path: envFile || undefined, quiet: true })

const { ALL_SYMBOLS, getSymbolByTicker } = await import('../src/server/data/symbols')
const {
  getCandleCoverage, upsertCandles, markCandleFetch, getMarketCacheStats, closeMarketCache,
} = await import('../src/server/data/candleStore')
const { loadBhavcopyWindow, adjustBhavcopySeries, csvRows } = await import('../src/server/data/bhavcopy')
const { lastCompletedSession } = await import('../src/server/data/angelProvider')
const { mkdir, readFile, writeFile } = await import('node:fs/promises')
const path = await import('node:path')

const args = process.argv.slice(2)
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const has = (name: string): boolean => args.includes(name)

const sessions = Math.max(30, Math.min(Number(flag('--sessions') ?? 320) || 320, 400))
const requestedAsOf = flag('--as-of')
if (requestedAsOf && !/^\d{4}-\d{2}-\d{2}$/.test(requestedAsOf)) {
  console.error('--as-of must be YYYY-MM-DD')
  process.exit(2)
}
const force = has('--force')
const dryRun = has('--dry-run')

const nse = ALL_SYMBOLS.filter(symbol => symbol.exchange === 'NSE' && !symbol.ticker.startsWith('^'))
const targets = nse.filter(symbol => {
  if (force) return true
  const coverage = getCandleCoverage(symbol.id)
  return !coverage || coverage.bars < 30
})

console.log(JSON.stringify({
  event: 'bhavcopy_backfill_plan',
  nseSymbols: nse.length,
  targets: targets.length,
  sessions,
  requestedAsOf: requestedAsOf ?? lastCompletedSession().date,
  dryRun,
}, null, 2))

if (dryRun || !targets.length) {
  closeMarketCache()
  process.exit(0)
}

const SYMBOL_CHANGE_URL = 'https://nsearchives.nseindia.com/content/equities/symbolchange.csv'

/** NSE's old→new ticker report; renames otherwise look like dead catalog entries. */
async function loadSymbolChanges(): Promise<Map<string, string>> {
  const cacheFile = path.join('.cache', 'nse', 'symbolchange.csv')
  let text = ''
  try {
    const response = await fetch(SYMBOL_CHANGE_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        Accept: '*/*',
        Referer: 'https://www.nseindia.com/',
      },
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    text = await response.text()
    await mkdir(path.dirname(cacheFile), { recursive: true })
    await writeFile(cacheFile, text)
  } catch {
    try { text = await readFile(cacheFile, 'utf8') } catch { return new Map() }
  }
  const rows = csvRows(text.replace(/^\uFEFF/, ''))
  const header = rows.shift()
  if (!header) return new Map()
  const oldIndex = header.findIndex(name => name.trim().toUpperCase() === 'OLD SYMBOL')
  const newIndex = header.findIndex(name => name.trim().toUpperCase() === 'NEW SYMBOL')
  if (oldIndex < 0 || newIndex < 0) return new Map()
  const map = new Map<string, string>()
  for (const row of rows) {
    const oldTicker = String(row[oldIndex] ?? '').trim().toUpperCase()
    const newTicker = String(row[newIndex] ?? '').trim().toUpperCase()
    if (oldTicker && newTicker && oldTicker !== newTicker) map.set(oldTicker, newTicker)
  }
  return map
}

function resolveAlias(ticker: string, changes: Map<string, string>): string | null {
  let current = ticker.toUpperCase()
  let changed = false
  for (let i = 0; i < 6; i++) {
    const next = changes.get(current)
    if (!next || next === current) break
    current = next
    changed = true
  }
  return changed ? current : null
}

const EQUITY_LIST_URL = 'https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv'

function normalizeCompanyName(value: string): string {
  return value
    .toUpperCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/&/g, ' AND ')
    .replace(/\b(LTD|LIMITED|COMPANY|CO|CORP|CORPORATION)\b/g, ' ')
    .replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Some catalog tickers are not renames but simply the wrong code (HPCL is
 * HINDPETRO, WAAREE is WAAREEENER). Match the company name against NSE's
 * current equity list and accept only an unambiguous exact/containment hit.
 */
async function loadEquityNameIndex(): Promise<Map<string, string[]>> {
  const cacheFile = path.join('.cache', 'nse', 'EQUITY_L.csv')
  let text = ''
  try {
    const response = await fetch(EQUITY_LIST_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        Accept: '*/*',
        Referer: 'https://www.nseindia.com/',
      },
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    text = await response.text()
    await mkdir(path.dirname(cacheFile), { recursive: true })
    await writeFile(cacheFile, text)
  } catch {
    try { text = await readFile(cacheFile, 'utf8') } catch { return new Map() }
  }
  const rows = csvRows(text.replace(/^\uFEFF/, ''))
  const header = rows.shift()
  if (!header) return new Map()
  const symbolIndex = header.findIndex(name => name.trim().toUpperCase() === 'SYMBOL')
  const nameIndex = header.findIndex(name => name.trim().toUpperCase() === 'NAME OF COMPANY')
  if (symbolIndex < 0 || nameIndex < 0) return new Map()
  const byName = new Map<string, string[]>()
  for (const row of rows) {
    const ticker = String(row[symbolIndex] ?? '').trim().toUpperCase()
    const name = normalizeCompanyName(String(row[nameIndex] ?? ''))
    if (!ticker || !name) continue
    const list = byName.get(name) ?? []
    list.push(ticker)
    byName.set(name, list)
  }
  return byName
}

function resolveByName(name: string, byName: Map<string, string[]>): string | null {
  const normalized = normalizeCompanyName(name)
  if (normalized.length < 5) return null
  const exact = byName.get(normalized)
  if (exact?.length === 1) return exact[0]
  if (normalized.length < 10) return null
  const candidates = new Set<string>()
  for (const [candidateName, tickers] of byName) {
    if (candidateName.length < 10) continue
    if (candidateName.includes(normalized) || normalized.includes(candidateName)) {
      for (const ticker of tickers) candidates.add(ticker)
    }
  }
  return candidates.size === 1 ? [...candidates][0] : null
}

const tickerChanges = await loadSymbolChanges()
const equityNames = await loadEquityNameIndex()
const aliasByTicker = new Map<string, string>()
for (const symbol of targets) {
  const rename = resolveAlias(symbol.ticker, tickerChanges)
  const alias = rename ?? resolveByName(symbol.name, equityNames)
  // Never duplicate a catalog id that already exists under the alias; the
  // current ticker is the one that should carry the data.
  if (alias && alias !== symbol.ticker && !getSymbolByTicker(alias)) aliasByTicker.set(symbol.ticker, alias)
}
const tickers = new Set([...targets.map(symbol => symbol.ticker), ...aliasByTicker.values()])
const started = Date.now()
const window = await loadBhavcopyWindow(
  requestedAsOf ?? lastCompletedSession().date,
  sessions,
  { tickers },
)
const asOf = window.dates[window.dates.length - 1]
if (!asOf) {
  console.error(JSON.stringify({ event: 'bhavcopy_backfill_failed', reason: 'No NSE bhavcopy session could be downloaded' }))
  closeMarketCache()
  process.exit(1)
}

const fetchedAt = new Date().toISOString()
let written = 0
let skipped = 0
let bars = 0
let actions = 0
let aliasesUsed = 0
const failures: { ticker: string; message: string }[] = []

for (const symbol of targets) {
  const alias = aliasByTicker.get(symbol.ticker)
  const raw = window.byTicker.get(symbol.ticker) ?? (alias ? window.byTicker.get(alias) : undefined)
  if (!raw || raw.length < 30) {
    skipped++
    continue
  }
  try {
    const adjusted = adjustBhavcopySeries(raw)
    const rows = adjusted.bars.filter(bar => bar.date <= asOf)
    if (rows.length < 30) {
      skipped++
      continue
    }
    upsertCandles(symbol.id, rows, 'NSE_BHAVCOPY', fetchedAt, { replace: true })
    markCandleFetch(symbol.id, 'NSE_BHAVCOPY', asOf, fetchedAt, alias ? 'NSE_ALIAS:' + alias : null)
    written++
    bars += rows.length
    actions += adjusted.actions.length
    if (alias) aliasesUsed++
    if (written % 100 === 0) {
      console.log(JSON.stringify({
        event: 'bhavcopy_backfill_progress',
        written,
        targets: targets.length,
        skipped,
        elapsedSec: Math.round((Date.now() - started) / 1000),
      }))
    }
  } catch (error) {
    failures.push({ ticker: symbol.ticker, message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) })
  }
}

const stats = getMarketCacheStats()
console.log(JSON.stringify({
  event: 'bhavcopy_backfill_finished',
  sessionsAvailable: window.dates.length,
  from: window.dates[0] ?? null,
  asOf,
  elapsedSec: Math.round((Date.now() - started) / 1000),
  targets: targets.length,
  written,
  skipped,
  failed: failures.length,
  firstFailures: failures.slice(0, 5),
  bars,
  aliasesUsed,
  corporateActionsDetected: actions,
  cache: {
    symbols: stats.symbols,
    bars: stats.bars,
    firstDate: stats.firstDate,
    lastDate: stats.lastDate,
    dbMB: Math.round(stats.dbBytes / 1_048_576),
  },
}, null, 2))

closeMarketCache()
if (failures.length) process.exit(1)
