/**
 * opencode-stragy-market — OpenCode V2 server plugin.
 *
 * Research-only Indian market tools backed by the local Stragy market API
 * (default http://127.0.0.1:3210). No orders or trade paths. Reads may extend
 * the local candle cache; refreshSymbols reloads from the provider. Every tool
 * reports the engine's own numbers, dates, coverage and warnings.
 */
import { Plugin } from "@opencode/plugin"

const DEFAULT_BASE_URL = "http://127.0.0.1:3210"
const DEFAULT_TIMEOUT_MS = 240_000
const MAX_ROWS = 10

type MarketConfig = {
  baseUrl: string
  timeoutMs: number
  defaultUniverse: string
  apiToken: string
}

type Json = Record<string, unknown>

class MarketError extends Error {
  code: string
  hint?: string
  details?: unknown
  requestId?: string
  constructor(code: string, message: string, hint?: string, details?: unknown, requestId?: string) {
    super(message)
    this.name = "MarketError"
    this.code = code
    this.hint = hint
    this.details = details
    this.requestId = requestId
  }
}

const round = (value: unknown, digits = 2): number | null => {
  if (value === null || value === undefined || value === "") return null
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) return null
  const factor = 10 ** digits
  return Math.round(n * factor) / factor
}

function normalizeDateInput(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  if (!text) return undefined
  const lower = text.toLowerCase()
  if (lower === "today" || lower === "yesterday") {
    const ist = new Date(Date.now() + 19_800_000)
    if (lower === "yesterday") ist.setUTCDate(ist.getUTCDate() - 1)
    return ist.toISOString().slice(0, 10)
  }
  return text
}

/**
 * Keep the warnings a caller can act on. Repeated engine "Entry skipped"
 * messages are collapsed, and freshness/coverage/risk warnings are placed
 * first instead of being lost to an arbitrary slice.
 */function summarizeWarnings(values: unknown[], limit = 12) {
  const texts = values
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter(Boolean)
  const skipped = texts.filter((text) => text.startsWith("Entry skipped")).length
  const unique = [...new Set(texts.filter((text) => !text.startsWith("Entry skipped")))]
  const priority =
    /stale|observed dates|coverage|partial|deadline|fallback|provisional|bhavcopy|refresh|unavailable|no usable|drawdown circuit|position remains open|conflict|clamp/i
  const ordered = [
    ...unique.filter((text) => priority.test(text)),
    ...unique.filter((text) => !priority.test(text)),
  ]
  if (skipped) ordered.push(`${skipped} entry signal(s) skipped because the allocation/risk budget could not fund a valid quantity`)
  return {
    warnings: ordered.slice(0, limit),
    warningsTotal: unique.length + (skipped ? 1 : 0),
    warningsTruncated: ordered.length > limit,
  }
}

/** AbortSignal that fires on either the caller's stop or a hard timeout. */
function guard(signal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error("market request timed out"))
  }, timeoutMs)
  const relay = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) relay()
    else signal.addEventListener("abort", relay, { once: true })
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", relay)
    },
  }
}

