import { inflateRawSync } from 'node:zlib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { OHLCVBar } from '../../shared/strategy/types';
import { MarketDataError, snapshotSeries, type MarketSeries, type ProviderEvidence } from './marketSeries';

/**
 * NSE end-of-day bhavcopy overlay.
 *
 * Angel One paces historical requests at roughly one symbol every two seconds,
 * so refreshing 2,000 symbols costs about an hour. NSE publishes one daily file
 * with every security's OHLCV instead: a handful of downloads covers the whole
 * market. The file is *unadjusted*, while the cached Angel history is
 * provider-adjusted, so these rows are only ever used as a clearly-labelled
 * screening overlay after a continuity check against the cached close. A
 * candidate found this way must be confirmed with a provider refresh.
 */

const ARCHIVE_BASE = 'https://nsearchives.nseindia.com/content/cm';
const CACHE_DIR = path.join('.cache', 'bhavcopy');
const MAX_ZIP_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const CONTINUITY_TOLERANCE = 0.01;

export interface BhavcopyBar extends OHLCVBar {
  ticker: string;
  /** Official previous close for the same series, used for basis continuity. */
  prevClose: number;
}

export interface BhavcopyWindow {
  /** Published sessions in ascending order. */
  dates: string[];
  /** ticker -> bars, ascending by date. */
  byTicker: Map<string, BhavcopyBar[]>;
}

type BhavcopyDeps = { fetch?: typeof fetch; cacheDirectory?: string; tickers?: ReadonlySet<string> };

function ymd(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new MarketDataError('INVALID_DATE', 'Expected valid YYYY-MM-DD');
  return date.replace(/-/g, '');
}

function cacheDirectory(options: BhavcopyDeps): string {
  return options.cacheDirectory ?? path.join(process.cwd(), CACHE_DIR);
}

/** Minimal ZIP reader: NSE ships one deflated CSV inside a small archive. */
export function unzipCsv(buffer: Buffer): Buffer {
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new MarketDataError('BHAVCOPY_INVALID', 'Bhavcopy response is not a ZIP archive');
  }
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 65_557);
  for (let i = buffer.length - 22; i >= floor; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new MarketDataError('BHAVCOPY_INVALID', 'ZIP end-of-central-directory not found');
  const entries = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new MarketDataError('BHAVCOPY_INVALID', 'Corrupt ZIP central directory');
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name.toLowerCase().endsWith('.csv')) {
      if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new MarketDataError('BHAVCOPY_INVALID', 'Corrupt ZIP local header');
      }
      const localName = buffer.readUInt16LE(localOffset + 26);
      const localExtra = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localName + localExtra;
      const end = start + compressedSize;
      if (end > buffer.length) throw new MarketDataError('BHAVCOPY_INVALID', 'ZIP entry is truncated');
      const data = buffer.subarray(start, end);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      throw new MarketDataError('BHAVCOPY_INVALID', 'Unsupported ZIP compression method ' + method);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new MarketDataError('BHAVCOPY_INVALID', 'ZIP archive has no CSV entry');
}

/** RFC-4180-ish row split; NSE names may contain commas inside quotes. */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (c === ',' || c === '\n')) {
      row.push(cell.trim());
      cell = '';
      if (c === '\n') {
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else if (c !== '\r') {
      cell += c;
    }
  }
  if (quoted) throw new MarketDataError('BHAVCOPY_INVALID', 'Malformed CSV quoting');
  if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows;
}

