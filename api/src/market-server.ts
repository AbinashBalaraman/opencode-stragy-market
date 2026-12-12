/**
 * stragy-market-api — standalone, read-only Indian market data server.
 *
 * Extracted from the Stragy research engine. It serves the same observed daily
 * bars, universe metadata, movers, rule scans and natural-language strategy
 * drafts over HTTP. There are no order, trade, or user-write routes.
 *
 *   GET  /api/health
 *   GET  /api/v2/market/cache
 *   GET  /api/market/universes
 *   GET  /api/market/symbols?q=RELIANCE
 *   GET  /api/strategy/templates
 *   GET  /api/market/dates
 *   GET  /api/market/calendar
 *   GET  /api/market/trends?universe=NIFTY_50[&date=YYYY-MM-DD]
 *   GET  /api/market/movers?universe=NIFTY_50[&date=YYYY-MM-DD]
 *   GET  /api/market/quote?tickers=RELIANCE,TCS   (live LTP, needs credentials)
 *   GET  /api/market/series?ticker=RELIANCE&limit=500
 *   POST /api/market/scan   (alias: /api/scan)
 *   POST /api/backtest
 *   POST /api/parse-strategy  (local keyword/pattern parser; no model, no key)
 *   POST /api/ai/parse-strategy  (compatibility alias)
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import dotenv from 'dotenv'
import { z } from 'zod'
import type { StrategyAST } from './shared/strategy/types'
import type { MarketSnapshot } from './server/backtest/marketSnapshot'

// Credentials and provider settings stay outside the project: point
// MARKET_ENV_FILE at an existing .env, or keep one beside this package.
const envFile = process.env.MARKET_ENV_FILE?.trim()
dotenv.config({ path: envFile || undefined, quiet: true })

const { parseConfig } = await import('./server/config')
const { ALL_SYMBOLS, UNIVERSE_OPTIONS, getSymbolByTicker, getSymbolById } = await import('./server/data/symbols')
const { loadMarketSeries, getAvailableTradingDates, findNearestTradingDate, MarketDataError } =
  await import('./server/data/realMarketData')
const { calculateMarketMovers } = await import('./server/data/smartApi')
const { getLiveQuotes } = await import('./server/data/liveQuotes')
const { getMarketCacheStats, closeMarketCache, invalidateCoverage, getCandleCoverage } = await import('./server/data/candleStore')
const { forgetMarketSeries } = await import('./server/data/marketSeries')
const { buildMarketSnapshot } = await import('./server/backtest/marketSnapshot')
const { scanUniverseAsync } = await import('./server/backtest/scanner')
const { runBacktest, SimulationInputError } = await import('./server/backtest/engine')
const { validateStrategy } = await import('./shared/strategy/schema')
const { STRATEGY_TEMPLATES } = await import('./shared/strategy/templates')
const { parseStrategyPrompt } = await import('./server/ai/copilot')

const config = parseConfig({
  PORT: '3210',
  DATA_MODE: 'real',
  MARKET_PROVIDER: 'angel',
  QUOTES_PROVIDER: 'angel',
  ...process.env,
})
process.env.DATA_MODE = config.DATA_MODE
process.env.MARKET_PROVIDER = config.MARKET_PROVIDER
process.env.QUOTES_PROVIDER = config.QUOTES_PROVIDER
process.env.MARKET_FALLBACK_PROVIDER = (process.env.MARKET_FALLBACK_PROVIDER ?? '').trim().toLowerCase() || 'yahoo'

/* --------------------------------------------------------------------- auth */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const apiToken = (config.API_ACCESS_TOKEN ?? process.env.MARKET_API_TOKEN ?? '').trim()
if (!LOOPBACK_HOSTS.has(config.HOST) && !apiToken && process.env.MARKET_ALLOW_UNAUTHENTICATED !== '1') {
  throw new Error(
    `Refusing to bind ${config.HOST} without authentication. Set API_ACCESS_TOKEN, or MARKET_ALLOW_UNAUTHENTICATED=1 if a trusted gateway already authenticates callers.`,
  )
}
const tokenDigest = apiToken ? createHash('sha256').update(apiToken).digest() : null
const digest = (value: string) => createHash('sha256').update(value).digest()