async function requestJson(
  config: MarketConfig,
  path: string,
  init: RequestInit | undefined,
  signal: AbortSignal | undefined,
): Promise<Json> {
  const abort = guard(signal, config.timeoutMs)
  try {
    let response: Response
    try {
      response = await fetch(`${config.baseUrl}${path}`, {
        ...init,
        signal: abort.signal,
        headers: {
          accept: "application/json",
          ...(init?.body ? { "content-type": "application/json" } : {}),
          ...(config.apiToken ? { authorization: `Bearer ${config.apiToken}` } : {}),
          ...(init?.headers ?? {}),
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (abort.timedOut()) {
        throw new MarketError(
          "TIMEOUT",
          `The market engine did not answer within ${Math.round(config.timeoutMs / 1000)}s.`,
          "Try a smaller universe (NIFTY_50) or a single date; ALL can take minutes.",
        )
      }
      throw new MarketError(
        "UNREACHABLE",
        `Cannot reach the market engine at ${config.baseUrl}: ${message}`,
        "Start the Stragy engine or set the plugin option baseUrl.",
      )
    }

    const text = await response.text()
    let body: Json | undefined
    try {
      body = text ? (JSON.parse(text) as Json) : {}
    } catch {
      body = undefined
    }

    if (!response.ok) {
      const detail = (body?.error ?? {}) as Json
      throw new MarketError(
        String(detail.code ?? `HTTP_${response.status}`),
        String(detail.message ?? text.slice(0, 300) ?? `HTTP ${response.status}`),
        detail.retryable === true ? "The engine reports this as retryable." : undefined,
        detail.details,
        typeof detail.requestId === "string" ? detail.requestId : undefined,
      )
    }
    if (body && body.success === false) {
      const detail = (body.error ?? {}) as Json
      throw new MarketError(
        String(detail.code ?? "API_ERROR"),
        String(detail.message ?? "The engine rejected the request."),
        undefined,
        detail.details,
        typeof detail.requestId === "string" ? detail.requestId : undefined,
      )
    }
    return body ?? {}
  } finally {
    abort.dispose()
  }
}

/* ------------------------------------------------------------------ tools */

async function marketStatus(config: MarketConfig, signal?: AbortSignal) {
  const [cache, health] = await Promise.all([
    requestJson(config, "/api/v2/market/cache", undefined, signal),
    requestJson(config, "/api/health", undefined, signal).catch(() => undefined),
  ])
  const stats = ((cache.stats ?? cache) ?? {}) as Json
  const lastDate = typeof stats.lastDate === "string" ? stats.lastDate : null
  const ageDays = lastDate
    ? Math.max(0, Math.floor((Date.now() - Date.parse(`${lastDate}T00:00:00Z`)) / 86_400_000))
    : null
  return {
    engine: config.baseUrl,
    status: health?.status ?? "unknown",
    mode: health?.mode ?? null,
    provider: health?.marketProvider ?? null,
    fallback: health?.marketFallback ?? null,
    quoteProvider: health?.quoteProvider ?? null,
    symbols: stats.symbols ?? null,
    bars: stats.bars ?? null,
    firstDate: stats.firstDate ?? null,
    lastDate,
    ageDays,
    dbMB: typeof stats.dbBytes === "number" ? round(stats.dbBytes / 1_048_576, 1) : null,
    lastFetchAt: stats.lastFetchAt ?? null,
    staleSymbols: stats.staleSymbols ?? null,
    coverageByDate: Array.isArray(stats.coverageByDate) ? stats.coverageByDate : [],
    note:
      typeof stats.staleSymbols === "number" && stats.staleSymbols > 0
        ? `${stats.staleSymbols} symbol(s) are older than the newest cached date; use bhavcopyOverlay or refreshSymbols before claiming full freshness.`
        : ageDays !== null && ageDays > 3
          ? "The cache has not been refreshed recently; treat recent-session claims as stale."
          : undefined,
  }
}

async function marketUniverses(config: MarketConfig, signal?: AbortSignal) {
  const body = await requestJson(config, "/api/market/universes", undefined, signal)
  const universes = Array.isArray(body.universes) ? body.universes : []
  return {
    count: universes.length,
    universes: universes.map((entry) => {
      const u = entry as Json
      return {
        id: u.id,
        label: u.label,
        category: u.category,
        cap: u.evaluatedCap ?? null,
        description: u.description ?? null,
      }
    }),
  }
}

type SymbolOptions = { query: string; limit?: number }

async function marketSymbols(config: MarketConfig, input: SymbolOptions, signal?: AbortSignal) {
  const query = String(input.query ?? "").trim()
  if (!query) {
    throw new MarketError("INPUT_REQUIRED", "Provide query (ticker or name fragment, e.g. RELIANCE).")
  }
  const limit = Math.floor(Math.min(Math.max(Number(input.limit ?? 10), 1), 50))
  const params = new URLSearchParams({ q: query, limit: String(limit) })
  const body = await requestJson(config, `/api/market/symbols?${params.toString()}`, undefined, signal)
  return {
    query: body.query ?? query,
    count: body.count ?? 0,
    symbols: Array.isArray(body.symbols) ? body.symbols : [],
  }
}

type StrategyOptions = { id?: string }

async function marketStrategy(config: MarketConfig, input: StrategyOptions, signal?: AbortSignal) {
  const body = await requestJson(config, "/api/strategy/templates", undefined, signal)
  const templates = Array.isArray(body.templates) ? body.templates : []
  const id = String(input.id ?? "").trim().toLowerCase()
  if (!id) {
    return {
      count: templates.length,
      templates: templates.map((entry) => {
        const t = entry as Json
        return {
          id: t.id ?? null,
          name: t.name ?? null,
          category: t.category ?? null,
          description: t.description ?? null,
          suitability: t.suitability ?? null,
          expectedWinRate: t.expectedWinRate ?? null,
        }
      }),
      note: "Pass an id to get the full strategy AST, then pass that object to market_scan or market_backtest.",
    }
  }
  const found = templates.find((entry) => String((entry as Json).id).toLowerCase() === id)
  if (!found) {
    const ids = templates.map((entry) => String((entry as Json).id)).filter(Boolean)
    throw new MarketError(
      "UNKNOWN_TEMPLATE",
      `No built-in strategy template matches "${id}".`,
      `Available: ${ids.slice(0, 12).join(", ")}`,
    )
  }
  const t = found as Json
  return {
    id: t.id ?? null,
    name: t.name ?? null,
    category: t.category ?? null,
    description: t.description ?? null,
    suitability: t.suitability ?? null,
    expectedWinRate: t.expectedWinRate ?? null,
    strategy: t.strategy ?? null,
  }
}

type ParseOptions = { rule: string; symbolId?: number }

async function marketParse(config: MarketConfig, input: ParseOptions, signal?: AbortSignal) {
  const rule = String(input.rule ?? "").trim()
  if (!rule) {
    throw new MarketError("INPUT_REQUIRED", "Provide the scan rule in plain English.")
  }
  const body = await requestJson(
    config,
    "/api/parse-strategy",
    {
      method: "POST",
      body: JSON.stringify({
        prompt: rule,
        ...(input.symbolId !== undefined ? { symbolId: Math.floor(Number(input.symbolId)) } : {}),
      }),
    },
    signal,
  )
  const variations = Array.isArray(body.variations) ? body.variations : []
  return {
    method: body.method ?? null,
    providerUsed: body.providerUsed ?? null,
    aiConnected: body.aiConnected === true,
    detectedPattern: body.detectedPattern ?? null,
    assistantMessage: body.assistantMessage ?? null,
    warnings: Array.isArray(body.warnings) ? (body.warnings as unknown[]).slice(0, 8) : [],
    variations: variations.map((entry) => {
      const v = entry as Json
      return {
        id: v.id ?? null,
        name: v.name ?? null,
        category: v.category ?? null,
        summary: v.summary ?? null,
        cons: v.cons ?? null,
        strategy: v.strategy ?? null,
        warnings: Array.isArray(v.warnings) ? v.warnings.slice(0, 5) : [],
      }
    }),
  }
}

type CalendarOptions = { date?: string }

async function marketCalendar(config: MarketConfig, input: CalendarOptions, signal?: AbortSignal) {
  const query = new URLSearchParams()
  const date = normalizeDateInput(input.date)
  if (date) query.set("date", date)
  const body = await requestJson(
    config,
    `/api/market/calendar${query.toString() ? `?${query.toString()}` : ""}`,
    undefined,
    signal,
  )
  const dates = Array.isArray(body.tradingDates) ? body.tradingDates : []
  return {
    latestSessionDate: body.latestSessionDate ?? null,
    latestSessionLabel: body.latestSessionLabel ?? null,
    requestedDate: body.requestedDate ?? null,
    resolvedDate: body.resolvedDate ?? null,
    isSnapped: body.isSnapped === true,
    isHistorical: body.isHistorical === true,
    sessionLabel: body.sessionLabel ?? null,
    totalSessions: body.totalSessions ?? dates.length,
    minDate: body.minDate ?? null,
    maxDate: body.maxDate ?? null,
    recentDates: dates.slice(0, 10).map((entry) => (entry as Json).date ?? entry),
    mode: body.mode ?? null,
  }
}

type MoverOptions = { universe?: string; date?: string; rows?: number; cacheOnly?: boolean }

function pickRow(entry: unknown) {
  const r = entry as Json
  return {
    symbolId: r.id ?? r.symbolId ?? null,
    ticker: r.ticker ?? null,
    name: r.name ?? null,
    sector: r.sector ?? null,
    close: r.ltp ?? r.lastClose ?? null,
    changePct: round(r.changePercent),
    volume: r.volume ?? null,
    volumeRatio: round(r.volumeRatio),
    rsi: round(r.rsi, 1),
    trend: r.trendLabel ?? r.trend ?? null,
    signal: r.signalLabel ?? r.signal ?? null,
    score: r.momentumScore ?? null,
    dataBasis: (r.provenance as Json | undefined)?.source ?? null,
    analysisSource: r.dataSource ?? null,
  }
}

function membershipSummary(value: unknown) {
  if (!value || typeof value !== "object") return null
  const m = value as Json
  return {
    basis: m.basis ?? null,
    verified: m.verified === true,
    source: m.source ?? null,
    asOf: m.asOf ?? null,
    warning: Array.isArray(m.warnings) ? m.warnings[0] ?? null : null,
  }
}

async function marketMovers(config: MarketConfig, input: MoverOptions, signal?: AbortSignal) {
  const universe = input.universe || config.defaultUniverse
  const rows = Math.floor(Math.min(Math.max(Number(input.rows ?? 5), 1), MAX_ROWS))
  // BSE/ALL cold snapshots are provider-paced and can take minutes. Default to
  // the local cache for those broad universes; an explicit cacheOnly:false asks
  // for a live rebuild.
  const broad = ["BSE", "ALL"].includes(universe.toUpperCase())
  const cacheOnly = input.cacheOnly === true || (input.cacheOnly !== false && broad)
  const cacheOnlyDefaulted = input.cacheOnly === undefined && cacheOnly
  const query = new URLSearchParams({ universe })
  if (input.date) query.set("date", input.date)
  if (cacheOnly) query.set("cacheOnly", "true")
  const body = await requestJson(config, `/api/market/movers?${query.toString()}`, undefined, signal)

  const bucket = (value: unknown) =>
    Array.isArray(value) ? value.slice(0, rows).map(pickRow) : []
  const warningInfo = summarizeWarnings(Array.isArray(body.warnings) ? body.warnings : [], 10)

  return {
    universe: body.universe ?? universe,
    asOf: body.asOfDate ?? input.date ?? null,
    formattedDate: body.formattedDate ?? null,
    requestedDate: body.requestedDate ?? input.date ?? null,
    isHistorical: body.isHistorical === true,
    mode: body.mode ?? null,
    status: body.status ?? null,
    totalFiltered: body.totalFilteredCount ?? null,
    breadth: body.marketBreadth ?? null,
    sectorHeatmap: Array.isArray(body.sectorHeatmap) ? body.sectorHeatmap : [],
    sectorCount: Array.isArray(body.sectorHeatmap) ? body.sectorHeatmap.length : 0,
    coverage: body.coverage ?? null,
    sourceCoverage: body.sourceCoverage ?? null,
    observationDates: body.observationDates ?? null,
    deadline: body.deadline ?? null,
    cacheOnly: body.cacheOnly === true,
    cacheOnlyDefaulted,
    membership: membershipSummary(body.membership),
    recommendations: Array.isArray(body.recommendations) ? body.recommendations.slice(0, 5) : [],
    errors: Array.isArray(body.errors)
      ? body.errors.slice(0, 5).map((entry) => {
          const e = entry as Json
          return { ticker: e.ticker ?? null, code: e.code ?? null, message: e.message ?? null }
        })
      : [],
    errorsTotal: Array.isArray(body.errors) ? body.errors.length : 0,
    warnings: warningInfo.warnings,
    warningsTotal: warningInfo.warningsTotal,
    warningsTruncated: warningInfo.warningsTruncated,
    gainers: bucket(body.topGainers),
    losers: bucket(body.topLosers),
    volume: bucket(body.volumeShockers),
    nearHigh: bucket(body.nearFiftyTwoWeekHigh),
    nearLow: bucket(body.nearFiftyTwoWeekLow),
  }
}

type TrendOptions = { universe?: string; date?: string; rows?: number; cacheOnly?: boolean }

async function marketTrends(config: MarketConfig, input: TrendOptions, signal?: AbortSignal) {
  const universe = input.universe || config.defaultUniverse
  const rows = Math.floor(Math.min(Math.max(Number(input.rows ?? 8), 1), 50))
  const broad = ["BSE", "ALL"].includes(universe.toUpperCase())
  const cacheOnly = input.cacheOnly === true || (input.cacheOnly !== false && broad)
  const cacheOnlyDefaulted = input.cacheOnly === undefined && cacheOnly
  const query = new URLSearchParams({ universe })
  if (input.date) query.set("date", input.date)
  if (cacheOnly) query.set("cacheOnly", "true")
  const body = await requestJson(
    config,
    `/api/market/trends?${query.toString()}`,
    undefined,
    signal,
  )
  const trends = Array.isArray(body.trends) ? body.trends : []
  const movers = (body.movers ?? {}) as Json
  const counts = (field: string) => {
    const out: Record<string, number> = {}
    for (const entry of trends) {
      const key = String(((entry as Json)[field] ?? "UNKNOWN"))
      out[key] = (out[key] ?? 0) + 1
    }
    return out
  }
  const ranked = [...trends].sort((a, b) => {
    const av = Number((a as Json).momentumScore ?? 0)
    const bv = Number((b as Json).momentumScore ?? 0)
    return bv - av
  })
  const warningInfo = summarizeWarnings(Array.isArray(body.warnings) ? body.warnings : [], 10)
  return {
    universe: body.universe ?? universe,
    asOf: body.date ?? input.date ?? null,
    formattedDate: body.formattedDate ?? null,
    requestedDate: body.requestedDate ?? input.date ?? null,
    isHistorical: body.isHistorical === true,
    mode: body.mode ?? null,
    status: body.status ?? null,
    count: body.count ?? trends.length,
    coverage: body.coverage ?? null,
    sourceCoverage: body.sourceCoverage ?? null,
    observationDates: body.observationDates ?? null,
    deadline: body.deadline ?? null,
    cacheOnly: body.cacheOnly === true,
    cacheOnlyDefaulted,
    breadth: movers.marketBreadth ?? null,
    sectorHeatmap: Array.isArray(movers.sectorHeatmap) ? movers.sectorHeatmap : [],
    sectorCount: Array.isArray(movers.sectorHeatmap) ? movers.sectorHeatmap.length : 0,
    trendCounts: counts("trend"),
    signalCounts: counts("signal"),
    leaders: ranked.slice(0, Math.min(rows, Math.max(1, Math.floor(ranked.length / 2)))).map(pickRow),
    laggards: ranked.slice(-Math.min(rows, Math.max(1, Math.floor(ranked.length / 2)))).reverse().map(pickRow),
    membership: membershipSummary(body.membership),
    errors: Array.isArray(body.errors)
      ? body.errors.slice(0, 8).map((entry) => {
          const e = entry as Json
          return { ticker: e.ticker ?? null, code: e.code ?? null, message: e.message ?? null }
        })
      : [],
    errorsTotal: Array.isArray(body.errors) ? body.errors.length : 0,
    warnings: warningInfo.warnings,
    warningsTotal: warningInfo.warningsTotal,
    warningsTruncated: warningInfo.warningsTruncated,
  }
}

type QuoteOptions = { tickers?: string[]; symbolIds?: number[] }

async function marketQuote(config: MarketConfig, input: QuoteOptions, signal?: AbortSignal) {
  const tickers = (input.tickers ?? [])
    .map((value) => String(value).trim().toUpperCase())
    .filter(Boolean)
  const symbolIds = (input.symbolIds ?? [])
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0)
  if (!tickers.length && !symbolIds.length) {
    throw new MarketError(
      "INPUT_REQUIRED",
      "Provide tickers (e.g. [\"RELIANCE\",\"TCS\"]) or symbolIds.",
    )
  }
  if (tickers.length + symbolIds.length > 10) {
    throw new MarketError("INPUT_TOO_LARGE", "At most 10 symbols per quote request.")
  }

  const query = new URLSearchParams()
  if (tickers.length) query.set("tickers", tickers.join(","))
  if (symbolIds.length) query.set("symbolIds", symbolIds.join(","))
  const body = await requestJson(config, `/api/market/quote?${query.toString()}`, undefined, signal)

  const quotes = (Array.isArray(body.quotes) ? body.quotes : []).map((entry) => {
    const q = entry as Json
    return {
      symbolId: q.symbolId ?? null,
      ticker: q.ticker ?? null,
      ltp: q.ltp ?? null,
      changePct: round(q.changePercent),
      open: q.open ?? null,
      high: q.high ?? null,
      low: q.low ?? null,
      prevClose: q.close ?? null,
      exchangeTimestamp: q.exchangeTimestamp ?? null,
      fetchedAt: q.fetchedAt ?? null,
    }
  })

  return {
    available: body.available === true,
    configured: body.configured === true,
    mode: body.mode ?? null,
    source: body.source ?? null,
    delay: body.delay ?? null,
    fetchedAt: body.fetchedAt ?? null,
    cached: body.cached === true,
    quotes,
    unavailable: (Array.isArray(body.unavailable) ? body.unavailable : []).map((entry) => {
      const u = entry as Json
      return { ticker: u.ticker ?? null, code: u.code ?? null, message: u.message ?? null }
    }),
    reason: body.reason ?? null,
    note: body.note ?? null,
  }
}

type SeriesOptions = {
  ticker?: string
  symbolId?: number
  start?: string
  end?: string
  asOf?: string
  limit?: number
}

async function marketSeries(config: MarketConfig, input: SeriesOptions, signal?: AbortSignal) {
  const ticker = String(input.ticker ?? "").trim().toUpperCase()
  const symbolId = Number(input.symbolId ?? 0)
  if (!ticker && !(Number.isInteger(symbolId) && symbolId > 0)) {
    throw new MarketError("INPUT_REQUIRED", "Provide ticker (e.g. \"RELIANCE\") or symbolId.")
  }
  const limit = Math.floor(Math.min(Math.max(Number(input.limit ?? 250), 1), 2000))
  const query = new URLSearchParams()
  if (ticker) query.set("ticker", ticker)
  if (symbolId > 0) query.set("symbolId", String(symbolId))
  if (input.start) query.set("start", input.start)
  if (input.end) query.set("end", input.end)
  if (input.asOf) query.set("asOf", input.asOf)
  query.set("limit", String(limit))

  const body = await requestJson(config, `/api/market/series?${query.toString()}`, undefined, signal)
  const bars = Array.isArray(body.bars) ? body.bars : []
  const provenance = (body.provenance ?? {}) as Json
  const cache = (provenance.cache ?? {}) as Json
  const warningInfo = summarizeWarnings(Array.isArray(provenance.warnings) ? provenance.warnings : [], 10)
  return {
    symbol: body.symbol ?? null,
    count: body.count ?? bars.length,
    totalBars: body.totalBars ?? bars.length,
    truncated: body.truncated === true,
    limit: body.limit ?? limit,
    note:
      body.truncated === true
        ? `Returned the most recent ${limit} of ${body.totalBars ?? "?"} bars. Raise limit up to 2000 or narrow start/end.`
        : undefined,
    mode: body.mode ?? null,
    source: provenance.source ?? null,
    freshness: provenance.freshness ?? null,
    adjustment: provenance.adjustment ?? null,
    checksum: provenance.checksum ?? null,
    checksumScope: "selected-range-before-limit",
    checksumBars: body.totalBars ?? bars.length,
    requestedRange: provenance.requestedRange ?? null,
    actualRange: provenance.actualRange ?? null,
    coverage: provenance.coverage ?? null,
    calendarVersion: provenance.calendarVersion ?? null,
    providerSymbol: provenance.providerSymbol ?? null,
    providerMarketTime: provenance.providerMarketTime ?? null,
    cache: {
      hit: cache.hit ?? null,
      bars: cache.bars ?? null,
      lastDate: cache.lastDate ?? null,
      lastFetchAt: cache.lastFetchAt ?? null,
    },
    warnings: warningInfo.warnings,
    warningsTotal: warningInfo.warningsTotal,
    warningsTruncated: warningInfo.warningsTruncated,
    bars: bars.map((entry) => {
      const b = entry as Json
      return {
        date: b.date ?? null,
        timestamp: b.timestamp ?? null,
        open: b.open ?? null,
        high: b.high ?? null,
        low: b.low ?? null,
        close: b.close ?? null,
        volume: b.volume ?? null,
      }
    }),
  }
}

type BacktestOptions = {
  strategy?: unknown
  template?: string
  ticker?: string
  symbolId?: number
  initialCapital?: number
  start?: string
  end?: string
  simulations?: number
  robustness?: boolean
  includeEquityCurve?: boolean
  includeLedger?: boolean
}

async function resolveBacktestSymbol(
  config: MarketConfig,
  input: BacktestOptions,
  signal?: AbortSignal,
): Promise<number | null> {
  const explicit = Number(input.symbolId ?? 0)
  const ticker = String(input.ticker ?? "").trim().toUpperCase()
  if (Number.isInteger(explicit) && explicit > 0 && ticker) {
    throw new MarketError(
      "INVALID_OPTION",
      "Provide ticker or symbolId, not both.",
      "They name the same instrument; the API will not guess which one wins.",
    )
  }
  if (Number.isInteger(explicit) && explicit > 0) return explicit
  if (!ticker) return null
  const params = new URLSearchParams({ q: ticker, limit: "5" })
  const body = await requestJson(config, `/api/market/symbols?${params.toString()}`, undefined, signal)
  const symbols = Array.isArray(body.symbols) ? body.symbols : []
  const exact = symbols.find((entry) => String((entry as Json).ticker ?? "").toUpperCase() === ticker)
  if (!exact) {
    const close = symbols
      .slice(0, 5)
      .map((entry) => String((entry as Json).ticker ?? ""))
      .filter(Boolean)
    throw new MarketError(
      "UNKNOWN_SYMBOL",
      `No exact catalog ticker matches ${ticker}.`,
      close.length ? `Close matches: ${close.join(", ")}. Use the exact ticker or a symbolId.` : undefined,
    )
  }
  return Number((exact as Json).id)
}

async function loadStrategyTemplate(
  config: MarketConfig,
  id: string,
  signal?: AbortSignal,
): Promise<Json> {
  const body = await requestJson(config, "/api/strategy/templates", undefined, signal)
  const templates = Array.isArray(body.templates) ? body.templates : []
  const found = templates.find((entry) => String((entry as Json).id).toLowerCase() === id)
  if (!found) {
    const ids = templates.map((entry) => String((entry as Json).id)).filter(Boolean)
    throw new MarketError(
      "UNKNOWN_TEMPLATE",
      `No built-in strategy template matches "${id}".`,
      `Available: ${ids.slice(0, 12).join(", ")}`,
    )
  }
  const strategy = (found as Json).strategy
  if (!strategy || typeof strategy !== "object") {
    throw new MarketError("BAD_TEMPLATE", `Template "${id}" has no usable strategy object.`)
  }
  return strategy as Json
}

async function marketBacktest(config: MarketConfig, input: BacktestOptions, signal?: AbortSignal) {
  if (input.strategy && input.template) {
    throw new MarketError(
      "INVALID_OPTION",
      "Provide either strategy or template, not both.",
      "A template is only used when strategy is omitted.",
    )
  }
  let strategy = input.strategy
  if (!strategy) {
    const template = String(input.template ?? "").trim()
    if (!template) {
      throw new MarketError(
        "INPUT_REQUIRED",
        "Provide a strategy JSON object, or a template id from market_strategy.",
        "Example: { template: \"reliance_supertrend_ema_volume\", ticker: \"RELIANCE\" }",
      )
    }
    strategy = await loadStrategyTemplate(config, template, signal)
  }
  if (typeof strategy === "string") {
    try {
      strategy = JSON.parse(strategy)
    } catch {
      throw new MarketError("BAD_STRATEGY", "strategy must be a JSON object or JSON text.")
    }
  }
  if (!strategy || typeof strategy !== "object") {
    throw new MarketError("BAD_STRATEGY", "strategy must be an object.")
  }

  const symbolId = await resolveBacktestSymbol(config, input, signal)
  if (symbolId) {
    const base = strategy as Json
    const universe = (base.universe ?? {}) as Json
    // A strategy copied from a scan carries the template's legacy instrumentId.
    // Leaving it beside the new symbolId makes the schema reject the mismatch.
    const { instrumentId: _staleInstrument, ...universeRest } = universe
    strategy = {
      ...base,
      universe: { ...universeRest, symbolId, timeframe: universe.timeframe ?? "1D" },
    }
  } else {
    const universe = ((strategy as Json).universe ?? {}) as Json
    if (!Number.isInteger(Number(universe.symbolId)) || Number(universe.symbolId) <= 0) {
      throw new MarketError(
        "INPUT_REQUIRED",
        "The strategy has no universe.symbolId. Provide ticker or symbolId.",
      )
    }
  }

  const body = await requestJson(
    config,
    "/api/backtest",
    {
      method: "POST",
      body: JSON.stringify({
        strategy,
        ...(input.initialCapital !== undefined ? { initialCapital: Number(input.initialCapital) } : {}),
        ...(input.start ? { start: input.start } : {}),
        ...(input.end ? { end: input.end } : {}),
        ...(input.simulations !== undefined ? { simulations: Math.floor(Number(input.simulations)) } : {}),
        ...(input.robustness !== undefined ? { robustness: Boolean(input.robustness) } : {}),
        ...(input.includeEquityCurve !== undefined ? { includeEquityCurve: Boolean(input.includeEquityCurve) } : {}),
        ...(input.includeLedger !== undefined ? { includeLedger: Boolean(input.includeLedger) } : {}),
      }),
    },
    signal,
  )

  const symbol = (body.symbol ?? {}) as Json
  const robustness = (body.robustness ?? {}) as Json
  const monteCarlo = (robustness.monteCarlo ?? {}) as Json
  const split = (robustness.trainTestSplit ?? {}) as Json
  const sensitivity = (robustness.sensitivityHeatmap ?? {}) as Json
  const trades = Array.isArray(body.trades) ? body.trades : []
  const warningInfo = summarizeWarnings(Array.isArray(body.warnings) ? body.warnings : [], 15)
  return {
    backtestId: body.backtestId ?? null,
    executedAt: body.executedAt ?? null,
    symbol: {
      symbolId: symbol.id ?? null,
      ticker: symbol.ticker ?? null,
      name: symbol.name ?? null,
      sector: symbol.sector ?? null,
    },
    range: body.range ?? null,
    mode: body.mode ?? null,
    strategy: body.strategy ?? strategy,
    provenance: body.provenance ?? null,
    reconciliation: body.reconciliation ?? null,
    manifest: body.manifest ?? null,
    ...(input.includeEquityCurve ? { equityCurve: body.equityCurve ?? null } : {}),
    ...(input.includeLedger && Array.isArray(body.ledger) ? { ledger: body.ledger.slice(-50) } : {}),
    metrics: body.metrics ?? null,
    metricsUnits: body.metricsUnits ?? null,
    costs: body.costs ?? null,
    robustness: {
      monteCarlo: {
        status: monteCarlo.status ?? null,
        reason: monteCarlo.reason ?? null,
        method: monteCarlo.method ?? null,
        simulationsCount: monteCarlo.simulationsCount ?? null,
        medianMaxDrawdown: round(monteCarlo.medianMaxDrawdown),
        probDrawdownOver15: round(monteCarlo.probDrawdownOver15),
        probDrawdownOver25: round(monteCarlo.probDrawdownOver25),
        p10TerminalEquity: round(monteCarlo.p10TerminalEquity),
        p50TerminalEquity: round(monteCarlo.p50TerminalEquity),
        p90TerminalEquity: round(monteCarlo.p90TerminalEquity),
      },
      trainTestSplit: {
        status: split.status ?? null,
        method: split.method ?? null,
        splitDate: split.splitDate ?? null,
        cagrDecayRatio: round(split.cagrDecayRatio),
        sharpeDecayRatio: round(split.sharpeDecayRatio),
        overfittingRisk: split.overfittingRisk ?? null,
        reason: split.reason ?? null,
        trainMetrics: split.trainMetrics ?? null,
        testMetrics: split.testMetrics ?? null,
      },
      sensitivity: {
        status: sensitivity.status ?? null,
        metric: sensitivity.metric ?? null,
        param1Name: sensitivity.param1Name ?? null,
        param2Name: sensitivity.param2Name ?? null,
        param1Values: sensitivity.param1Values ?? null,
        param2Values: sensitivity.param2Values ?? null,
        matrix: sensitivity.matrix ?? null,
      },
    },
    tradesCount: body.tradesCount ?? trades.length,
    recentTrades: trades.slice(-20).map((entry) => {
      const t = entry as Json
      return {
        entryDate: t.entryDate ?? null,
        exitDate: t.exitDate ?? null,
        entryPrice: t.entryPrice ?? null,
        exitPrice: t.exitPrice ?? null,
        quantity: t.quantity ?? null,
        pnl: round(t.pnl),
        netPnl: round(t.netPnl),
        pnlPercent: round(t.pnlPercent),
        costs: round(t.costs),
        holdingDays: t.holdingDays ?? null,
        exitReason: t.exitReason ?? null,
      }
    }),
    warnings: warningInfo.warnings,
    warningsTotal: warningInfo.warningsTotal,
    warningsTruncated: warningInfo.warningsTruncated,
    note:
      "Research simulation only: single-symbol, long-only daily bars, no orders. recentTrades is capped at the last 20; metrics, costs, robustness and provenance come from the engine. equityCurve and ledger are returned only when requested.",
  }
}

type ScanOptions = {
  query?: string
  strategy?: unknown
  universe?: string
  date?: string
  symbolId?: number
  symbolOffset?: number
  limit?: number
  maxSymbols?: number
  cacheOnly?: boolean
  fullCatalog?: boolean
  bhavcopyOverlay?: boolean
  symbolIds?: number[]
  refreshSymbols?: boolean
}

type Progress = (status: string) => Promise<void> | void

async function marketScan(
  config: MarketConfig,
  input: ScanOptions,
  signal?: AbortSignal,
  progress?: Progress,
) {
  const universe = input.universe || config.defaultUniverse
  const limit = Math.floor(Math.min(Math.max(Number(input.limit ?? 10), 1), 100))
  const cacheOnly = input.cacheOnly === true
  const fullCatalog = input.fullCatalog === true
  const bhavcopyOverlay = input.bhavcopyOverlay === true
  const symbolIds = Array.isArray(input.symbolIds)
    ? input.symbolIds
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)
        .slice(0, 50)
    : []
  if (Array.isArray(input.symbolIds) && symbolIds.length === 0) {
    throw new MarketError(
      "INPUT_REQUIRED",
      "symbolIds cannot be empty; omit it to scan a universe.",
      "A shortlist that filtered down to zero must not silently become a universe scan.",
    )
  }
  const refreshSymbols = input.refreshSymbols === true && symbolIds.length > 0
  if (input.refreshSymbols && !symbolIds.length) {
    throw new MarketError(
      "INPUT_REQUIRED",
      "refreshSymbols requires symbolIds.",
      "Pass the shortlist ids to re-check, or omit refreshSymbols.",
    )
  }
  if (fullCatalog && !["NSE", "ALL"].includes(universe.toUpperCase())) {
    throw new MarketError(
      "INVALID_OPTION",
      `fullCatalog only expands the NSE or ALL universe; ${universe} has its own fixed pool.`,
      "Use universe: \"NSE\" (2,051 names) or \"ALL\" (NSE + BSE catalog) for a full-market sweep.",
    )
  }
  if (fullCatalog && !cacheOnly) {
    throw new MarketError(
      "SLOW_SCAN",
      "A full-catalog live scan is provider-paced at roughly two seconds per symbol (about an hour for NSE).",
      "Add cacheOnly: true (with bhavcopyOverlay: true for a current screen), or scan a smaller universe.",
    )
  }
  if (bhavcopyOverlay && !cacheOnly) {
    throw new MarketError(
      "INVALID_OPTION",
      "bhavcopyOverlay only applies to a cacheOnly scan.",
      "Set cacheOnly: true as well.",
    )
  }
  if (cacheOnly && refreshSymbols) {
    throw new MarketError(
      "INVALID_OPTION",
      "cacheOnly and refreshSymbols are mutually exclusive.",
      "Drop cacheOnly to force a live provider reload, or drop refreshSymbols to stay on cached bars.",
    )
  }
  if (refreshSymbols && symbolIds.length > 20) {
    throw new MarketError(
      "INPUT_TOO_LARGE",
      "A forced live refresh is provider-paced; at most 20 symbols per call.",
      "Split the shortlist into batches of 20, or use cacheOnly for the wider sweep.",
    )
  }
  // A cache-only sweep is local reads, so the old 200-symbol provider budget
  // does not apply. A live scan keeps the bounded default.
  const symbolCeiling = cacheOnly || fullCatalog ? 2500 : 200
  const maxSymbols = Math.floor(Math.min(Math.max(Number(input.maxSymbols ?? (cacheOnly ? 2500 : 50)), 1), symbolCeiling))
  const symbolOffset = Math.floor(Math.min(Math.max(Number(input.symbolOffset ?? 0), 0), 2500))

  let strategy = input.strategy
  let interpretation: Json | null = null

  if (!strategy) {
    const query = String(input.query ?? "").trim()
    if (!query) {
      throw new MarketError(
        "INPUT_REQUIRED",
        "Provide either query (plain English) or strategy (a strategy JSON object).",
      )
    }
    await progress?.("Matching the rule with the local pattern parser")
    const parsed = await requestJson(
      config,
      "/api/parse-strategy",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: query,
          ...(input.symbolId !== undefined ? { symbolId: Math.floor(Number(input.symbolId)) } : {}),
        }),
      },
      signal,
    )
    const variations = Array.isArray(parsed.variations) ? parsed.variations : []
    const first = (variations[0] ?? {}) as Json
    if (!first.strategy) {
      throw new MarketError(
        "PARSE_FAILED",
        String(parsed.assistantMessage ?? "The local parser could not turn that rule into a strategy."),
      )
    }
    strategy = first.strategy
    interpretation = {
      name: first.name ?? null,
      summary: first.summary ?? null,
      caveat: first.cons ?? null,
      method: parsed.method ?? null,
      providerUsed: parsed.providerUsed ?? null,
      aiConnected: parsed.aiConnected === true,
      warnings: Array.isArray(first.warnings) ? first.warnings : [],
    }
  }

  if (typeof strategy === "string") {
    try {
      strategy = JSON.parse(strategy)
    } catch {
      throw new MarketError("BAD_STRATEGY", "strategy must be a JSON object or JSON text.")
    }
  }

  await progress?.(
    symbolIds.length
      ? `Evaluating ${symbolIds.length} selected symbol(s)`
      : cacheOnly
        ? `Scanning ${universe} from the local candle cache (up to ${maxSymbols} symbols)`
        : `Scanning ${universe} (up to ${maxSymbols} symbols)`,
  )
  const body = {
    strategy,
    universe,
    limit,
    maxSymbols,
    ...(symbolIds.length ? { symbolIds } : {}),
    ...(symbolOffset > 0 ? { symbolOffset } : {}),
    ...(cacheOnly ? { cacheOnly } : {}),
    ...(fullCatalog ? { fullCatalog } : {}),
    ...(bhavcopyOverlay ? { bhavcopyOverlay } : {}),
    ...(refreshSymbols ? { refreshSymbols } : {}),
    ...(input.date ? { asOf: input.date } : {}),
  }
  const result = await requestJson(
    config,
    "/api/market/scan",
    { method: "POST", body: JSON.stringify(body) },
    signal,
  )

  const matches = Array.isArray(result.matches) ? result.matches : []
  const near = Array.isArray(result.nearMatches) ? result.nearMatches : []
  const observationDates = result.observationDates
  const observationLatest =
    Array.isArray(observationDates)
      ? observationDates.at(-1)
      : observationDates && typeof observationDates === "object"
        ? (observationDates as Json).latest
        : null
  const lastObserved = typeof observationLatest === "string" ? observationLatest : null
  const firstMatch = (matches[0] ?? {}) as Json
  const apiErrors = Array.isArray(result.errors) ? result.errors : []
  const warningInfo = summarizeWarnings(
    [...((interpretation?.warnings as unknown[]) ?? []), ...(Array.isArray(result.warnings) ? result.warnings : [])],
    12,
  )
  const provisionalMatches = matches.filter((entry) =>
    ["NSE_BHAVCOPY", "NSE_BHAVCOPY_OVERLAY"].includes(
      String(((entry as Json).provenance as Json | undefined)?.source ?? ""),
    ),
  ).length
  const executedStrategy = ((result.strategy ?? strategy) ?? {}) as Json
  const bindId = Number(firstMatch.symbolId ?? 0)
  let boundStrategy = executedStrategy
  if (bindId > 0) {
    const universeNode = (executedStrategy.universe ?? {}) as Json
    const { instrumentId: _staleInstrument, ...universeRest } = universeNode
    boundStrategy = { ...executedStrategy, universe: { ...universeRest, symbolId: bindId, timeframe: universeNode.timeframe ?? "1D" } }
  }
  const strategyUniverse = bindId > 0
    ? { mode: "first-match", symbolId: bindId, ticker: firstMatch.ticker ?? null }
    : { mode: "template-default", symbolId: (executedStrategy.universe as Json | undefined)?.symbolId ?? null }

  return {
    universe: result.universe ?? universe,
    asOf: lastObserved ?? (firstMatch.lastDate as string | undefined) ?? input.date ?? null,
    scannedAt: result.scannedAt ?? null,
    mode: result.mode ?? null,
    dataSource: result.dataSource ?? null,
    symbolOffset: result.symbolOffset ?? symbolOffset,
    scanned: result.scanned ?? null,
    requested: result.requested ?? null,
    matched: result.matched ?? matches.length,
    succeeded: result.succeeded ?? null,
    failed: result.failed ?? null,
    unavailable: result.unavailable ?? null,
    sourceCoverage: result.sourceCoverage ?? null,
    observationDates: result.observationDates ?? null,
    status: result.status ?? null,
    errors: apiErrors.slice(0, 8).map((entry) => {
      const e = entry as Json
      return { ticker: e.ticker ?? null, code: e.code ?? null, message: e.message ?? null }
    }),
    errorsTotal: apiErrors.length,
    warnings: warningInfo.warnings,
    warningsTotal: warningInfo.warningsTotal,
    warningsTruncated: warningInfo.warningsTruncated,
    matchesTotal: result.matched ?? matches.length,
    matchesShown: Math.min(limit, matches.length),
    provisionalMatches,
    nearMatchCount: near.length,
    interpretation,
    // The API echoes the executable AST. Return it so the caller can hand the
    // exact same strategy to market_backtest without re-drafting it.
    strategy: boundStrategy,
    strategyUniverse,
    backtestNote: bindId > 0
      ? "The echoed strategy targets the first match. Pass ticker or symbolId to market_backtest to choose a different match."
      : "No match was found, so the echoed strategy keeps its template-default universe; pass ticker or symbolId to market_backtest.",
    matches: matches.slice(0, limit).map((entry) => {
      const m = entry as Json
      return {
        symbolId: m.symbolId ?? null,
        ticker: m.ticker ?? null,
        name: m.name ?? null,
        sector: m.sector ?? null,
        date: m.lastDate ?? null,
        close: m.lastClose ?? null,
        changePct: round(m.changePercent),
        score: m.score ?? null,
        source: (m.provenance as Json | undefined)?.source ?? null,
        adjustment: (m.provenance as Json | undefined)?.adjustment ?? null,
        freshness: (m.provenance as Json | undefined)?.freshness ?? null,
        provisional: ["NSE_BHAVCOPY", "NSE_BHAVCOPY_OVERLAY"].includes(
          String((m.provenance as Json | undefined)?.source ?? ""),
        ),
        rules: Array.isArray(m.matchedRules)
          ? m.matchedRules.map((rule) => (rule as Json).rule ?? null)
          : [],
      }
    }),
    nearMatches: near.slice(0, 3).map((entry) => {
      const m = entry as Json
      return {
        ticker: m.ticker ?? null,
        source: (m.provenance as Json | undefined)?.source ?? null,
        failedRules: Array.isArray(m.unmatchedRules)
          ? m.unmatchedRules.map((rule) => (rule as Json).rule ?? null)
          : [],
      }
    }),
  }
}

