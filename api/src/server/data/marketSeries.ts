import { createHash } from 'node:crypto';
import { OHLCVBar } from '../../shared/strategy/types';
import { getSymbolById } from './symbols';
import { createYahooProvider, exchangeDate } from './yahooProvider';
import { getCandleCoverage, readCandles } from './candleStore';
export type DataMode='demo'|'real';
export class MarketDataError extends Error { constructor(public code:string,message:string){super(message);this.name='MarketDataError';} }
export interface LoadMarketOptions {mode?:DataMode;asOf?:string;start?:string;end?:string;allowStale?:boolean;signal?:AbortSignal;}
/** Cache provenance added alongside provider evidence; it never changes a price. */
export interface MarketCacheEvidence {hit:boolean;incremental:boolean;candleRequests:number;requestedFrom:string|null;requestedTo:string|null;changedBars:number;firstDate:string|null;lastDate:string|null;bars:number;lastFetchAt:string|null;}
export interface MarketSeries {bars:OHLCVBar[];provenance:{mode:DataMode;source:string;symbolId:number;asOf:string;fetchedAt:string;requestedRange:{start?:string;end?:string};actualRange:{start:string;end:string};adjustment:string;checksum:string;coverage:string;freshness:string;warnings:string[];calendarVersion:string;providerSymbol?:string;exchangeTimezone?:string;providerMarketTime?:string;cache?:MarketCacheEvidence;};}
export const DATA_LIMITATIONS=['Licensing and real provider entitlement unverified','Fee schedules unverified','Current universe membership has survivorship bias'];
export function getDataMode():DataMode {const m=process.env.DATA_MODE;if(m&&m!=='demo'&&m!=='real')throw new MarketDataError('INVALID_MODE','DATA_MODE must be demo or real');return m==='demo'?'demo':'real';}
export function validateDate(d:string):string {if(!/^\d{4}-\d{2}-\d{2}$/.test(d)||!Number.isFinite(Date.parse(d+'T00:00:00Z'))||new Date(d+'T00:00:00Z').toISOString().slice(0,10)!==d)throw new MarketDataError('INVALID_DATE','Expected valid YYYY-MM-DD');return d;}
export function validateBars(bars:OHLCVBar[]):OHLCVBar[]{if(!Array.isArray(bars)||!bars.length||bars.length>5000)throw new MarketDataError('INVALID_BARS','Empty or oversized dataset');let previous='';return bars.map(b=>{validateDate(b.date);if(b.date<=previous||![b.open,b.high,b.low,b.close,b.volume,b.timestamp].every(Number.isFinite)||Math.min(b.open,b.high,b.low,b.close)<=0||b.volume<0||b.high<Math.max(b.open,b.close)||b.low>Math.min(b.open,b.close)||b.low>b.high||exchangeDate(b.timestamp)!==b.date)throw new MarketDataError('INVALID_BARS','Invalid, duplicate or unsorted OHLCV');previous=b.date;return {...b};});}
export function generateDemoBars(id:number):OHLCVBar[]{getSymbolById(id);let date=new Date('2024-01-01T10:00:00Z');let close=100+id%500;const bars:OHLCVBar[]=[];while(date.toISOString().slice(0,10)<='2026-09-30'){if(date.getUTCDay()!==0&&date.getUTCDay()!==6){const i=bars.length;const open=close;close=Math.max(1,open*(1+Math.sin(id*13+i*7)*0.012));bars.push({date:date.toISOString().slice(0,10),timestamp:date.getTime(),open,close,high:Math.max(open,close)*1.015,low:Math.min(open,close)*0.985,volume:100000+((id*233+i*191)%900000)});}date=new Date(date.getTime()+86400000);}return bars;}
const cache=new Map<number,{bars:OHLCVBar[];time:number;fetchedAt:string;evidence?:ProviderEvidence}>();const pending=new Map<number,Promise<void>>();const TTL=300000;
// Provider is injected only by an explicitly entitled adapter, or offline tests. No broker authentication.
export interface ProviderEvidence {source:string;providerSymbol?:string;exchangeTimezone?:string;providerMarketTime?:string;adjustment:string;freshness:string;calendarVersion:string;warnings:string[];cache?:MarketCacheEvidence;}
export interface ProviderObservation {bars:OHLCVBar[];evidence:ProviderEvidence;fetchedAt?:string;}
export interface MarketProvider {name:string;load:(id:number,signal:AbortSignal)=>Promise<OHLCVBar[]|ProviderObservation>;deadlineMs?:number;}
let provider:MarketProvider|undefined;
export function configureMarketProvider(p?:MarketProvider):void{provider=p;providerInit=null;cache.clear();}
// Concurrent symbol loads must share one provider instance. Creating a provider
// per in-flight load caused a PROVIDER_CHANGED failure for the symbols that lost
// the race, which silently shrank a cold snapshot's coverage.
let providerInit:Promise<MarketProvider|undefined>|null=null;
async function namedProvider(name:string):Promise<MarketProvider|undefined>{if(name==='yahoo')return createYahooProvider();if(name==='angel')return (await import('./angelProvider')).createAngelProvider();return undefined;}
function chainedProvider(attempts:{provider:MarketProvider;timeoutMs:number}[]):MarketProvider{
 return{
  name:attempts.map(attempt=>attempt.provider.name).join('+'),
  deadlineMs:attempts.reduce((total,attempt)=>total+attempt.timeoutMs,0)+5_000,
  async load(id,signal){
   const failures:string[]=[];
   for(const attempt of attempts){
    if(signal.aborted)throw abortError(signal);
    const controller=new AbortController();
    const relay=()=>controller.abort(signal.reason);
    signal.addEventListener('abort',relay,{once:true});
    const timer=setTimeout(()=>controller.abort(new MarketDataError('PROVIDER_TIMEOUT',attempt.provider.name+' exceeded its '+attempt.timeoutMs+' ms budget')),attempt.timeoutMs);
    try{return await attempt.provider.load(id,controller.signal);}
    catch(error){if(signal.aborted)throw abortError(signal);failures.push(attempt.provider.name+': '+(error instanceof Error?error.message:String(error)).slice(0,160));}
    finally{clearTimeout(timer);signal.removeEventListener('abort',relay);}
   }
   throw new MarketDataError('PROVIDER_UNAVAILABLE','All configured market providers failed for symbol '+id+' ('+failures.join('; ')+')');
  }
 };
}
async function ensureMarketProvider():Promise<MarketProvider|undefined>{
 if(provider)return provider;
 if(!providerInit)providerInit=(async()=>{
  const names=[process.env.MARKET_PROVIDER,process.env.MARKET_FALLBACK_PROVIDER].map(value=>(value??'').trim().toLowerCase()).filter((value,index,all)=>!!value&&value!=='none'&&all.indexOf(value)===index);
  const attempts:{provider:MarketProvider;timeoutMs:number}[]=[];
  for(const name of names){const created=await namedProvider(name);if(created)attempts.push({provider:created,timeoutMs:name==='angel'?10_000:15_000});}
  if(!attempts.length)return undefined;
  return attempts.length===1?attempts[0].provider:chainedProvider(attempts);
 })();
 const created=await providerInit;
 if(created&&!provider)provider=created;
 return provider;
}
export function snapshotSeries(id:number,bars:OHLCVBar[],o:LoadMarketOptions,mode:DataMode,fetchedAt:string,evidence?:ProviderEvidence):MarketSeries{for(const d of [o.asOf,o.start,o.end])if(d)validateDate(d);if(o.start&&o.end&&o.start>o.end)throw new MarketDataError('INVALID_RANGE','Start exceeds end');const ist=new Date(Date.now()+19800000);let completed=new Date(Date.UTC(ist.getUTCFullYear(),ist.getUTCMonth(),ist.getUTCDate()));if(ist.getUTCHours()<15||(ist.getUTCHours()===15&&ist.getUTCMinutes()<30))completed.setUTCDate(completed.getUTCDate()-1);while(completed.getUTCDay()===0||completed.getUTCDay()===6)completed.setUTCDate(completed.getUTCDate()-1);const today=completed.toISOString().slice(0,10);const cutoff=[o.asOf,o.end,today].filter((d):d is string=>!!d).sort()[0];const selected=bars.filter(b=>b.date<=cutoff&&(!o.start||b.date>=o.start)).map(b=>Object.freeze({...b}));if(!selected.length)throw new MarketDataError('OUT_OF_COVERAGE','No bars at requested cutoff');const provenance:MarketSeries['provenance']={mode,source:mode==='demo'?'DETERMINISTIC_DEMO_V1':evidence?.source||provider?.name||'CACHED_REAL',symbolId:id,asOf:selected.at(-1)!.date,fetchedAt,requestedRange:{start:o.start,end:o.end||o.asOf},actualRange:{start:selected[0].date,end:selected.at(-1)!.date},adjustment:evidence?.adjustment||'unadjusted',checksum:createHash('sha256').update(JSON.stringify(selected)).digest('hex'),coverage:o.start&&selected[0].date>o.start?'partial':'available-history',freshness:mode==='demo'?'fixed-demo':evidence?.freshness||(Date.now()-Date.parse(fetchedAt)>TTL?'stale-observation':'cached-observation'),calendarVersion:evidence?.calendarVersion||'weekday-demo-v1',providerSymbol:evidence?.providerSymbol,exchangeTimezone:evidence?.exchangeTimezone,providerMarketTime:evidence?.providerMarketTime,cache:evidence?.cache,warnings:[...(mode==='real'&&evidence?evidence.warnings:DATA_LIMITATIONS),...(o.asOf&&o.asOf>today?['Requested asOf '+o.asOf+' is after the latest completed session '+today+'; bars end '+selected.at(-1)!.date]:[]),...(o.end&&o.end>today?['Requested end '+o.end+' is after the latest completed session '+today+'; bars end '+selected.at(-1)!.date]:[]),...(mode==='demo'?['Generated demo bars, not observed market data','Fixed 2024-01-01..2026-09-30 weekdays only']:[])]};Object.freeze(provenance.warnings);Object.freeze(provenance.actualRange);Object.freeze(provenance.requestedRange);Object.freeze(provenance);return Object.freeze({bars:Object.freeze(selected) as unknown as OHLCVBar[],provenance});}
export function getMarketSeries(id:number,o:LoadMarketOptions={}):MarketSeries{getSymbolById(id);const mode=o.mode??getDataMode();if(mode!=='demo'&&mode!=='real')throw new MarketDataError('INVALID_MODE','Mode must be demo or real');if(mode==='demo')return snapshotSeries(id,generateDemoBars(id),o,mode,'2026-09-30T10:00:00Z');const c=cache.get(id);if(!c||(Date.now()-c.time>TTL&&!o.allowStale))throw new MarketDataError('PROVIDER_UNAVAILABLE','No fresh real dataset cached');return snapshotSeries(id,c.bars,o,mode,c.fetchedAt,c.evidence);}