/* ------------------------------------------------------------------ helpers */

class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'ApiFailure'
  }
}

const IdSchema = z.coerce.number().int().positive()
const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}, 'Invalid calendar date').optional()
const UniverseSchema = z.string().trim().max(40)

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) {
    throw new ApiFailure(422, 'VALIDATION_FAILED', 'Input validation failed',
      result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })))
  }
  return result.data
}

const UNIVERSE_ALIASES: Record<string, string> = {
  NIFTY50: 'NIFTY_50',
  BANKNIFTY: 'BANK_NIFTY',
  INDICES: 'POPULAR_INDICES',
}

function checkedUniverse(raw: string): string {
  const normalized = UNIVERSE_ALIASES[raw.toUpperCase()] ?? raw.toUpperCase()
  if (!UNIVERSE_OPTIONS.some(universe => universe.id === normalized)) {
    throw new ApiFailure(422, 'UNKNOWN_UNIVERSE', 'Unknown universe.')
  }
  return normalized
}

function executable(raw: unknown): StrategyAST {
  const result = validateStrategy(raw)
  if (!result.success || !result.data) {
    throw new ApiFailure(422, 'INVALID_STRATEGY', 'Strategy is invalid or unsupported', result.errors)
  }
  return result.data
}

/** Snapshot cache mirrors the engine: only complete snapshots are kept long. */
interface SnapshotEntry {
  time: number
  ttl: number
  value: Promise<MarketSnapshot>
}
const snapshots = new Map<string, SnapshotEntry>()

async function snapshotFor(rawUniverse: string, date?: string, cacheOnly = false): Promise<MarketSnapshot> {
  const universe = checkedUniverse(rawUniverse)
  const key = `${universe}:${date ?? 'latest'}:${cacheOnly ? 'cache' : 'live'}`
  const existing = snapshots.get(key)
  if (existing && Date.now() - existing.time < existing.ttl) return existing.value

  const value = buildMarketSnapshot(universe, date, config.DATA_MODE, undefined, { cacheOnly })
  const entry: SnapshotEntry = { time: Date.now(), ttl: 300_000, value }
  snapshots.set(key, entry)
  while (snapshots.size > 5) snapshots.delete(snapshots.keys().next().value!)

  value.then(
    snapshot => {
      const ttl =
        snapshot.status === 'complete'
          ? 300_000
          : snapshot.status === 'partial' && !snapshot.deadline?.truncated
            ? 60_000
            : 0
      const current = snapshots.get(key)
      if (!current || current.value !== value) return
      if (ttl <= 0) snapshots.delete(key)
      else {
        current.time = Date.now()
        current.ttl = ttl
      }
    },
    () => {
      if (snapshots.get(key)?.value === value) snapshots.delete(key)
    },
  )
  return value
}

function marketDataStatus(code: string): number {
  if (code.startsWith('INVALID_') || code.startsWith('UNKNOWN_') || code === 'OUT_OF_COVERAGE') return 422
  if (
    code.startsWith('PROVIDER_') ||
    code === 'MEMBERSHIP_UNAVAILABLE' ||
    code === 'SCAN_BUDGET_EXCEEDED' ||
    code === 'SNAPSHOT_DEADLINE'
  ) {
    return 503
  }
  return 500
}

/* ------------------------------------------------------------------- server */

const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '64kb' }))

// Health stays public so a supervisor can probe liveness. Everything else
// requires the token when one is configured.
app.use((req, res, next) => {
  if (!tokenDigest || req.path === '/api/health') {
    next()
    return
  }
  const authorization = req.get('authorization') ?? ''
  const bearer = authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : ''
  const presented = bearer || (req.get('x-api-key') ?? '').trim()
  const authorized = presented.length > 0 && timingSafeEqual(digest(presented), tokenDigest)
  if (!authorized) {
    res.status(401).json({
      success: false,
      error: {
        code: 'UNAUTHORIZED',
        message: 'Provide Authorization: Bearer <token> or X-API-Key.',
        retryable: false,
      },
    })
    return
  }
  next()
})

