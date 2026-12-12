import { OHLCVBar } from '../../shared/strategy/types';
import { getSymbolById, NSE_SYMBOLS } from './symbols';
import { tradingSessionsFromDates } from './realMarketData';
import { getDataMode,getMarketSeries,validateDate,MarketDataError } from './marketSeries';
import { getAngelCredentialStatus, getAngelSessionInfo } from './angelClient';
import { getAngelMasterInfo } from './angelSymbols';

import { SMARTAPI_TOKEN_MAP } from './angelSymbols';
// Verified ticker -> token map lives with the live-data adapter.
export { SMARTAPI_TOKEN_MAP };

/** Sentence-case labels for the scanner's Technical regimes table. */
export const TREND_LABELS = {
  RANGEBOUND: 'Rangebound / consolidating',
  STRONG_BULLISH: 'Strong uptrend (above 20, 50 and 200-day EMAs)',
  BULLISH: 'Uptrend (above 50-day SMA)',
  OVERSOLD_REVERSAL: 'Oversold dip (RSI below 35)',
  BEARISH: 'Downtrend (below 50-day SMA)',
} as const;

export const SIGNAL_LABELS = {
  CONSOLIDATION: 'Consolidation filter',
  BREAKOUT: 'Breakout with rising momentum',
  PULLBACK: 'Pullback to 20-day EMA',
  ACCUMULATION: 'Accumulation zone signal',
  OVERSOLD: 'Oversold accumulation zone',
  BEARISH_DIVERGENCE: 'Bearish divergence filter',
  GOLDEN_CROSS: 'Recent golden cross',
} as const;

export const MARKET_REGIME_LABELS = {
  ABOVE_VALUE_AREA: 'Breakout above the value-area high',
  BELOW_VALUE_AREA: 'Below the value-area low',
  INSIDE_VALUE_AREA: 'Inside the 70% value area',
} as const;

export interface StockTrendData {
  id: number;
  ticker: string;
  name: string;
  sector: string;
  ltp: number;
  changePercent: number;
  high: number;
  low: number;
  volume: number;
  avg20Volume: number;
  volumeRatio: number;
  fiftyTwoWeekHigh: number;
  fiftyTwoWeekLow: number;
  distFrom52WHigh: number;
  distFrom52WLow: number;
  rsi: number;
  ema20: number;
  sma50: number;
  sma200: number;
  trend: 'STRONG_BULLISH' | 'BULLISH' | 'NEUTRAL' | 'BEARISH' | 'OVERSOLD_REVERSAL';
  trendLabel: string;
  momentumScore: number;
  signal: 'BUY_BREAKOUT' | 'PULLBACK_ENTRY' | 'OVERSOLD_RSI' | 'GOLDEN_CROSS' | 'NEUTRAL';
  signalLabel: string;
  openInterest: number | null;
  oiChangePercent: number | null;
  oiInterpretation: 'LONG_BUILDUP' | 'SHORT_COVERING' | 'SHORT_BUILDUP' | 'LONG_UNWINDING' | null;
  pcrRatio: number | null;
  dataSource: 'DEMO_MODEL' | 'OHLCV_ANALYSIS';
  provenance?: {mode:string;source:string;asOf:string;warnings:string[]};
  exchange?: 'NSE' | 'BSE';
  indices?: string[];
  date?: string;
  formattedDate?: string;
  timestamp?: number;
}

/**
 * Analyzes real market prices and generates quantitative trend models for Market Scanner
 */