/* --------------------------------------------------------------- plugin */

function failure(error: unknown) {
  const known =
    error instanceof MarketError
      ? error
      : new MarketError("INTERNAL", error instanceof Error ? error.message : String(error))
  return {
    content: JSON.stringify(
      { ok: false, error: { code: known.code, message: known.message, hint: known.hint, details: known.details, requestId: known.requestId } },
      null,
      2,
    ),
  }
}

const OK = (value: unknown) => ({ content: JSON.stringify(value, null, 2) })

export default Plugin.define({
  id: "stragy.market",
  async setup(ctx) {
    const config: MarketConfig = {
      baseUrl: String(ctx.options.baseUrl ?? process.env.STRAGY_MARKET_API ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
      timeoutMs: Number(ctx.options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      defaultUniverse: String(ctx.options.defaultUniverse ?? "NIFTY_50"),
      apiToken: String(ctx.options.apiToken ?? process.env.STRAGY_MARKET_TOKEN ?? "").trim(),
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "market",
        description:
          "Indian market research through the local Stragy engine: status, universes, symbol search, strategy templates, calendar, movers, trends, broker-polled quotes, daily bars, scans and backtests. Research only: no orders or trades. cacheOnly scans are deterministic and local; live scans and quotes depend on providers. refreshSymbols is a cache write. Results that have asOf, mode or warnings carry them — report them, never invent a missing number. No LLM key is required.",
      })

      editor.add({
        name: "status",
        description:
          "Check the Stragy market engine: cache coverage, bar count, first/last observed date, freshness, data mode, and the primary/fallback market-data providers. Call this first when a user asks about data or before a large scan.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "market", codemode: true },
        execute: async (_input, context) => {
          try {
            return OK(await marketStatus(config, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "universes",
        description:
          "List valid scan universes and their evaluated-symbol caps (e.g. NIFTY_50, NSE, ALL). Use these IDs in movers and scan.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "market", codemode: true },
        execute: async (_input, context) => {
          try {
            return OK(await marketUniverses(config, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "symbols",
        description:
          "Search the catalog by ticker or name fragment and return symbol ids. Use before market_backtest when you only have a ticker, or to disambiguate similar names.",
        input: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Ticker or name fragment, e.g. RELIANCE or Reliance Industries.",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 50,
              description: "Maximum matches to return (default 10).",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(await marketSymbols(config, input as SymbolOptions, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "strategy",
        description:
          "List built-in strategy templates, or pass an id to get its metadata plus the full `strategy` AST. Pass the `.strategy` object (not the wrapper) to market_scan or market_backtest. No LLM or API key is involved.",
        input: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "Template id from the list. Omit to list all templates with metadata.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(await marketStrategy(config, input as StrategyOptions, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "parse",
        description:
          "Deterministic local keyword/pattern parser: turns a rule like 'RSI below 30' into candidate StrategyASTs. No LLM, no API key, no network. Prefer market_strategy + an explicit strategy; use this only when you want the built-in pattern lookup.",
        input: {
          type: "object",
          properties: {
            rule: {
              type: "string",
              description: "Plain-English rule, e.g. 'RSI below 30 with volume above the 20-day average'.",
            },
            symbolId: {
              type: "integer",
              minimum: 1,
              description: "Catalog symbol id to use as the draft's universe. Use market_symbols to resolve a ticker.",
            },
          },
          required: ["rule"],
          additionalProperties: false,
        },
        freeform: { type: "text" },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(await marketParse(config, input as ParseOptions, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "calendar",
        description:
          "Resolve a date to the nearest observed NSE session and show the latest session. Use when a user says 'today', 'yesterday', or names a weekend/holiday.",
        input: {
          type: "object",
          properties: {
            date: {
              type: "string",
              description: "Optional ISO date (YYYY-MM-DD). Omit for the latest observed session.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(await marketCalendar(config, input as CalendarOptions, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "movers",
        description:
          "Top gainers, losers, volume shockers and 52-week extremes for one universe, as of the latest observed session or a chosen date. Returns compact rows plus breadth, sector heatmap and coverage. Use cacheOnly for an instant snapshot from local bars when the universe is BSE/ALL and a provider-paced cold load would be slow.",
        input: {
          type: "object",
          properties: {
            universe: {
              type: "string",
              description: "Universe ID from market_universes. Default NIFTY_50. Avoid ALL unless the user accepts a slow call.",
            },
            date: {
              type: "string",
              description: "Optional ISO trading date (YYYY-MM-DD). Defaults to the latest observed session.",
            },
            rows: {
              type: "integer",
              minimum: 1,
              maximum: MAX_ROWS,
              description: `Rows per bucket (default 5, max ${MAX_ROWS}).`,
            },
            cacheOnly: {
              type: "boolean",
              description: "Evaluate only local cached bars; never contact a provider. Instant, but symbols with no cache are reported unavailable.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(
              await marketMovers(config, input as MoverOptions, context.signal),
            )
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "trends",
        description:
          "Full trend snapshot for one universe: market breadth, sector heatmap, trend/signal counts, and momentum leaders and laggards. Use it after market_movers when the question is about the market or a sector, not one stock. cacheOnly gives an instant local-cache snapshot.",
        input: {
          type: "object",
          properties: {
            universe: {
              type: "string",
              description: "Universe ID from market_universes. Default NIFTY_50.",
            },
            date: {
              type: "string",
              description: "Optional ISO trading date (YYYY-MM-DD).",
            },
            rows: {
              type: "integer",
              minimum: 1,
              maximum: 50,
              description: "Leaders and laggards per side (default 8).",
            },
            cacheOnly: {
              type: "boolean",
              description: "Evaluate only local cached bars; never contact a provider. Instant, but symbols with no cache are reported unavailable.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(await marketTrends(config, input as TrendOptions, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "quote",
        description:
          "Broker-polled live last-traded price for up to 10 NSE/BSE symbols, by ticker or catalog symbol id. Requires Angel One credentials on the engine. Returns available:false with a reason when no quote was obtained; daily bars stay end-of-day.",
        input: {
          type: "object",
          properties: {
            tickers: {
              type: "array",
              items: { type: "string" },
              maxItems: 10,
              description: "NSE/BSE tickers, e.g. [\"RELIANCE\",\"TCS\"].",
            },
            symbolIds: {
              type: "array",
              items: { type: "integer", minimum: 1 },
              maxItems: 10,
              description: "Catalog symbol ids from movers or scan results.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(await marketQuote(config, input as QuoteOptions, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "series",
        description:
          "Daily OHLCV bars for one symbol, optionally bounded by start/end/asOf dates. Returns the most recent bars up to limit (default 250, max 2000) plus provenance, adjustment basis, checksum and cache evidence. Use ticker or symbolId.",
        input: {
          type: "object",
          properties: {
            ticker: { type: "string", description: "NSE/BSE ticker, e.g. RELIANCE." },
            symbolId: { type: "integer", minimum: 1, description: "Catalog symbol id." },
            start: { type: "string", description: "ISO start date (YYYY-MM-DD), inclusive." },
            end: { type: "string", description: "ISO end date (YYYY-MM-DD), inclusive." },
            asOf: { type: "string", description: "ISO cutoff date; defaults to the latest observed session." },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 2000,
              description: "Rows to return from the end of the range (default 250).",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(await marketSeries(config, input as SeriesOptions, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "backtest",
        description:
          "Run the engine's single-symbol daily backtest. Provide either a strategy object (from market_scan/market_strategy) or a template id, plus ticker/symbolId to choose the instrument. Research only: no orders, no capital movement. Returns metrics, costs, robustness, the resolved strategy and provenance.",
        input: {
          type: "object",
          properties: {
            strategy: {
              anyOf: [{ type: "object", additionalProperties: true }, { type: "string" }],
              description: "Strategy JSON or JSON text (from market_scan, market_parse or market_strategy). Daily timeframe only.",
            },
            template: {
              type: "string",
              description: "Built-in template id from market_strategy; used when strategy is omitted.",
            },
            ticker: {
              type: "string",
              description: "NSE/BSE ticker to backtest, e.g. RELIANCE. Overrides the strategy's universe.",
            },
            symbolId: {
              type: "integer",
              minimum: 1,
              description: "Catalog symbol id. Overrides the strategy's universe.",
            },
            initialCapital: {
              type: "number",
              minimum: 100,
              maximum: 1000000000,
              description: "Starting capital in INR (default 100000).",
            },
            start: { type: "string", description: "ISO start date (YYYY-MM-DD)." },
            end: { type: "string", description: "ISO end date (YYYY-MM-DD)." },
            simulations: {
              type: "integer",
              minimum: 1,
              maximum: 500,
              description: "Monte Carlo simulations for the robustness suite (default 100).",
            },
            robustness: {
              type: "boolean",
              description: "Include the robustness suite (default true).",
            },
            includeEquityCurve: {
              type: "boolean",
              description: "Return the full equity curve (larger response). Default false.",
            },
            includeLedger: {
              type: "boolean",
              description: "Return the last 50 ledger entries (larger response). Default false.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(await marketBacktest(config, input as BacktestOptions, context.signal))
          } catch (error) {
            return failure(error)
          }
        },
      })

      editor.add({
        name: "scan",
        description:
          "Scan a universe for a rule. Prefer passing a strategy object from market_strategy, market_parse or a previous market_scan; that is deterministic and fast. A query uses the local keyword/pattern parser (no LLM, no API key, no network), not a model. For a fast full-market sweep use universe:\"NSE\" (or \"ALL\") with cacheOnly + fullCatalog + bhavcopyOverlay, then re-check the shortlist with symbolIds. Read-only: no orders, no trades.",
        input: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Plain-English rule for the local pattern parser. Ignored when strategy is supplied.",
            },
            strategy: {
              anyOf: [{ type: "object", additionalProperties: true }, { type: "string" }],
              description: "Strategy JSON or JSON text from market_strategy/market_parse. Preferred; skips the parser.",
            },
            universe: {
              type: "string",
              description: "Universe ID from market_universes. Default NIFTY_50.",
            },
            date: {
              type: "string",
              description: "Optional ISO trading date (YYYY-MM-DD).",
            },
            symbolId: {
              type: "integer",
              minimum: 1,
              description: "Catalog symbol id used only when the local parser drafts the strategy.",
            },
            symbolOffset: {
              type: "integer",
              minimum: 0,
              maximum: 2500,
              description: "Pagination offset into the universe, for scans beyond maxSymbols.",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 100,
              description: "Maximum matches to return (default 10).",
            },
            maxSymbols: {
              type: "integer",
              minimum: 1,
              maximum: 2500,
              description:
                "Symbol budget. Defaults to 50 for a live scan and 2500 for cacheOnly; live scans above 200 are provider-paced and slow.",
            },
            cacheOnly: {
              type: "boolean",
              description:
                "Evaluate only the durable local candle cache; never contact a provider. This is the fast way to sweep the whole catalog. Symbols with no cached bars are reported unavailable.",
            },
            fullCatalog: {
              type: "boolean",
              description:
                "Expand the NSE or ALL universe to the entire configured catalog instead of its 200-symbol cap. It does not expand NIFTY_50 or other fixed index pools.",
            },
            bhavcopyOverlay: {
              type: "boolean",
              description:
                "With cacheOnly, append official NSE bhavcopy sessions to the cached history so the sweep is current without an hour of provider requests. Provisional: confirm candidates with a live refresh.",
            },
            symbolIds: {
              type: "array",
              items: { type: "integer", minimum: 1 },
              maxItems: 50,
              description:
                "Evaluate exactly these catalog ids instead of a universe. Use it to re-check a shortlist after refreshing it.",
            },
            refreshSymbols: {
              type: "boolean",
              description:
                "With symbolIds (max 20), clear the cached completed-session proof and re-load those symbols from the provider before evaluating. Provider-paced: roughly two seconds per symbol.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "market", codemode: true },
        execute: async (input, context) => {
          try {
            return OK(
              await marketScan(
                config,
                input as ScanOptions,
                context.signal,
                (status) => context.progress({ status }),
              ),
            )
          } catch (error) {
            return failure(error)
          }
        },
      })
    })

    // A focused agent so the desk is usable without writing a system prompt.
    await ctx.agent.transform((editor) => {
      editor.update("market-analyst", (agent) => {
        agent.description =
          "Indian market research on the local Stragy engine: status, movers, and rule-based scans."
        agent.mode = "subagent"
        agent.system = [
          "You are a market research analyst for Indian equities (NSE/BSE).",
          "Use the market_* tools; never invent prices, dates or coverage.",
          "Start with market_status when data freshness matters. Default to NIFTY_50;",
          "ask before scanning ALL or another large universe.",
          "Resolve names with market_symbols; resolve dates with market_calendar.",
          "Prefer market_strategy + an explicit strategy object. market_parse is a",
          "local keyword/pattern lookup, not an LLM, and needs no API key.",
          "For a full-market sweep use universe:\"NSE\" (or \"ALL\") with",
          "cacheOnly:true, fullCatalog:true and bhavcopyOverlay:true, then report",
          "succeeded/unavailable and observation dates. Bhavcopy overlay is provisional",
          "and unadjusted; re-check the shortlist with symbolIds and refreshSymbols.",
          "Use market_quote for live LTP; call it a broker poll, not streaming, and",
          "report available:false with the reason instead of guessing a price.",
          "Check provenance.source/sourceCoverage: ANGEL_SMARTAPI is the broker feed;",
          "YAHOO_PUBLIC_CHART is public delayed fallback data and must be labelled as such.",
          "Report the series adjustment basis; splits/bonuses are provider-adjusted",
          "and dividends are not verified.",
          "Use market_series for daily bars, market_trends for breadth/sector context,",
          "and market_backtest for research simulations; backtests are single-symbol,",
          "daily, and never place orders.",
          "Report asOf, mode, matched/scanned counts and any warnings with the result.",
          "Scans and backtests are research only; nothing is traded or saved.",
        ].join("\n")
      })
    })
  },
})