const wrap =
  (handler: (req: Request, res: Response) => Promise<unknown> | unknown) =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(next)
  }

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    time: new Date().toISOString(),
    platform: 'Stragy market API',
    apiVersion: '0.2.0',
    mode: config.DATA_MODE,
    marketProvider: config.MARKET_PROVIDER,
    marketFallback: process.env.MARKET_FALLBACK_PROVIDER ?? 'none',
    quoteProvider: config.QUOTES_PROVIDER,
  })
})

app.get('/api/v2/market/cache', wrap(async (_req, res) => {
  const { dbPath: _privatePath, ...stats } = getMarketCacheStats()
  res.json({ stats })
}))

app.get('/api/market/universes', (_req, res) => {
  res.json({ success: true, universes: UNIVERSE_OPTIONS })
})

const SymbolQuery = z.object({
  q: z.string().trim().min(1).max(80),
  limit: z.coerce.number().int().min(1).max(50).default(10),
})

app.get('/api/market/symbols', wrap(async (req, res) => {
  const query = parse(SymbolQuery, req.query)
  const needle = query.q.toUpperCase()
  const rank = (ticker: string) => ticker === needle ? 0 : ticker.startsWith(needle) ? 1 : 2
  const symbols = ALL_SYMBOLS
    .filter(symbol => symbol.ticker.toUpperCase().includes(needle) || symbol.name.toUpperCase().includes(needle))
    .sort((a, b) => rank(a.ticker.toUpperCase()) - rank(b.ticker.toUpperCase()) || a.ticker.localeCompare(b.ticker))
    .slice(0, query.limit)
    .map(symbol => {
      const coverage = getCandleCoverage(symbol.id)
      return {
        id: symbol.id,
        ticker: symbol.ticker,
        name: symbol.name,
        exchange: symbol.exchange,
        sector: symbol.sector,
        indices: symbol.indices ?? [],
        hasData: (coverage?.bars ?? 0) > 0,
        lastCachedDate: coverage?.lastDate ?? null,
        dataSource: coverage?.source ?? null,
      }
    })
  res.json({ success: true, query: query.q, count: symbols.length, symbols })
}))

const QuoteQuery = z.object({
  symbolId: IdSchema.optional(),
  symbolIds: z.string().trim().max(200).optional(),
  tickers: z.string().trim().max(300).optional(),
})

app.get('/api/market/quote', wrap(async (req, res) => {
  const query = parse(QuoteQuery, req.query)
  const ids = [
    ...(query.symbolId ? [query.symbolId] : []),
    ...(query.symbolIds ? query.symbolIds.split(',').map(value => parse(IdSchema, value.trim())) : []),
  ]
  const unknown: { symbolId: number; ticker: string; code: string; message: string }[] = []
  for (const raw of query.tickers?.split(',') ?? []) {
    const ticker = raw.trim().toUpperCase()
    if (!ticker) continue
    const symbol = getSymbolByTicker(ticker)
    if (symbol) ids.push(symbol.id)
    else unknown.push({ symbolId: 0, ticker, code: 'UNKNOWN_SYMBOL', message: `No catalog symbol matches ${ticker}` })
  }
  const unique = [...new Set(ids)]
  if (!unique.length && !unknown.length) {
    throw new ApiFailure(422, 'VALIDATION_FAILED', 'Provide tickers, symbolId or symbolIds.')
  }
  if (unique.length + unknown.length > 10) {
    throw new ApiFailure(422, 'VALIDATION_FAILED', 'At most 10 symbols per quote request.')
  }
  const result = unique.length
    ? await getLiveQuotes(unique)
    : {
        source: 'ANGEL_SMARTAPI' as const,
        available: false,
        delay: 'unknown' as const,
        fetchedAt: new Date().toISOString(),
        cached: false,
        configured: (process.env.QUOTES_PROVIDER ?? 'none') === 'angel',
        quotes: [],
        unavailable: [],
      }
  const unavailable = [...unknown, ...result.unavailable]
  res.json({
    success: true,
    ...result,
    ...(result.quotes.length === 0 && unknown.length
      ? { reason: 'No catalog symbol matched the requested ticker(s).' }
      : {}),
    available: result.quotes.length > 0,
    requested: unique.length + unknown.length,
    quotes: result.quotes,
    unavailable,
    mode: config.DATA_MODE,
    note: 'Live LTP is a broker poll, not a tick stream. Daily bars remain end-of-day.',
  })
}))