function number(value: string | undefined): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parse the UDiFF common-market bhavcopy into per-ticker bars. */
export function parseBhavcopy(text: string, date: string): Map<string, BhavcopyBar> {
  const rows = csvRows(text.replace(/^\uFEFF/, ''));
  const header = rows.shift();
  if (!header) throw new MarketDataError('BHAVCOPY_INVALID', 'Bhavcopy CSV is empty');
  const column = new Map(header.map((name, index) => [name, index]));
  const required = ['FinInstrmTp', 'TckrSymb', 'OpnPric', 'HghPric', 'LwPric', 'ClsPric', 'TtlTradgVol'];
  for (const name of required) {
    if (!column.has(name)) throw new MarketDataError('BHAVCOPY_INVALID', 'Bhavcopy CSV is missing ' + name);
  }
  const at = (row: string[], name: string) => {
    const index = column.get(name);
    return index === undefined ? undefined : row[index];
  };
  const out = new Map<string, BhavcopyBar>();
  const timestamp = Date.parse(date + 'T10:00:00+05:30');
  for (const row of rows) {
    if (at(row, 'FinInstrmTp') !== 'STK') continue;
    const ticker = String(at(row, 'TckrSymb') ?? '').trim().toUpperCase();
    if (!ticker) continue;
    const open = number(at(row, 'OpnPric'));
    const high = number(at(row, 'HghPric'));
    const low = number(at(row, 'LwPric'));
    const close = number(at(row, 'ClsPric'));
    const volume = number(at(row, 'TtlTradgVol'));
    const prevClose = number(at(row, 'PrvsClsgPric'));
    if (open === null || high === null || low === null || close === null || volume === null) continue;
    if (Math.min(open, high, low, close) <= 0 || high < Math.max(open, close) || low > Math.min(open, close)) continue;
    out.set(ticker, {
      ticker,
      date,
      timestamp,
      open,
      high,
      low,
      close,
      volume,
      prevClose: prevClose && prevClose > 0 ? prevClose : close,
    });
  }
  if (!out.size) throw new MarketDataError('BHAVCOPY_INVALID', 'Bhavcopy CSV contained no equity rows');
  return out;
}

const memory = new Map<string, BhavcopyBar[]>();
const pending = new Map<string, Promise<BhavcopyBar[] | null>>();

function serialise(bars: BhavcopyBar[]): string {
  return JSON.stringify(bars.map(bar => [
    bar.ticker, bar.date, bar.timestamp, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.prevClose,
  ]));
}

function deserialise(raw: string): BhavcopyBar[] {
  const rows = JSON.parse(raw) as unknown;
  if (!Array.isArray(rows)) return [];
  const bars: BhavcopyBar[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 9) continue;
    const [ticker, date, timestamp, open, high, low, close, volume, prevClose] = row;
    const bar: BhavcopyBar = {
      ticker: String(ticker).toUpperCase(),
      date: String(date),
      timestamp: Number(timestamp),
      open: Number(open),
      high: Number(high),
      low: Number(low),
      close: Number(close),
      volume: Number(volume),
      prevClose: Number(prevClose),
    };
    if (!bar.ticker || !/^\d{4}-\d{2}-\d{2}$/.test(bar.date)) continue;
    if (![bar.timestamp, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.prevClose].every(Number.isFinite)) continue;
    if (Math.min(bar.open, bar.high, bar.low, bar.close) <= 0 || bar.volume < 0) continue;
    bars.push(bar);
  }
  return bars;
}

async function readDisk(directory: string, date: string): Promise<BhavcopyBar[] | null> {
  try {
    const raw = await readFile(path.join(directory, date + '.json'), 'utf8');
    const bars = deserialise(raw);
    return bars.length ? bars : null;
  } catch {
    return null;
  }
}

async function writeDisk(directory: string, date: string, text: string): Promise<void> {
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, date + '.json'), text);
  } catch {
    // A read-only cache directory only costs a re-download, never correctness.
  }
}