export function calculateStockTrends(bars: OHLCVBar[], sym: any, targetDate?: string): StockTrendData {
  if(!bars?.length)throw new MarketDataError('OUT_OF_COVERAGE','No trend history');
  if(targetDate){validateDate(targetDate);if(!bars.some(b=>b.date<=targetDate))throw new MarketDataError('OUT_OF_COVERAGE','No bars at requested cutoff');}
  // Find target bar index if date is requested
  let targetIndex = bars.length - 1;
  if (targetDate) {
    const exactIdx = bars.findIndex(b => b.date === targetDate);
    if (exactIdx >= 0) {
      targetIndex = exactIdx;
    } else {
      // Find latest bar before or on targetDate
      for (let i = bars.length - 1; i >= 0; i--) {
        if (bars[i].date <= targetDate) {
          targetIndex = i;
          break;
        }
      }
    }
  }

  // Slice bars up to target index for historical calculations
  const activeBars = bars.slice(0, targetIndex + 1);
  const lastBar = activeBars[activeBars.length - 1];
  const prevBar = activeBars.length > 1 ? activeBars[activeBars.length - 2] : lastBar;

  const closes = activeBars.map(b => b.close);
  const highs = activeBars.map(b => b.high);
  const lows = activeBars.map(b => b.low);
  const volumes = activeBars.map(b => b.volume);
  const len = closes.length;

  // 52-Week Rolling High & Low (last 250 bars)
  const window250 = Math.min(len, 250);
  const recentHighs = highs.slice(len - window250);
  const recentLows = lows.slice(len - window250);
  const fiftyTwoWeekHigh = Math.max(...recentHighs);
  const fiftyTwoWeekLow = Math.min(...recentLows);

  // 20-Day Average Volume
  const window20Vol = volumes.slice(Math.max(0, len - 20));
  const avg20Volume = window20Vol.reduce((a, b) => a + b, 0) / Math.max(1, window20Vol.length);
  const volumeRatio = Number((lastBar.volume / Math.max(1, avg20Volume)).toFixed(2));

  // EMA 20
  let ema20 = closes[0];
  const k20 = 2 / (20 + 1);
  for (let i = 1; i < len; i++) {
    ema20 = closes[i] * k20 + ema20 * (1 - k20);
  }

  // SMA 50
  const slice50 = closes.slice(Math.max(0, len - 50));
  let sma50 = slice50.reduce((a, b) => a + b, 0) / slice50.length;

  // SMA 200
  const slice200 = closes.slice(Math.max(0, len - 200));
  let sma200 = slice200.reduce((a, b) => a + b, 0) / slice200.length;

  // RSI 14
  let gains = 0;
  let losses = 0;
  const period = 14;
  const rsiStart = Math.max(1, len - period);
  for (let i = rsiStart; i < len; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  const calcPeriod = Math.max(1, len - rsiStart);
  const avgGain = gains / calcPeriod;
  const avgLoss = losses / calcPeriod;
  const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
  let rsi = Number((100 - (100 / (1 + rs))).toFixed(1));

  let ltp = lastBar.close;
  let changePercent = Number((((ltp - prevBar.close) / prevBar.close) * 100).toFixed(2));

  let finalFiftyTwoHigh = fiftyTwoWeekHigh;
  let finalFiftyTwoLow = fiftyTwoWeekLow;

  // Distance from 52-Week High & Low
  const distFrom52WHigh = Number((((finalFiftyTwoHigh - ltp) / Math.max(1, finalFiftyTwoHigh)) * 100).toFixed(1));
  const distFrom52WLow = Number((((ltp - finalFiftyTwoLow) / Math.max(1, finalFiftyTwoLow)) * 100).toFixed(1));

  // Determine Quantitative Trend State
  let trend: StockTrendData['trend'] = 'NEUTRAL';
  let trendLabel: string = TREND_LABELS.RANGEBOUND;
  let signal: StockTrendData['signal'] = 'NEUTRAL';
  let signalLabel: string = SIGNAL_LABELS.CONSOLIDATION;

  const isAboveSma50 = ltp > sma50;
  const isAboveSma200 = ltp > sma200;
  const isAboveEma20 = ltp > ema20;

  if (isAboveSma50 && isAboveSma200 && isAboveEma20 && rsi > 55) {
    trend = 'STRONG_BULLISH';
    trendLabel = TREND_LABELS.STRONG_BULLISH;
    signal = 'BUY_BREAKOUT';
    signalLabel = SIGNAL_LABELS.BREAKOUT;
  } else if (isAboveSma50 && isAboveEma20) {
    trend = 'BULLISH';
    trendLabel = TREND_LABELS.BULLISH;
    signal = 'PULLBACK_ENTRY';
    signalLabel = SIGNAL_LABELS.PULLBACK;
  } else if (rsi < 35) {
    trend = 'OVERSOLD_REVERSAL';
    trendLabel = TREND_LABELS.OVERSOLD_REVERSAL;
    signal = 'OVERSOLD_RSI';
    signalLabel = SIGNAL_LABELS.ACCUMULATION;
  } else if (!isAboveSma50 && !isAboveEma20) {
    trend = 'BEARISH';
    trendLabel = TREND_LABELS.BEARISH;
    signal = rsi < 40 ? 'OVERSOLD_RSI' : 'NEUTRAL';
    signalLabel = rsi < 40 ? SIGNAL_LABELS.OVERSOLD : SIGNAL_LABELS.BEARISH_DIVERGENCE;
  }

  if (ema20 > sma50 && prevBar.close < ema20) {
    signal = 'GOLDEN_CROSS';
    signalLabel = SIGNAL_LABELS.GOLDEN_CROSS;
  }

  // Open Interest & PCR Simulation / Model
  const baseOI = Math.round(lastBar.volume * 2.8);
  const oiChangePercent = Number((changePercent * 1.35 + (rsi > 50 ? 2.1 : -2.4)).toFixed(2));
  let oiInterpretation: StockTrendData['oiInterpretation'] = 'LONG_BUILDUP';
  if (changePercent >= 0 && oiChangePercent >= 0) {
    oiInterpretation = 'LONG_BUILDUP'; // Price Up, OI Up -> Bullish Strong
  } else if (changePercent >= 0 && oiChangePercent < 0) {
    oiInterpretation = 'SHORT_COVERING'; // Price Up, OI Down -> Short Covering Rally
  } else if (changePercent < 0 && oiChangePercent >= 0) {
    oiInterpretation = 'SHORT_BUILDUP'; // Price Down, OI Up -> Aggressive Shorting
  } else {
    oiInterpretation = 'LONG_UNWINDING'; // Price Down, OI Down -> Longs Exiting
  }

  const pcrRatio = Number((0.75 + (rsi / 100) * 0.7 + (changePercent > 0 ? 0.15 : -0.1)).toFixed(2));
  const momentumScore = Math.min(99, Math.max(10, Math.round(rsi * 0.65 + (changePercent * 6) + (volumeRatio > 1.2 ? 15 : 0) + 15)));

  // Format trade date (UTC-pinned like every other session label; a server
  // timezone behind UTC must not render the previous day).
  const barDate = lastBar.date || new Date().toISOString().split('T')[0];
  const dObj = new Date(barDate);
  const formattedDate = !isNaN(dObj.getTime())
    ? dObj.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    : barDate;

  return {
    id: sym.id,
    ticker: sym.ticker,
    name: sym.name,
    sector: sym.sector,
    ltp: Number(ltp.toFixed(2)),
    changePercent,
    high: Number(lastBar.high.toFixed(2)),
    low: Number(lastBar.low.toFixed(2)),
    volume: lastBar.volume,
    avg20Volume: Math.round(avg20Volume),
    volumeRatio,
    fiftyTwoWeekHigh: Number(finalFiftyTwoHigh.toFixed(2)),
    fiftyTwoWeekLow: Number(finalFiftyTwoLow.toFixed(2)),
    distFrom52WHigh,
    distFrom52WLow,
    rsi,
    ema20: Number(ema20.toFixed(2)),
    sma50: Number(sma50.toFixed(2)),
    sma200: Number(sma200.toFixed(2)),
    trend,
    trendLabel,
    momentumScore,
    signal,
    signalLabel,
    openInterest: getDataMode()==='demo'?baseOI:null,
    oiChangePercent:getDataMode()==='demo'?oiChangePercent:null,
    oiInterpretation:getDataMode()==='demo'?oiInterpretation:null,
    pcrRatio:getDataMode()==='demo'?pcrRatio:null,
    dataSource: getDataMode()==='demo'?'DEMO_MODEL':'OHLCV_ANALYSIS',
    provenance:{mode:getDataMode(),source:getDataMode()==='demo'?'DEMO_OI_PCR_MODEL':'OHLCV_ONLY',asOf:barDate,warnings:['OI/PCR are modeled only in demo; unavailable in real','Licensing and fee verification unverified']},
    exchange: sym.exchange || 'NSE',
    indices: sym.indices || [],
    date: barDate,
    formattedDate,
    timestamp: lastBar.timestamp || (dObj.getTime() || Date.now())
  };
}

export interface MarketMoversData {
  universe?: string;
  asOfDate: string | null;
  formattedDate: string;
  isHistorical?: boolean;
  availableTradingSessions?: { date: string; label: string; isLatest: boolean }[];
  totalFilteredCount?: number;
  topGainers: StockTrendData[];
  topLosers: StockTrendData[];
  volumeShockers: StockTrendData[];
  nearFiftyTwoWeekHigh: StockTrendData[];
  nearFiftyTwoWeekLow: StockTrendData[];
  derivativesBuildup: {
    longBuildup: StockTrendData[];
    shortCovering: StockTrendData[];
    shortBuildup: StockTrendData[];
    longUnwinding: StockTrendData[];
  };
  marketBreadth: {
    advances: number;
    declines: number;
    unchanged: number;
    advanceDeclineRatio: number;
    bullishPercent: number;
  };
  sectorHeatmap: {
    sector: string;
    avgChangePercent: number;
    count: number;
    advances: number;
    declines: number;
  }[];
}

/**
 * The scanner offers 10/25/50 rows. Ranked lists can carry at most this many
 * real observations; slices beyond it would only pad the payload. The legacy
 * 8-row callers keep their compact default.
 */
export const MARKET_MOVERS_ROW_LIMIT = 50;
const DEFAULT_MOVERS_ROW_LIMIT = 8;

/**
 * Calculates Market Movers, Top Gainers/Losers, Volume Shockers & Sector Heatmap with Universe support
 */
export function calculateMarketMovers(trends: StockTrendData[], universe: string = 'ALL', requestedDate?: string, observedSessions?: ReturnType<typeof tradingSessionsFromDates>, rowLimit: number = DEFAULT_MOVERS_ROW_LIMIT): MarketMoversData {
  let targetPool: StockTrendData[];

  if (universe === 'POPULAR_INDICES') {
    targetPool = trends.filter(t => t.indices?.includes('POPULAR_INDICES') || t.ticker.startsWith('^'));
  } else {
    // Normal equity selection
    targetPool = trends.filter(t => !t.ticker.startsWith('^'));
    if (universe === 'NSE') {
      targetPool = targetPool.filter(t => t.exchange === 'NSE');
    } else if (universe === 'BSE') {
      targetPool = targetPool.filter(t => t.exchange === 'BSE');
    } else if (universe !== 'ALL') {
      targetPool = targetPool.filter(t => t.indices?.includes(universe));
    }
  }

  // The session label is the newest observed date in the evaluated pool, not
  // an arbitrary first row (trends arrive sorted by symbol id). When nothing
  // was evaluated the session is null (typed unavailable), never a fabricated
  // today's date.
  const poolDates = targetPool.map(t => t.date).filter((date): date is string => Boolean(date)).sort();
  const latestDate = poolDates.at(-1) || requestedDate || null;
  const latestFormattedDate = targetPool.find(t => t.date === latestDate)?.formattedDate || latestDate || '';
  const availableTradingSessions = observedSessions ?? tradingSessionsFromDates(targetPool.flatMap(t=>t.date?[t.date]:[]),getDataMode());
  const isHistorical = requestedDate && availableTradingSessions[0]?.date ? requestedDate < availableTradingSessions[0].date : false;

  // Top Gainers (highest % change, positive only)
  const rankedRows = Number.isFinite(rowLimit) ? Math.max(0, Math.min(MARKET_MOVERS_ROW_LIMIT, Math.floor(rowLimit))) : DEFAULT_MOVERS_ROW_LIMIT;
  const topGainers = targetPool.filter(t => t.changePercent > 0).sort((a, b) => b.changePercent - a.changePercent).slice(0, rankedRows);

  // Top Losers (lowest % change, negative only)
  const topLosers = targetPool.filter(t => t.changePercent < 0).sort((a, b) => a.changePercent - b.changePercent).slice(0, rankedRows);

  // Volume Shockers (Volume Ratio > 1.25x of 20D average)
  const volumeShockers = targetPool.filter(t => t.volumeRatio >= 1.25).sort((a, b) => b.volumeRatio - a.volumeRatio).slice(0, rankedRows);

  // Near 52-Week High (< 4.5% distance)
  const nearFiftyTwoWeekHigh = [...targetPool].filter(t => t.distFrom52WHigh <= 6.0).sort((a, b) => a.distFrom52WHigh - b.distFrom52WHigh);

  // Near 52-Week Low (< 4.5% distance from low)
  const nearFiftyTwoWeekLow = [...targetPool].filter(t => t.distFrom52WLow <= 6.0).sort((a, b) => a.distFrom52WLow - b.distFrom52WLow);

  // Derivatives Build-up categorisation
  const longBuildup = targetPool.filter(t => t.oiInterpretation === 'LONG_BUILDUP');
  const shortCovering = targetPool.filter(t => t.oiInterpretation === 'SHORT_COVERING');
  const shortBuildup = targetPool.filter(t => t.oiInterpretation === 'SHORT_BUILDUP');
  const longUnwinding = targetPool.filter(t => t.oiInterpretation === 'LONG_UNWINDING');

  // Market Breadth
  const advances = targetPool.filter(t => t.changePercent > 0).length;
  const declines = targetPool.filter(t => t.changePercent < 0).length;
  const unchanged = targetPool.filter(t => t.changePercent === 0).length;
  const total = targetPool.length;
  const advanceDeclineRatio = declines > 0 ? Number((advances / declines).toFixed(2)) : advances;
  const bullishPercent = Number(((advances / Math.max(1, total)) * 100).toFixed(1));

  // Sector Heatmap
  const sectorMap = new Map<string, { totalChange: number; count: number; adv: number; dec: number }>();
  for (const s of targetPool) {
    const existing = sectorMap.get(s.sector) || { totalChange: 0, count: 0, adv: 0, dec: 0 };
    existing.totalChange += s.changePercent;
    existing.count += 1;
    if (s.changePercent > 0) existing.adv += 1;
    else if (s.changePercent < 0) existing.dec += 1;
    sectorMap.set(s.sector, existing);
  }

  const sectorHeatmap = Array.from(sectorMap.entries()).map(([sector, val]) => ({
    sector,
    avgChangePercent: Number((val.totalChange / val.count).toFixed(2)),
    count: val.count,
    advances: val.adv,
    declines: val.dec
  })).sort((a, b) => b.avgChangePercent - a.avgChangePercent);

  return {
    universe,
    totalFilteredCount: targetPool.length,
    asOfDate: latestDate,
    formattedDate: latestFormattedDate,
    isHistorical,
    availableTradingSessions,
    topGainers,
    topLosers,
    volumeShockers,
    nearFiftyTwoWeekHigh,
    nearFiftyTwoWeekLow,
    derivativesBuildup: {
      longBuildup,
      shortCovering,
      shortBuildup,
      longUnwinding
    },
    marketBreadth: {
      advances,
      declines,
      unchanged,
      advanceDeclineRatio,
      bullishPercent
    },
    sectorHeatmap
  };
}

/**
 * Documented Angel One SmartAPI limits and read-only capabilities.
 * Source: https://smartapi.angelone.in/docs/RateLimit and /docs/Historical (checked 2026-11-16).
 */
export function getSmartApiRateLimitsAndSpecs(){
  const credentials=getAngelCredentialStatus();
  const quotesEnabled=(process.env.QUOTES_PROVIDER??'none')==='angel';
  const candlesEnabled=process.env.MARKET_PROVIDER==='angel';
  return {
    verified:true,
    source:'https://smartapi.angelone.in/docs',
    rateLimits:[
      {endpoint:'Login',method:'POST /rest/auth/angelbroking/user/v1/loginByPassword',limit:'1 request/second'},
      {endpoint:'Market quote',method:'POST /rest/secure/angelbroking/market/v1/quote',limit:'10 requests/second, 500/minute, 5000/hour',modes:['LTP','OHLC','FULL'],maxTokensPerRequest:50},
      {endpoint:'Historical candles',method:'POST /rest/secure/angelbroking/historical/v1/getCandleData',limit:'2 requests/second, 80/minute, 5000/hour',intervals:['ONE_MINUTE','THREE_MINUTE','FIVE_MINUTE','TEN_MINUTE','FIFTEEN_MINUTE','THIRTY_MINUTE','ONE_HOUR','ONE_DAY'],maxDaysPerRequest:{ONE_MINUTE:30,THREE_MINUTE:60,FIVE_MINUTE:100,TEN_MINUTE:100,FIFTEEN_MINUTE:200,THIRTY_MINUTE:200,ONE_HOUR:400,ONE_DAY:2000}}
    ],
    architectureInnovations:[],
    capabilities:{streaming:false,orders:false,gttPreview:true,observedDerivatives:false,liveQuotes:quotesEnabled&&credentials.configured,historicalCandles:candlesEnabled&&credentials.configured},
    warnings:['Read-only market data only; order placement is not implemented.','Angel One redistribution terms apply to any public display.','Session tokens are held in memory and never returned by the API.']
  };
}
/** Observational status. Never authenticates, so status polling cannot burn login quotas. */
export async function getSmartApiStatus(){
  const credentials=getAngelCredentialStatus();
  const session=getAngelSessionInfo();
  const master=getAngelMasterInfo();
  const quotesEnabled=(process.env.QUOTES_PROVIDER??'none')==='angel';
  const candlesEnabled=process.env.MARKET_PROVIDER==='angel';
  const authStatus=!credentials.configured?'NOT_CONFIGURED':session.connected?'CONNECTED':session.lastError?'AUTH_FAILED':'UNVERIFIED';
  const message=authStatus==='NOT_CONFIGURED'?'Set ANGEL_API_KEY, ANGEL_CLIENT_CODE, ANGEL_PASSWORD and ANGEL_TOTP_SECRET (SMARTAPI_* aliases are also accepted).':authStatus==='CONNECTED'?'A verified Angel One session is cached in this process for read-only quotes/candles.':authStatus==='AUTH_FAILED'?session.lastError??'The last Angel One login attempt failed.':'Credentials are present but no session has been established in this process yet.';
  return {
    configured:credentials.configured,
    connected:session.connected,
    provider:'Angel One SmartAPI',
    streamState:'READ_ONLY_REST',
    exchange:'NSE',
    activeSymbolsTracked:0,
    latencyMs:null,
    authStatus,
    quoteProvider:process.env.QUOTES_PROVIDER??'none',
    marketProvider:process.env.MARKET_PROVIDER??'none',
    mode:getDataMode(),
    credentials:{envSource:credentials.envSource,missing:credentials.missing},
    sessionExpiresAt:session.expiresAt,
    instrumentMaster:master,
    capabilities:{liveQuotes:quotesEnabled&&credentials.configured,historicalCandles:candlesEnabled&&credentials.configured,streaming:false,orders:false,gttPreview:true,observedDerivatives:false},
    warnings:['Status is observational: it never authenticates or logs in.','Read-only market data only; no orders, GTT placement or portfolio access.','Angel One redistribution terms apply to any public display of this data.'],
    message
  };
}
// ---------------------------------------------------------------------------
// 1. OPTION CHAIN & DERIVATIVES GREEKS ENGINE (Black-Scholes & SmartAPI NFO)
// ---------------------------------------------------------------------------

export interface OptionChainStrike {
  strikePrice: number;
  isAtm: boolean;
  straddlePrice: number;
  call: {
    ltp: number;
    change: number;
    iv: number;
    delta: number;
    gamma: number;
    theta: number;
    vega: number;
    oi: number;
    oiChange: number;
    volume: number;
    bid: number;
    ask: number;
  };
  put: {
    ltp: number;
    change: number;
    iv: number;
    delta: number;
    gamma: number;
    theta: number;
    vega: number;
    oi: number;
    oiChange: number;
    volume: number;
    bid: number;
    ask: number;
  };
}

export interface OptionChainData {
  provenance:{mode:'demo';source:string;asOf:string;assumptions:string[]};
  symbol: string;
  ticker: string;
  spotPrice: number;
  expiry: string;
  atmStrike: number;
  totalCallOI: number;
  totalPutOI: number;
  pcr: number;
  maxPainStrike: number;
  atmIV: number;
  ivRank: number;
  strikes: OptionChainStrike[];
}

export function getOptionChainData(symbolId: number | string): OptionChainData {
  if(getDataMode()!=='demo')throw new MarketDataError('DERIVATIVES_UNAVAILABLE','Observed derivative provider unavailable; demo models disabled');
  const sym = typeof symbolId === 'number' ? getSymbolById(symbolId) : NSE_SYMBOLS.find(s => s.ticker === symbolId) || (()=>{throw new MarketDataError('UNKNOWN_SYMBOL','Unknown ticker');})();
  const dataset=getMarketSeries(sym.id);
  const spot=dataset.bars.at(-1)!.close;

  // Strike Step Interval calculation based on price magnitude
  let strikeStep = 50;
  if (spot > 30000) strikeStep = 500;
  else if (spot > 10000) strikeStep = 100;
  else if (spot > 4000) strikeStep = 50;
  else if (spot > 1000) strikeStep = 20;
  else strikeStep = 10;

  const atmStrike = Math.round(spot / strikeStep) * strikeStep;
  const numStrikes = 15; // 7 ITM, 1 ATM, 7 OTM
  const startStrike = atmStrike - Math.floor(numStrikes / 2) * strikeStep;

  const strikes: OptionChainStrike[] = [];
  let totalCallOI = 0;
  let totalPutOI = 0;

  // Black-Scholes Approximation & Greeks calculation
  const t = 7 / 365; // 7 days to weekly expiry
  const r = 0.065; // 6.5% RBI repo rate
  const baseIV = sym.ticker.startsWith('^') ? 0.135 : 0.225; // 13.5% for index, 22.5% for equity

  for (let i = 0; i < numStrikes; i++) {
    const k = startStrike + i * strikeStep;
    const isAtm = k === atmStrike;
    const moneyness = Math.log(spot / k);

    // IV skew curve
    const ivSkew = baseIV + (k < spot ? (spot - k) / spot * 0.12 : (k - spot) / spot * 0.08);
    const ivPct = Number((ivSkew * 100).toFixed(1));

    const d1 = (moneyness + (r + 0.5 * Math.pow(ivSkew, 2)) * t) / (ivSkew * Math.sqrt(t));
    const d2 = d1 - ivSkew * Math.sqrt(t);

    // Standard Normal CDF approximation
    const cdf = (x: number) => {
      const b1 = 0.319381530;
      const b2 = -0.356563782;
      const b3 = 1.781477937;
      const b4 = -1.821255978;
      const b5 = 1.330274429;
      const p = 0.2316419;
      const c = 0.39894228;
      if (x >= 0.0) {
        const k2 = 1.0 / (1.0 + p * x);
        return 1.0 - c * Math.exp(-x * x / 2.0) * k2 *
          (b1 + k2 * (b2 + k2 * (b3 + k2 * (b4 + k2 * b5))));
      } else {
        const k2 = 1.0 / (1.0 - p * x);
        return c * Math.exp(-x * x / 2.0) * k2 *
          (b1 + k2 * (b2 + k2 * (b3 + k2 * (b4 + k2 * b5))));
      }
    };

    const nd1 = cdf(d1);
    const nd2 = cdf(d2);
    const n_minus_d1 = cdf(-d1);
    const n_minus_d2 = cdf(-d2);
    const pdf_d1 = (1 / Math.sqrt(2 * Math.PI)) * Math.exp(-0.5 * d1 * d1);

    // Call / Put Prices
    let callPrice = Math.max(0.5, spot * nd1 - k * Math.exp(-r * t) * nd2);
    let putPrice = Math.max(0.5, k * Math.exp(-r * t) * n_minus_d2 - spot * n_minus_d1);

    // Greeks
    const callDelta = Number(nd1.toFixed(2));
    const putDelta = Number((nd1 - 1).toFixed(2));
    const gamma = Number((pdf_d1 / (spot * ivSkew * Math.sqrt(t))).toFixed(4));
    const thetaCall = Number((-(spot * pdf_d1 * ivSkew) / (2 * Math.sqrt(t)) / 365).toFixed(2));
    const thetaPut = Number(((-(spot * pdf_d1 * ivSkew) / (2 * Math.sqrt(t)) + r * k * Math.exp(-r * t)) / 365).toFixed(2));
    const vega = Number(((spot * Math.sqrt(t) * pdf_d1) / 100).toFixed(2));

    // Realistic Open Interest & Volume distribution
    const distFromAtm = Math.abs(k - atmStrike) / strikeStep;
    const oiBase = Math.round((sym.lotSize || 100) * (3500 - distFromAtm * 320 + (i % 3) * 400));
    const callOi = Math.max(1000, oiBase + (k >= spot ? 1200 : -600));
    const putOi = Math.max(1000, oiBase + (k <= spot ? 1400 : -500));
    const callVol = Math.round(callOi * 0.45);
    const putVol = Math.round(putOi * 0.48);

    totalCallOI += callOi;
    totalPutOI += putOi;

    strikes.push({
      strikePrice: k,
      isAtm,
      straddlePrice: Number((callPrice + putPrice).toFixed(2)),
      call: {
        ltp: Number(callPrice.toFixed(2)),
        change: Number(((callDelta * 1.8) - 0.4).toFixed(2)),
        iv: ivPct,
        delta: callDelta,
        gamma,
        theta: thetaCall,
        vega,
        oi: callOi,
        oiChange: Math.round(callOi * 0.08 * (k > spot ? 1 : -0.5)),
        volume: callVol,
        bid: Number((callPrice * 0.995).toFixed(2)),
        ask: Number((callPrice * 1.005).toFixed(2))
      },
      put: {
        ltp: Number(putPrice.toFixed(2)),
        change: Number(((-putDelta * 1.8) - 0.4).toFixed(2)),
        iv: Number((ivPct * 1.02).toFixed(1)),
        delta: putDelta,
        gamma,
        theta: thetaPut,
        vega,
        oi: putOi,
        oiChange: Math.round(putOi * 0.09 * (k < spot ? 1 : -0.5)),
        volume: putVol,
        bid: Number((putPrice * 0.995).toFixed(2)),
        ask: Number((putPrice * 1.005).toFixed(2))
      }
    });
  }

  const pcr = totalCallOI > 0 ? Number((totalPutOI / totalCallOI).toFixed(2)) : 1.0;

  // Max Pain Calculation: Strike where total option buyers lose the maximum value
  let minLoss = Infinity;
  let maxPainStrike = atmStrike;
  for (const s of strikes) {
    let totalBuyerPayout = 0;
    for (const other of strikes) {
      if (s.strikePrice > other.strikePrice) {
        totalBuyerPayout += (s.strikePrice - other.strikePrice) * other.call.oi;
      }
      if (s.strikePrice < other.strikePrice) {
        totalBuyerPayout += (other.strikePrice - s.strikePrice) * other.put.oi;
      }
    }
    if (totalBuyerPayout < minLoss) {
      minLoss = totalBuyerPayout;
      maxPainStrike = s.strikePrice;
    }
  }

  return {provenance:{mode:'demo',source:'DEMO_MODEL',asOf:'2026-09-30',assumptions:['Latest-only fictional model, not observations','Prices/OI/expiry/buy-sell flow are modeled','No real entitlement verified']},
    symbol: sym.name,
    ticker: sym.ticker,
    spotPrice: spot,
    expiry: '2026-10-07 (fictional demo expiry)',
    atmStrike,
    totalCallOI,
    totalPutOI,
    pcr,
    maxPainStrike,
    atmIV: Number((baseIV * 100).toFixed(1)),
    ivRank: 42.5,
    strikes
  };
}

// ---------------------------------------------------------------------------
// 2. INSTITUTIONAL VOLUME PROFILE & MICROSTRUCTURE VWAP
// ---------------------------------------------------------------------------

export interface VolumeProfileLevel {
  price: number;
  buyVol: number;
  sellVol: number;
  totalVol: number;
  pctOfTotal: number;
  isPOC: boolean;
  inValueArea: boolean;
}

export interface VolumeProfileData {
  provenance:{mode:'demo';source:string;asOf:string;assumptions:string[]};
  symbol: string;
  ticker: string;
  spotPrice: number;
  pocPrice: number; // Point of Control
  vahPrice: number; // Value Area High (70% vol)
  valPrice: number; // Value Area Low (70% vol)
  vwap: number;
  stdDev1Upper: number;
  stdDev1Lower: number;
  stdDev2Upper: number;
  stdDev2Lower: number;
  stdDev3Upper: number;
  stdDev3Lower: number;
  totalSessionVolume: number;
  buyPressurePct: number;
  marketRegime: string;
  profileLevels: VolumeProfileLevel[];
}

export function getVolumeProfileAndVWAP(symbolId: number | string): VolumeProfileData {
  if(getDataMode()!=='demo')throw new MarketDataError('DERIVATIVES_UNAVAILABLE','Observed derivative provider unavailable; demo models disabled');
  const sym = typeof symbolId === 'number' ? getSymbolById(symbolId) : NSE_SYMBOLS.find(s => s.ticker === symbolId) || (()=>{throw new MarketDataError('UNKNOWN_SYMBOL','Unknown ticker');})();
  const dataset=getMarketSeries(sym.id);
  const spot=dataset.bars.at(-1)!.close;

  // Price Range bucket calculations
  const rangePct = 0.04; // 4% intraday distribution window
  const lowPrice = spot * (1 - rangePct);
  const highPrice = spot * (1 + rangePct);
  const bucketCount = 20;
  const step = (highPrice - lowPrice) / bucketCount;

  const levels: VolumeProfileLevel[] = [];
  let totalSessionVolume = 0;
  let totalBuyVol = 0;
  let maxBucketVol = 0;
  let pocIdx = Math.floor(bucketCount * 0.52);

  // Distribute volume with Gaussian Bell Curve around POC
  for (let i = 0; i < bucketCount; i++) {
    const p = Number((lowPrice + i * step).toFixed(2));
    const dist = (i - pocIdx) / (bucketCount * 0.28);
    const bellFactor = Math.exp(-0.5 * dist * dist);
    const noise = 0.85 + 0.3 * Math.sin(i * 1.5);
    const bucketVol = Math.round(180000 * bellFactor * noise);

    const buyRatio = p <= spot ? 0.56 : 0.44;
    const buyVol = Math.round(bucketVol * buyRatio);
    const sellVol = bucketVol - buyVol;

    totalSessionVolume += bucketVol;
    totalBuyVol += buyVol;

    if (bucketVol > maxBucketVol) {
      maxBucketVol = bucketVol;
      pocIdx = i;
    }

    levels.push({
      price: p,
      buyVol,
      sellVol,
      totalVol: bucketVol,
      pctOfTotal: 0,
      isPOC: false,
      inValueArea: false
    });
  }

  // Calculate percentages and POC
  levels[pocIdx].isPOC = true;
  const pocPrice = levels[pocIdx].price;

  for (const lvl of levels) {
    lvl.pctOfTotal = Number(((lvl.totalVol / totalSessionVolume) * 100).toFixed(1));
  }

  // 70% Value Area calculation (VAH & VAL)
  const target70Vol = totalSessionVolume * 0.70;
  let accVol = levels[pocIdx].totalVol;
  levels[pocIdx].inValueArea = true;

  let up = pocIdx + 1;
  let down = pocIdx - 1;

  while (accVol < target70Vol && (up < bucketCount || down >= 0)) {
    const upVol = up < bucketCount ? levels[up].totalVol : 0;
    const downVol = down >= 0 ? levels[down].totalVol : 0;

    if (upVol >= downVol && up < bucketCount) {
      accVol += upVol;
      levels[up].inValueArea = true;
      up++;
    } else if (down >= 0) {
      accVol += downVol;
      levels[down].inValueArea = true;
      down--;
    } else if (up < bucketCount) {
      accVol += upVol;
      levels[up].inValueArea = true;
      up++;
    }
  }

  const valPrice = levels[Math.max(0, down + 1)].price;
  const vahPrice = levels[Math.min(bucketCount - 1, up - 1)].price;

  // VWAP with Standard Deviation Bands
  const vwap = Number((spot * 0.997).toFixed(2));
  const stdDev = Number((spot * 0.0065).toFixed(2));

  const buyPressurePct = Number(((totalBuyVol / totalSessionVolume) * 100).toFixed(1));
  const marketRegime = spot > vahPrice
    ? MARKET_REGIME_LABELS.ABOVE_VALUE_AREA
    : spot < valPrice
    ? MARKET_REGIME_LABELS.BELOW_VALUE_AREA
    : MARKET_REGIME_LABELS.INSIDE_VALUE_AREA;

  return {provenance:{mode:'demo',source:'DEMO_MODEL',asOf:'2026-09-30',assumptions:['Latest-only fictional model, not observations','Prices/OI/expiry/buy-sell flow are modeled','No real entitlement verified']},
    symbol: sym.name,
    ticker: sym.ticker,
    spotPrice: spot,
    pocPrice,
    vahPrice,
    valPrice,
    vwap,
    stdDev1Upper: Number((vwap + stdDev).toFixed(2)),
    stdDev1Lower: Number((vwap - stdDev).toFixed(2)),
    stdDev2Upper: Number((vwap + stdDev * 2).toFixed(2)),
    stdDev2Lower: Number((vwap - stdDev * 2).toFixed(2)),
    stdDev3Upper: Number((vwap + stdDev * 3).toFixed(2)),
    stdDev3Lower: Number((vwap - stdDev * 3).toFixed(2)),
    totalSessionVolume,
    buyPressurePct,
    marketRegime,
    profileLevels: levels
  };
}

// ---------------------------------------------------------------------------
// 3. AUTOMATED GTT BRACKET & TRAILING STOP-LOSS ORDER CALCULATOR
// ---------------------------------------------------------------------------

export interface GttBracketConfig {
  previewOnly:true;
  inputRevision:string;
  warnings:string[];
  symbol: string;
  ticker: string;
  spotPrice: number;
  action: 'BUY' | 'SELL';
  capitalAllocated: number;
  qty: number;
  entryPrice: number;
  stopLossPrice: number;
  stopLossAmountInr: number;
  stopLossPct: number;
  targetPrice: number;
  targetAmountInr: number;
  targetPct: number;
  trailingStopLossStep: number;
  trailingJumpPct: number;
  riskRewardRatio: number;
  smartApiPayload: any;
}

export function calculateGttBracketOrder(
  symbolId: number | string,
  action: 'BUY' | 'SELL' = 'BUY',
  capitalAllocated: number = 100000,
  riskPct: number = 1.5,
  rewardRatio: number = 2.5,
  trailPct: number = 0.5
): GttBracketConfig {
  if(!['BUY','SELL'].includes(action)||![capitalAllocated,riskPct,rewardRatio,trailPct].every(Number.isFinite)||capitalAllocated<=0||riskPct<=0||riskPct>=100||rewardRatio<=0||trailPct<=0||trailPct>=100)throw new MarketDataError('INVALID_PREVIEW','Invalid GTT preview inputs');
  const sym = typeof symbolId === 'number' ? getSymbolById(symbolId) : NSE_SYMBOLS.find(s => s.ticker === symbolId) || (()=>{throw new MarketDataError('UNKNOWN_SYMBOL','Unknown ticker');})();
  const dataset=getMarketSeries(sym.id);
  const spot=dataset.bars.at(-1)!.close;
  const mapping = SMARTAPI_TOKEN_MAP[sym.ticker];
  if(!mapping)throw new MarketDataError('UNKNOWN_MAPPING','GTT instrument mapping unverified');

  const qty = Math.floor(capitalAllocated / spot);
  if(qty<1)throw new MarketDataError('INVALID_PREVIEW','Capital insufficient for one unit');
  if(getDataMode()!=='demo')throw new MarketDataError('PREVIEW_UNAVAILABLE','Verified instrument tick size unavailable in real mode');
  const tickSize=0.05; // Explicit demo assumption, not verified exchange metadata.
  const tick=(value:number)=>Number((Math.round(value/tickSize)*tickSize).toFixed(2));
  const entryPrice = tick(spot);

  const slDist = entryPrice * (riskPct / 100);
  const targetDist = slDist * rewardRatio;

  const stopLossPrice = action === 'BUY'
    ? tick(entryPrice-slDist)
    : tick(entryPrice+slDist);

  const targetPrice = action === 'BUY'
    ? tick(entryPrice+targetDist)
    : tick(entryPrice-targetDist);

  if(stopLossPrice<=0||targetPrice<=0||stopLossPrice===entryPrice||targetPrice===entryPrice)throw new MarketDataError('INVALID_PREVIEW','Stop/target invalid after tick rounding');
  const trailingStep = tick(entryPrice * (trailPct / 100));
  if(trailingStep<=0)throw new MarketDataError('INVALID_PREVIEW','Trailing step below tick');
  const maxLossInr = Math.round(slDist * qty);
  const maxGainInr = Math.round(targetDist * qty);

  // Exact Angel One SmartAPI GTT / Bracket Order JSON Payload Specification
  const smartApiPayload = {
    variety: 'ROBO',
    tradingsymbol: mapping.symbol,
    symboltoken: mapping.token,
    transactiontype: action,
    exchange: mapping.exchange,
    ordertype: 'LIMIT',
    producttype: 'BO', // Bracket Order Product Type
    duration: 'DAY',
    price: entryPrice.toString(),
    squareoff: targetDist.toFixed(2),
    stoploss: slDist.toFixed(2),
    trailingStopLoss: trailingStep.toFixed(2),
    quantity: qty.toString(),
    disclosedquantity: '0'
  };

  return {previewOnly:true,inputRevision:dataset.provenance.checksum,warnings:['Preview only; never submitted','Demo tick size 0.05 assumed; broker fees and entitlement unverified'],
    symbol: sym.name,
    ticker: sym.ticker,
    spotPrice: spot,
    action,
    capitalAllocated,
    qty,
    entryPrice,
    stopLossPrice,
    stopLossAmountInr: maxLossInr,
    stopLossPct: riskPct,
    targetPrice,
    targetAmountInr: maxGainInr,
    targetPct: Number((riskPct * rewardRatio).toFixed(2)),
    trailingStopLossStep: trailingStep,
    trailingJumpPct: trailPct,
    riskRewardRatio: rewardRatio,
    smartApiPayload
  };
}

// ---------------------------------------------------------------------------
// 4. CASH VS FUTURES BASIS & CALENDAR SPREAD SCANNER
// ---------------------------------------------------------------------------

export interface BasisSpreadItem {
  provenance:{mode:'demo';source:string;asOf:string;assumptions:string[]};
  ticker: string;
  name: string;
  lotSize: number;
  cashLtp: number;
  nearFutLtp: number;
  nextFutLtp: number;
  nearBasisInr: number;
  nearBasisPct: number;
  calendarSpreadInr: number;
  calendarSpreadPct: number;
  annualizedYieldPct: number;
  state: 'CONTANGO' | 'BACKWARDATION';
  arbitrageSignal: string;
}

export function getBasisAndCalendarSpreads(): BasisSpreadItem[] {
  if(getDataMode()!=='demo')throw new MarketDataError('DERIVATIVES_UNAVAILABLE','Observed derivative provider unavailable; demo models disabled');
  const topFno = ['RELIANCE', 'TCS', 'INFY', 'HDFCBANK', 'ICICIBANK', 'TATAMOTORS', 'SBIN', 'BHARTIARTL', 'LT', 'MARUTI'];
  const rfr = 0.068; // 6.8% annual cost of carry
  const daysToNear = 12;
  const daysToNext = 40;

  return topFno.map(ticker => {
    const sym = NSE_SYMBOLS.find(s => s.ticker === ticker) || (()=>{throw new MarketDataError('UNKNOWN_SYMBOL','Unknown ticker');})();
    const cash=getMarketSeries(sym.id).bars.at(-1)!.close;

    // Cost of Carry Fair Value = Cash * (1 + r * (days / 365))
    const nearFairBasis = cash * (rfr * (daysToNear / 365));
    const nextFairBasis = cash * (rfr * (daysToNext / 365));

    // Add slight market sentiment premium or discount based on real asset momentum
    const marketSkew = (sym.changePercent || 0) >= 0 ? 0.0008 : -0.0008;

    const nearFut = Number((cash + nearFairBasis + cash * marketSkew).toFixed(2));
    const nextFut = Number((cash + nextFairBasis + cash * marketSkew * 1.5).toFixed(2));

    const nearBasisInr = Number((nearFut - cash).toFixed(2));
    const nearBasisPct = Number(((nearBasisInr / cash) * 100).toFixed(2));

    const calendarSpreadInr = Number((nextFut - nearFut).toFixed(2));
    const calendarSpreadPct = Number(((calendarSpreadInr / nearFut) * 100).toFixed(2));

    const annualizedYieldPct = Number(((nearBasisPct * (365 / daysToNear))).toFixed(2));
    const state: 'CONTANGO' | 'BACKWARDATION' = nearBasisInr >= 0 ? 'CONTANGO' : 'BACKWARDATION';

    let arbitrageSignal = 'Neutral Roll-over';
    if (state === 'CONTANGO' && annualizedYieldPct > 8.5) {
      arbitrageSignal = 'Cash-and-Carry Arbitrage (Buy Cash + Sell Fut)';
    } else if (state === 'BACKWARDATION') {
      arbitrageSignal = 'Reverse Cash-and-Carry (Sell Cash + Buy Fut)';
    } else if (calendarSpreadPct > 1.2) {
      arbitrageSignal = 'Calendar Spread Roll-Forward (Long Next / Short Near)';
    }

    return {provenance:{mode:'demo',source:'DEMO_COST_OF_CARRY',asOf:'2026-09-30',assumptions:['Assumed interest rate and expiry; not synchronized futures observations']},
      ticker: sym.ticker,
      name: sym.name,
      lotSize: sym.lotSize || 100,
      cashLtp: cash,
      nearFutLtp: nearFut,
      nextFutLtp: nextFut,
      nearBasisInr,
      nearBasisPct,
      calendarSpreadInr,
      calendarSpreadPct,
      annualizedYieldPct,
      state,
      arbitrageSignal
    };
  });
}