const SeriesQuery = z.object({
  symbolId: IdSchema.optional(),
  ticker: z.string().trim().max(40).optional(),
  start: DateSchema,
  end: DateSchema,
  asOf: DateSchema,
  limit: z.coerce.number().int().min(1).max(5000).default(500),
})

app.get('/api/market/series', wrap(async (req, res) => {
  const query = parse(SeriesQuery, req.query)
  const symbol = query.symbolId
    ? getSymbolById(query.symbolId)
    : query.ticker
      ? getSymbolByTicker(query.ticker.toUpperCase())
      : undefined
  if (!symbol) throw new ApiFailure(422, 'UNKNOWN_SYMBOL', 'Provide symbolId or a ticker present in the catalog.')
  const series = await loadMarketSeries(symbol.id, {
    mode: config.DATA_MODE,
    start: query.start,
    end: query.end,
    asOf: query.asOf,
  })
  const truncated = series.bars.length > query.limit
  const bars = truncated ? series.bars.slice(-query.limit) : series.bars
  res.json({
    success: true,
    symbol: {
      id: symbol.id,
      ticker: symbol.ticker,
      name: symbol.name,
      exchange: symbol.exchange,
      sector: symbol.sector,
      indices: symbol.indices ?? [],
    },
    count: bars.length,
    totalBars: series.bars.length,
    truncated,
    limit: query.limit,
    bars,
    provenance: series.provenance,
    mode: config.DATA_MODE,
  })
}))

const BacktestRequest = z.object({
  strategy: z.unknown(),
  initialCapital: z.number().min(100).max(1_000_000_000).optional(),
  start: DateSchema,
  end: DateSchema,
  simulations: z.number().int().min(1).max(500).optional(),
  robustness: z.boolean().optional(),
  includeEquityCurve: z.boolean().optional(),
  includeLedger: z.boolean().optional(),
  includeBars: z.boolean().optional(),
  includeIndicators: z.boolean().optional(),
}).strict()

app.post('/api/backtest', wrap(async (req, res) => {
  const body = parse(BacktestRequest, req.body ?? {})
  const strategy = executable(body.strategy)
  if (strategy.universe.timeframe !== '1D') {
    throw new ApiFailure(422, 'UNSUPPORTED_TIMEFRAME', 'Backtests accept daily strategies only (timeframe "1D").')
  }
  const symbol = getSymbolById(strategy.universe.symbolId)
  // Indicators need warm-up bars before the requested start. Loading only
  // start..end silently changes a 200-day SMA or a 250-day low; load a warm-up
  // window and tell the engine where the simulation actually begins.
  const WARMUP_DAYS = 550
  const warmupStart = body.start
    ? new Date(Date.parse(body.start + 'T00:00:00Z') - WARMUP_DAYS * 86_400_000).toISOString().slice(0, 10)
    : undefined
  const series = await loadMarketSeries(symbol.id, {
    mode: config.DATA_MODE,
    start: warmupStart,
    end: body.end,
  })
  let startIndex = 0
  if (body.start) {
    startIndex = series.bars.findIndex(bar => bar.date >= body.start!)
    if (startIndex < 0) {
      throw new ApiFailure(422, 'OUT_OF_COVERAGE', 'No bars on or after the requested start ' + body.start + '.')
    }
  }
  if (startIndex >= series.bars.length) {
    throw new ApiFailure(422, 'OUT_OF_COVERAGE', 'The requested start is after the last available bar.')
  }
  const rangeWarnings: string[] = []
  if (body.start && series.bars[0]?.date && series.bars[0].date > body.start) {
    rangeWarnings.push('Requested start ' + body.start + ' is before cached history; simulation starts ' + series.bars[0].date + '.')
  }
  if (body.end && series.bars.at(-1)?.date && series.bars.at(-1)!.date < body.end) {
    rangeWarnings.push('Requested end ' + body.end + ' is after the last observed bar; simulation ends ' + series.bars.at(-1)!.date + '.')
  }
  const result = runBacktest(strategy, series.bars, {
    initialCapital: body.initialCapital,
    simulations: body.simulations,
    robustness: body.robustness,
    startIndex,
    endIndex: series.bars.length,
  })
  res.json({
    success: true,
    backtestId: result.backtestId,
    executedAt: result.executedAt,
    symbol: result.symbol,
    strategy: result.strategy,
    range: {
      start: series.bars[startIndex]?.date ?? null,
      end: series.bars.at(-1)?.date ?? null,
      bars: series.bars.length - startIndex,
    },
    metrics: result.metrics ? { ...result.metrics, cagrPercent: result.metrics.cagr } : result.metrics,
    metricsUnits: {
      totalReturnPercent: 'percent over the simulated range',
      cagrPercent: 'percent per year',
      maxDrawdownPercent: 'percent',
      winRate: 'percent of trades',
      alpha: 'percent per year',
      beta: 'decimal ratio',
    },
    costs: result.costs,
    robustness: result.robustness,
    trades: result.trades,
    tradesCount: result.trades.length,
    ...(body.includeLedger ? { ledger: result.ledger?.slice(-200) } : {}),
    reconciliation: result.reconciliation,
    warnings: [...(result.warnings ?? []), ...rangeWarnings],
    provenance: series.provenance,
    manifest: result.manifest,
    ...(body.includeEquityCurve ? { equityCurve: result.equityCurve } : {}),
    ...(body.includeBars ? { bars: result.bars } : {}),
    ...(body.includeIndicators ? { indicatorsData: result.indicatorsData } : {}),
    mode: config.DATA_MODE,
  })
}))