async function fetchOne(date: string, options: BhavcopyDeps, signal?: AbortSignal): Promise<BhavcopyBar[] | null> {
  const fetcher = options.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const relay = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', relay, { once: true });
  try {
    const response = await fetcher(ARCHIVE_BASE + '/BhavCopy_NSE_CM_0_0_0_' + ymd(date) + '_F_0000.csv.zip', {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        Accept: '*/*',
        Referer: 'https://www.nseindia.com/all-reports',
      },
    });
    if (response.status === 404) return null; // holiday, or the day's file is not published yet
    if (!response.ok) throw new MarketDataError('BHAVCOPY_UNAVAILABLE', 'NSE bhavcopy returned HTTP ' + response.status);
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > MAX_ZIP_BYTES) throw new MarketDataError('BHAVCOPY_INVALID', 'Bhavcopy archive is unexpectedly large');
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_ZIP_BYTES) throw new MarketDataError('BHAVCOPY_INVALID', 'Bhavcopy archive is unexpectedly large');
    const parsed = parseBhavcopy(unzipCsv(buffer).toString('utf8'), date);
    const bars = [...parsed.values()];
    memory.set(date, bars);
    await writeDisk(cacheDirectory(options), date, serialise(bars));
    return bars;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof MarketDataError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new MarketDataError('BHAVCOPY_UNAVAILABLE', 'NSE bhavcopy download failed: ' + message.slice(0, 200));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', relay);
  }
}

/** Download one published session, reusing the disk cache. Null means holiday/not published. */
export async function loadBhavcopy(date: string, options: BhavcopyDeps = {}, signal?: AbortSignal): Promise<BhavcopyBar[] | null> {
  const hit = memory.get(date);
  if (hit) return hit;
  const running = pending.get(date);
  if (running) return running;
  const task = (async () => {
    const cached = await readDisk(cacheDirectory(options), date);
    if (cached) { memory.set(date, cached); return cached; }
    return fetchOne(date, options, signal);
  })();
  pending.set(date, task);
  try {
    return await task;
  } finally {
    pending.delete(date);
  }
}

function weekdayDates(endDate: string, count: number): string[] {
  const dates: string[] = [];
  let cursor = Date.parse(endDate + 'T00:00:00Z');
  while (dates.length < count) {
    const day = new Date(cursor).getUTCDay();
    if (day !== 0 && day !== 6) dates.push(new Date(cursor).toISOString().slice(0, 10));
    cursor -= 86_400_000;
  }
  return dates.reverse();
}

/**
 * Load a window of published sessions ending at `asOf`. A 404 is skipped
 * silently (trading holiday), so the returned dates are the sessions NSE
 * actually published.
 */
export async function loadBhavcopyWindow(
  asOf: string,
  sessions = 12,
  options: BhavcopyDeps = {},
  signal?: AbortSignal,
): Promise<BhavcopyWindow> {
  const candidates = weekdayDates(asOf, Math.max(1, Math.min(sessions, 400)));
  const dates: string[] = [];
  const byTicker = new Map<string, BhavcopyBar[]>();
  // NSE throttles aggressive clients; four concurrent archive reads is enough
  // to make the window fast without turning a scan into a burst.
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
    while (cursor < candidates.length) {
      const date = candidates[cursor++];
      try {
        const bars = await loadBhavcopy(date, options, signal);
        if (!bars?.length) continue;
        dates.push(date);
        for (const bar of bars) {
          if (options.tickers && !options.tickers.has(bar.ticker)) continue;
          const list = byTicker.get(bar.ticker) ?? [];
          list.push(bar);
          byTicker.set(bar.ticker, list);
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // One unavailable archive must not sink the whole sweep; the response
        // lists the sessions it actually appended.
      }
    }
  }));
  dates.sort();
  for (const bars of byTicker.values()) bars.sort((a, b) => a.date.localeCompare(b.date));
  return { dates, byTicker };
}

/**
 * Back-adjust a raw bhavcopy history onto the latest price basis.
 *
 * NSE's `PrvsClsgPric` is the raw previous close, so an ex-date shows up as a
 * large one-day price drop plus a roughly inverse volume jump (same turnover,
 * more shares). That pair is a much better corporate-action signal than price
 * alone: a news crash can drop 20% without multiplying the share count.
 * The adjustment factor is the observed close/previous-close ratio, so it
 * carries that day's residual market move; this is a screening approximation,
 * not an exchange-certified adjustment.
 */