/** Drop the short-lived in-memory series so the next load must reach the provider. */
export function forgetMarketSeries(id:number):void{cache.delete(id);}

function cachedAdjustment(source:string|null):string{
 if(source==='YAHOO_PUBLIC_CHART')return 'Yahoo quote OHLC (split-adjusted by provider; not dividend total-return adjusted)';
 if(source==='ANGEL_SMARTAPI')return 'Provider-adjusted daily OHLCV from Angel One SmartAPI (split/bonus adjustments observed; dividend treatment unverified)';
 if(source==='NSE_BHAVCOPY')return 'NSE bhavcopy EOD history, approximately back-adjusted for splits/bonuses from observed price/volume signatures; not exchange-certified, not dividend-adjusted';
 return 'Provider-adjusted daily OHLCV from the local candle cache (adjustment basis not recorded)';
}
export interface CachedMarketOptions extends LoadMarketOptions{freshSince?:string;}
/**
 * Read-only series from the durable candle cache. This never resolves a
 * provider and never waits on the network: it is the fast path behind a
 * full-catalog cache-only scan, where the alternative is one rate-limited
 * provider request per symbol. A symbol with no cached bars fails closed with
 * OUT_OF_COVERAGE instead of silently downloading.
 */
export function getCachedMarketSeries(id:number,o:CachedMarketOptions={}):MarketSeries{
 getSymbolById(id);
 const mode=o.mode??getDataMode();
 if(mode==='demo')return getMarketSeries(id,o);
 const coverage=getCandleCoverage(id);
 const bars=coverage&&coverage.bars>0?readCandles(id,5000):[];
 if(!bars.length)throw new MarketDataError('OUT_OF_COVERAGE','No cached daily bars for symbol '+id);
 const fetchedAt=coverage?.fetchedAt??new Date(0).toISOString();
 const lastDate=coverage?.lastDate??bars[bars.length-1].date;
 const stale=!!o.freshSince&&lastDate<o.freshSince;
 const evidence:ProviderEvidence={
  source:coverage?.source||'LOCAL_CANDLE_CACHE',
  providerSymbol:coverage?.providerSymbol??undefined,
  adjustment:cachedAdjustment(coverage?.source??null),
  freshness:stale?'stale-local-cache':'local-cache',
  calendarVersion:'local-observed-sessions',
  warnings:['Read from the local candle cache; no provider request was made for this symbol',...(stale?['Last cached bar '+lastDate+' is older than the latest observed session '+o.freshSince]:[])],
  cache:{hit:true,incremental:false,candleRequests:0,requestedFrom:null,requestedTo:null,changedBars:0,firstDate:coverage?.firstDate??bars[0].date,lastDate,bars:bars.length,lastFetchAt:coverage?.fetchedAt??null},
 };
 return snapshotSeries(id,bars,o,'real',fetchedAt,evidence);
}
function abortError(signal:AbortSignal):Error{const reason=(signal as AbortSignal&{reason?:unknown}).reason;return reason instanceof Error?reason:new MarketDataError('REQUEST_ABORTED','The market request deadline was reached.');}
/** Never aborts the shared provider load: only this caller stops waiting. */
async function waitForLoad(p:Promise<void>,signal?:AbortSignal):Promise<void>{if(!signal)return p;if(signal.aborted)throw abortError(signal);let onAbort=()=>{};const aborted=new Promise<never>((_,reject)=>{onAbort=()=>reject(abortError(signal));signal.addEventListener('abort',onAbort,{once:true});});try{await Promise.race([p,aborted]);}finally{signal.removeEventListener('abort',onAbort);}}
export async function loadMarketSeries(id:number,o:LoadMarketOptions={}):Promise<MarketSeries>{getSymbolById(id);for(const d of [o.asOf,o.start,o.end])if(d)validateDate(d);if(o.signal?.aborted)throw abortError(o.signal);const mode=o.mode??getDataMode();if(mode==='demo')return getMarketSeries(id,o);const c=cache.get(id);if(c&&(Date.now()-c.time<=TTL||o.allowStale))return getMarketSeries(id,o);const selectedProvider=await ensureMarketProvider();if(!selectedProvider)throw new MarketDataError('PROVIDER_UNAVAILABLE','Set MARKET_PROVIDER=yahoo or angel to enable observed research data; no demo fallback');let p=pending.get(id);if(!p){if(pending.size>=8)throw new MarketDataError('PROVIDER_BUSY','Outbound concurrency budget exhausted');const controller=new AbortController();p=(async()=>{let timer:ReturnType<typeof setTimeout>|undefined;try{const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new MarketDataError('PROVIDER_TIMEOUT','Provider deadline exceeded'));},selectedProvider.deadlineMs??5000);});const observation=await Promise.race([selectedProvider.load(id,controller.signal),timeout]);const bars=validateBars(Array.isArray(observation)?observation:observation.bars);const evidence=Array.isArray(observation)?undefined:observation.evidence;if(provider!==selectedProvider)throw new MarketDataError('PROVIDER_CHANGED','Provider changed during load');cache.set(id,{bars,evidence,time:Date.now(),fetchedAt:!Array.isArray(observation)&&observation.fetchedAt?observation.fetchedAt:new Date().toISOString()});while(cache.size>64)cache.delete(cache.keys().next().value!);}finally{if(timer)clearTimeout(timer);}})();pending.set(id,p);}try{await waitForLoad(p,o.signal);return getMarketSeries(id,o);}finally{if(pending.get(id)===p)pending.delete(id);}}