app.get('/api/market/dates', wrap(async (_req, res) => {
  // Read distinct dates straight from the candle table; never spend a provider
  // request just to build a calendar.
  const dates = getAvailableTradingDates(2000)
  res.json({
    success: true,
    count: dates.length,
    dates,
    mode: config.DATA_MODE,
    warning: 'Calendar sessions are not evidence of observed price availability for every symbol.',
  })
}))

app.get('/api/market/calendar', wrap(async (req, res) => {
  const requested = parse(DateSchema, req.query.date)
  const dates = getAvailableTradingDates(2000)
  if (!dates.length) {
    throw new ApiFailure(503, 'CALENDAR_UNAVAILABLE', 'No observed sessions are cached yet; run a scan or refresh the cache first.')
  }
  const resolved = findNearestTradingDate(requested)
  res.json({
    success: true,
    totalSessions: dates.length,
    minDate: dates.at(-1)?.date,
    maxDate: dates[0]?.date,
    latestSessionDate: dates[0]?.date,
    latestSessionLabel: dates[0]?.fullLabel,
    requestedDate: requested ?? dates[0]?.date,
    ...resolved,
    tradingDates: dates,
    mode: config.DATA_MODE,
  })
}))

app.get('/api/market/trends', wrap(async (req, res) => {
  const universe = parse(UniverseSchema, req.query.universe ?? 'NIFTY_50')
  const date = parse(DateSchema, req.query.date)
  const cacheOnly = req.query.cacheOnly === 'true' || req.query.cacheOnly === '1'
  const data = await snapshotFor(universe, date, cacheOnly)
  const latestObserved = getAvailableTradingDates(1)[0]?.date
  res.json({
    success: true,
    ...data,
    count: data.trends.length,
    date: data.trends[0]?.date ?? date,
    formattedDate: data.trends[0]?.formattedDate ?? date,
    requestedDate: date,
    isHistorical: Boolean(date && latestObserved && date < latestObserved),
    mode: config.DATA_MODE,
    cacheOnly,
  })
}))

app.get('/api/market/movers', wrap(async (req, res) => {
  const universe = parse(UniverseSchema, req.query.universe ?? 'NIFTY_50')
  const date = parse(DateSchema, req.query.date)
  const cacheOnly = req.query.cacheOnly === 'true' || req.query.cacheOnly === '1'
  const data = await snapshotFor(universe, date, cacheOnly)
  const latestObserved = getAvailableTradingDates(1)[0]?.date
  res.json({
    success: true,
    ...calculateMarketMovers(data.trends, checkedUniverse(universe), date),
    isHistorical: Boolean(date && latestObserved && date < latestObserved),
    coverage: data.coverage,
    sourceCoverage: data.sourceCoverage,
    observationDates: data.observationDates,
    errors: data.errors,
    provenance: data.provenance,
    requestedDate: date,
    mode: config.DATA_MODE,
    status: data.status,
    statusReason: data.statusReason,
    recommendations: data.recommendations,
    retryable: data.retryable,
    warnings: data.warnings,
    membership: data.membership,
    deadline: data.deadline,
    progress: data.progress,
    cacheOnly,
  })
}))