export function adjustBhavcopySeries(bars: readonly BhavcopyBar[]): { bars: OHLCVBar[]; actions: { date: string; factor: number }[] } {
  const sorted = [...bars].sort((a, b) => a.date.localeCompare(b.date));
  const out: OHLCVBar[] = sorted.map(({ ticker: _ticker, prevClose: _prevClose, ...bar }) => ({ ...bar }));
  const actions: { date: string; factor: number }[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1];
    const current = sorted[i];
    if (!(previous.close > 0) || !(current.prevClose > 0)) continue;
    const priceRatio = current.close / current.prevClose;
    const volumeRatio = previous.volume > 0 ? current.volume / previous.volume : 1;
    // A split/bonus divides the price and multiplies the share count, leaving
    // turnover roughly unchanged. Require both signatures before rescaling.
    const likelyAction = priceRatio < 0.9 && volumeRatio > 1.2 && Math.abs(priceRatio * volumeRatio - 1) < 0.4;
    if (!likelyAction) continue;
    for (let j = 0; j < i; j++) {
      out[j].open *= priceRatio;
      out[j].high *= priceRatio;
      out[j].low *= priceRatio;
      out[j].close *= priceRatio;
      out[j].volume = volumeRatio > 0 ? out[j].volume * volumeRatio : out[j].volume;
    }
    actions.push({ date: current.date, factor: priceRatio });
  }
  return { bars: out, actions };
}


/**
 * Append bhavcopy sessions to a cached series. Fails closed when the official
 * previous close disagrees with the cached close: that is the signature of a
 * split/bonus re-base, and splicing two bases would corrupt every indicator.
 */
export function overlayBhavcopy(symbol: Pick<SymbolMetaLike, 'id' | 'ticker'>, base: MarketSeries, window: BhavcopyWindow, asOf: string, ticker?: string): MarketSeries {
  const last = base.bars[base.bars.length - 1];
  const overlay = (window.byTicker.get((ticker ?? symbol.ticker).toUpperCase()) ?? [])
    .filter(bar => bar.date > last.date && bar.date <= asOf)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!overlay.length) return base;

  const first = overlay[0];
  if (last.close > 0 && first.prevClose > 0) {
    const drift = Math.abs(first.prevClose / last.close - 1);
    if (drift > CONTINUITY_TOLERANCE) {
      throw new MarketDataError(
        'OUT_OF_COVERAGE',
        'Cached ' + last.date + ' close ' + last.close + ' disagrees with NSE bhavcopy previous close ' + first.prevClose
        + ' (' + (drift * 100).toFixed(1) + '%); the cached series is on an older corporate-action basis. Refresh this symbol from the provider.',
      );
    }
  }

  const appended: OHLCVBar[] = overlay.map(({ ticker: _ticker, prevClose: _prevClose, ...bar }) => bar);
  const bars = [...base.bars, ...appended];
  const evidence: ProviderEvidence = {
    source: 'NSE_BHAVCOPY_OVERLAY',
    adjustment: base.provenance.adjustment + ' with an unadjusted NSE bhavcopy tail',
    freshness: 'bhavcopy-overlay',
    calendarVersion: 'nse-bhavcopy-eod',
    warnings: [
      ...base.provenance.warnings,
      'Last ' + appended.length + ' session(s) appended from official NSE bhavcopy (' + first.date + '..' + appended[appended.length - 1].date + '); provisional screening data, not a provider-adjusted series',
      'Bhavcopy closes are exchange EOD prices and are not split/bonus-adjusted; basis continuity was checked against the cached close',
    ],
    cache: {
      hit: true,
      incremental: false,
      candleRequests: 0,
      requestedFrom: null,
      requestedTo: null,
      changedBars: appended.length,
      firstDate: base.provenance.cache?.firstDate ?? base.bars[0].date,
      lastDate: appended[appended.length - 1].date,
      bars: bars.length,
      lastFetchAt: new Date().toISOString(),
    },
  };
  return snapshotSeries(symbol.id, bars, { mode: 'real', asOf }, 'real', new Date().toISOString(), evidence);
}

interface SymbolMetaLike { id: number; ticker: string }