const ScanRequest = z.object({
  universe: z.string().trim().max(40).default('NIFTY_50'),
  strategyJson: z.unknown().optional(),
  strategy: z.unknown().optional(),
  /** Plain-English rule parsed locally when no strategy object is supplied. */
  query: z.string().min(1).max(4000).optional(),
  limit: z.number().int().min(1).max(100).default(35),
  maxSymbols: z.number().int().min(1).max(2500).optional(),
  symbolOffset: z.number().int().min(0).optional(),
  /** Evaluate only durable cached bars and never contact a provider. */
  cacheOnly: z.boolean().optional(),
  /** Use the full configured catalog instead of the per-universe evaluation cap. */
  fullCatalog: z.boolean().optional(),
  /** Append official NSE bhavcopy sessions to cached bars for a current screen. */
  bhavcopyOverlay: z.boolean().optional(),
  /** Evaluate exactly these catalog symbol ids instead of a universe. */
  symbolIds: z.array(z.number().int().positive()).max(50).optional(),
  /** With symbolIds, discard the completed-session proof and re-load from the provider. */
  refreshSymbols: z.boolean().optional(),
  date: DateSchema,
  asOf: DateSchema,
})

const scan = wrap(async (req, res) => {
  const payload = parse(ScanRequest, req.body ?? {})
  if (payload.symbolIds && payload.symbolIds.length === 0) {
    throw new ApiFailure(422, 'INPUT_REQUIRED', 'symbolIds cannot be empty; omit it to scan the universe.')
  }
  if (payload.refreshSymbols && !payload.symbolIds?.length) {
    throw new ApiFailure(422, 'VALIDATION_FAILED', 'refreshSymbols requires symbolIds; a universe-wide forced refresh is provider-paced and is not a scan option.')
  }
  if (payload.refreshSymbols && payload.cacheOnly) {
    throw new ApiFailure(422, 'VALIDATION_FAILED', 'cacheOnly and refreshSymbols are mutually exclusive.')
  }
  if (payload.refreshSymbols && payload.symbolIds) {
    for (const id of new Set(payload.symbolIds)) {
      invalidateCoverage(id)
      forgetMarketSeries(id)
    }
  }
  let rawStrategy = payload.strategy ?? payload.strategyJson
  if (rawStrategy === undefined && payload.query) {
    const parsed = await parseStrategyPrompt(payload.query)
    const first = parsed.variations?.[0] as { strategy?: unknown } | undefined
    if (!first?.strategy) {
      throw new ApiFailure(422, 'PARSE_FAILED', parsed.assistantMessage || 'The local parser could not turn that rule into a strategy.')
    }
    rawStrategy = first.strategy
  }
  if (rawStrategy === undefined) {
    throw new ApiFailure(422, 'INPUT_REQUIRED', 'Provide a strategy object, strategyJson, or a plain-English query. The API will not silently run a default strategy.')
  }
  const strategy = executable(rawStrategy)
  const strategySymbolId = Number(strategy.universe?.symbolId)
  if (Number.isInteger(strategySymbolId) && strategySymbolId > 0) getSymbolById(strategySymbolId)
  const result = await scanUniverseAsync(strategy, checkedUniverse(payload.universe), {
    asOf: payload.asOf ?? payload.date,
    mode: config.DATA_MODE,
    limit: payload.limit,
    maxSymbols: payload.maxSymbols,
    symbolOffset: payload.symbolOffset,
    cacheOnly: payload.cacheOnly,
    skipUniverseCap: payload.fullCatalog,
    bhavcopyOverlay: payload.bhavcopyOverlay,
    symbolIds: payload.symbolIds,
    requireAngel: payload.refreshSymbols === true,
  })
  // Echo the executable AST so a client can reuse the exact strategy for a
  // backtest, instead of re-drafting it from the same English text.
  res.json({ success: true, strategy, ...result })
})
app.post('/api/scan', scan)
app.post('/api/market/scan', scan)

app.get('/api/strategy/templates', (_req, res) => {
  res.json({
    success: true,
    count: STRATEGY_TEMPLATES.length,
    templates: STRATEGY_TEMPLATES.map(template => ({
      id: template.id,
      name: template.name,
      category: template.category,
      description: template.description,
      suitability: template.suitability,
      expectedWinRate: template.expectedWinRate,
      strategy: template.strategy,
    })),
  })
})

const promptInput = z.object({
  prompt: z.string().min(1).max(4000),
  symbolId: IdSchema.optional(),
})

// Local-only parser: deterministic keyword/pattern lookup, no model or API key.
const parseStrategy = wrap(async (req, res) => {
  const input = parse(promptInput, req.body)
  res.json({ success: true, ...(await parseStrategyPrompt(input.prompt, input.symbolId ?? 1)) })
})
app.post('/api/parse-strategy', parseStrategy)
app.post('/api/ai/parse-strategy', parseStrategy)

app.use((_req, res) => {
  const requestId = randomUUID()
  res.status(404).json({ success: false, error: { code: 'ROUTE_NOT_FOUND', message: 'API route not found.', requestId } })
})

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const requestId = randomUUID()
  if (error instanceof ApiFailure) {
    res.status(error.status).json({
      success: false,
      error: { code: error.code, message: error.message, requestId, retryable: error.status >= 500, details: error.details },
    })
    return
  }
  if (error instanceof MarketDataError) {
    const status = marketDataStatus(error.code)
    res.status(status).json({
      success: false,
      error: { code: error.code, message: error.message, requestId, retryable: status >= 500 },
    })
    return
  }
  if ((error as { code?: string })?.code === 'UNKNOWN_SYMBOL') {
    res.status(422).json({
      success: false,
      error: {
        code: 'UNKNOWN_SYMBOL',
        message: error instanceof Error ? error.message : 'Unknown symbol id.',
        requestId,
        retryable: false,
      },
    })
    return
  }
  if (error instanceof SimulationInputError) {
    res.status(422).json({
      success: false,
      error: { code: error.code, message: error.message, requestId, retryable: false },
    })
    return
  }
  if (error instanceof z.ZodError) {
    res.status(422).json({
      success: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Input validation failed',
        requestId,
        retryable: false,
        details: error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })),
      },
    })
    return
  }
  const bodyStatus = (error as { status?: number }).status
  if (bodyStatus === 400 || bodyStatus === 413) {
    res.status(bodyStatus).json({
      success: false,
      error: {
        code: bodyStatus === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON',
        message: bodyStatus === 413 ? 'Request body exceeds the 64 KB limit.' : 'Request body is not valid JSON.',
        requestId,
        retryable: false,
      },
    })
    return
  }
  console.error(JSON.stringify({ event: 'api_error', requestId, message: error instanceof Error ? error.message : String(error) }))
  res.status(500).json({
    success: false,
    error: { code: 'INTERNAL', message: 'Unexpected server error.', requestId, retryable: false },
  })
})

const server = app.listen(config.PORT, config.HOST, () => {
  console.log(JSON.stringify({
    event: 'market_api_listening',
    url: `http://${config.HOST}:${config.PORT}`,
    mode: config.DATA_MODE,
    marketProvider: config.MARKET_PROVIDER,
    marketFallback: process.env.MARKET_FALLBACK_PROVIDER ?? 'none',
    quoteProvider: config.QUOTES_PROVIDER,
    db: process.env.STRAGY_MARKET_DB ?? '<cwd>/.data/market/candles.db',
  }))
})

server.requestTimeout = 300_000
server.headersTimeout = 65_000
server.keepAliveTimeout = 65_000

let closing = false
function shutdown(signal: string): void {
  if (closing) return
  closing = true
  console.log(JSON.stringify({ event: 'market_api_stopping', signal }))
  server.close(() => {
    try {
      closeMarketCache()
    } finally {
      process.exit(0)
    }
  })
  setTimeout(() => process.exit(1), 5_000).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
