import { StrategyAST, SymbolMeta } from '../../shared/strategy/types';
import { filterSymbolsByUniverse, getSymbolById, MarketUniverseType, UNIVERSE_OPTIONS } from '../data/symbols';
import { getMarketSeries,loadMarketSeries,MarketSeries,LoadMarketOptions,MarketDataError,getCachedMarketSeries } from '../data/marketSeries';
import { resolveObservedUniverse, forEachMarketSymbol, type ObservedUniverse } from '../data/observedUniverse';
import { readObservedDates } from '../data/candleStore';
import { loadBhavcopyWindow, overlayBhavcopy, type BhavcopyWindow } from '../data/bhavcopy';
import { getDataMode } from '../data/marketSeries';
import { calculateAllIndicators } from './indicators';
import { evaluateCondition, evaluateConditionMatch } from './rules';
import { legacyOutputNames } from '../../shared/strategy/registry';

/** Near matches are ranked by score and capped independently of match pagination. */
export const NEAR_MATCH_LIMIT = 10;

export interface ScanRuleDiagnostic {rule:string;ruleIndex?:number;actualLeft:number|null;actualRight:number|null;matchedIndex?:number;matchedDate?:string;currentActualLeft?:number|null;currentActualRight?:number|null;}
export interface ScanMatchResult{symbolId:number;ticker:string;name:string;sector:string;lastDate:string;lastClose:number;currency?:'INR';changePercent:number;score?:number;matchedRules:ScanRuleDiagnostic[];unmatchedRules?:ScanRuleDiagnostic[];indicatorValues:Record<string,number>;provenance:MarketSeries['provenance'];}
export interface UniverseScanResponse{mode:'demo'|'real';universe:string;scanned:number;matched:number;scannedAt:string;dataSource:string;matches:ScanMatchResult[];nearMatches:ScanMatchResult[];requested:number;attempted:number;succeeded:number;unavailable:number;failed:number;asOf?:string;offset:number;symbolOffset:number;limit:number;errors:{symbolId:number;code:string;message:string;ticker?:string}[];sourceCoverage:Record<string,number>;warnings:string[];observationDates?:{earliest:string;latest:string;staleSymbols:number};membership?:Omit<ObservedUniverse,'symbols'>;status?:'complete'|'partial'|'unavailable';}
export interface ScanOptions extends LoadMarketOptions{offset?:number;limit?:number;maxSymbols?:number;symbolOffset?:number;onProgress?:(stage:string, counts?:{processed:number;total:number})=>void;/** Evaluate only durable cached bars; never contact a provider. */cacheOnly?:boolean;/** Use the full configured catalog instead of the per-universe evaluation cap. */skipUniverseCap?:boolean;/** Append official NSE bhavcopy sessions to the cached history for a current screen. */bhavcopyOverlay?:boolean;/** Evaluate exactly these catalog symbol ids instead of a universe. */symbolIds?:number[];/** A forced refresh must come from the broker feed, not a delayed fallback. */requireAngel?:boolean;}

function universe(name:string):SymbolMeta[]{
  const aliases:Record<string,string>={NIFTY50:'NIFTY_50',BANKNIFTY:'BANK_NIFTY',INDICES:'POPULAR_INDICES'};
  const normalized=aliases[name.toUpperCase()]||name.toUpperCase();
  if(!UNIVERSE_OPTIONS.some(u=>u.id===normalized))throw new MarketDataError('INVALID_UNIVERSE','Unknown universe');
  return filterSymbolsByUniverse(normalized as MarketUniverseType).map(s=>({...s}));
}

function initialize(name:string,symbols:SymbolMeta[],o:ScanOptions):UniverseScanResponse{
  const limit=o.limit??35,offset=o.offset??0;
  if(!Number.isInteger(limit)||limit<1||limit>500||!Number.isInteger(offset)||offset<0)throw new Error('Invalid pagination');
  return{mode:o.mode??getDataMode(),universe:name,scanned:0,matched:0,scannedAt:new Date().toISOString(),dataSource:'PROVENANCE_PER_SYMBOL',matches:[],nearMatches:[],requested:symbols.length,attempted:0,succeeded:0,unavailable:0,failed:0,asOf:o.asOf,offset,symbolOffset:o.symbolOffset??0,limit,errors:[],sourceCoverage:{},warnings:['Current membership survivorship bias','Partial coverage; no live streaming','Licensing and provider entitlement unverified']};
}

function observed(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function diagnostics(strategy:StrategyAST,index:number,series:Record<string,(number|null)[]>,bars:MarketSeries['bars'],onlyMatched:boolean[]) {
  return strategy.rules.entry.flatMap((rule,i)=>{
    if(onlyMatched[i]===false)return[];
    const diagnostic=evaluateConditionMatch(rule,index,series,bars);
    const at=diagnostic.mostRecentMatchingIndex??index;
    return [{rule:rule.leftIndicator+' '+rule.operator+' '+(rule.rightIndicator??rule.rightValue),ruleIndex:i,actualLeft:observed(rule.leftValue??series[rule.leftIndicator]?.[at]),actualRight:rule.rightIndicator?observed(series[rule.rightIndicator]?.[at]):observed(rule.rightValue),matchedIndex:diagnostic.mostRecentMatchingIndex,matchedDate:diagnostic.mostRecentMatchingDate,currentActualLeft:observed(rule.leftValue??series[rule.leftIndicator]?.[index]),currentActualRight:rule.rightIndicator?observed(series[rule.rightIndicator]?.[index]):observed(rule.rightValue)}];
  });
}

function evaluate(sym:SymbolMeta,d:MarketSeries,strategy:StrategyAST,r:UniverseScanResponse,requiredBars=30):void{
  const bars=d.bars;
  if(bars.length<requiredBars)throw new MarketDataError('INSUFFICIENT_HISTORY','At least '+requiredBars+' bars required for this strategy; got '+bars.length);
  const series=calculateAllIndicators(bars,strategy.indicators);
  const i=bars.length-1;const last=bars[i];
  r.succeeded++;
  const dates=r.observationDates??{earliest:last.date,latest:last.date,staleSymbols:0};
  dates.earliest=dates.earliest<last.date?dates.earliest:last.date;
  dates.latest=dates.latest>last.date?dates.latest:last.date;
  if(d.provenance.freshness.startsWith('stale'))dates.staleSymbols++;
  r.observationDates=dates;
  r.sourceCoverage[d.provenance.source]=(r.sourceCoverage[d.provenance.source]||0)+1;

  // score is the fraction of entry rules satisfied at the latest completed bar.
  const ruleMatches=strategy.rules.entry.map(rule=>evaluateCondition(rule,i,series));
  const total=ruleMatches.length;
  const matchedCount=ruleMatches.filter(Boolean).length;
  const score=total>0?matchedCount/total:0;
  const allMatched=total>0&&matchedCount===total;
  const near=!allMatched&&total>1&&matchedCount>=total-1;
  if(!allMatched&&!near)return;

  const indicatorValues:Record<string,number>={};
  const entryReferences=new Set<string>();
  for(const rule of strategy.rules.entry){entryReferences.add(rule.leftIndicator);if(rule.rightIndicator)entryReferences.add(rule.rightIndicator);}
  for(const ind of strategy.indicators){
    // Only indicators actually referenced by this screen's entry rules are evidence.
    const outputs=legacyOutputNames(ind);
    if(!Object.keys(outputs).some(name=>entryReferences.has(name)))continue;
    const v=series[ind.id]?.[i];if(typeof v==='number'&&Number.isFinite(v))indicatorValues[ind.id]=v;
  }
  const result:ScanMatchResult={symbolId:sym.id,ticker:sym.ticker,name:sym.name,sector:sym.sector,lastDate:last.date,lastClose:last.close,currency:'INR',changePercent:(last.close/bars[i-1].close-1)*100,score,matchedRules:diagnostics(strategy,i,series,bars,ruleMatches),unmatchedRules:diagnostics(strategy,i,series,bars,ruleMatches.map(matched=>!matched)),indicatorValues,provenance:d.provenance};
  if(allMatched)r.matches.push(result);else r.nearMatches.push(result);
  if(allMatched)r.matched++;
}

function error(sym:SymbolMeta,e:unknown,r:UniverseScanResponse):void{
  const code=e instanceof MarketDataError?e.code:'EVALUATION_FAILED';
  if(['PROVIDER_UNAVAILABLE','OUT_OF_COVERAGE','INSUFFICIENT_HISTORY','PROVIDER_BUSY','IDENTITY_UNVERIFIED','PROVIDER_HTTP'].includes(code))r.unavailable++;
  else r.failed++;
  r.errors.push({symbolId:sym.id,ticker:sym.ticker,code,message:code==='PROVIDER_RATE_LIMITED'?'Angel One is busy. Try again in a minute.':e instanceof Error?e.message:'Scan failed'});
}

function validateStrategy(s:StrategyAST):void{if(!s||!Array.isArray(s.indicators)||!Array.isArray(s.rules?.entry))throw new Error('Invalid strategy');}

/**
 * Conservative warm-up requirement for the indicators the rules actually
 * reference. A symbol with 30 bars can be "evaluated" but a 250-bar low or a
 * 200-day SMA is still null, which silently turns into a zero-match result.
 */
function minimumBars(strategy:StrategyAST):number{
  let required=30;
  const bump=(value:unknown)=>{const n=Number(value);if(Number.isFinite(n)&&n>0)required=Math.max(required,Math.floor(n)+1);};
  for(const ind of strategy.indicators){
    const p=(ind.params??{}) as Record<string,unknown>;
    switch(ind.type){
      case 'RSI': bump(p.period); break;
      case 'RSI_SMA': bump(Number(p.rsiPeriod??14)+Number(p.period??14)); break;
      case 'RSI_TRENDLINE': bump(p.anchorMin??60); break; // maxSpan is a search ceiling, not a warm-up
      case 'PCT_ABOVE_LOW': case 'PCT_CHANGE': case 'SMA': case 'EMA': case 'VOLUME_SMA': case 'ATR': case 'SUPERTREND': bump(p.period); break;
      case 'MACD': bump(Number(p.slowPeriod??26)+Number(p.signalPeriod??9)); break;
      default:
        for(const value of Object.values(p)){if(typeof value==='number'&&value>0&&value<=500)bump(value);}
    }
  }
  const lookbacks=strategy.rules.entry.map(rule=>Number(rule.lookback?.bars??0)).filter(value=>Number.isFinite(value)&&value>0);
  if(lookbacks.length)required+=Math.max(...lookbacks);
  return required;
}

/**
 * A scan may evaluate a bounded subset of the resolved universe. maxSymbols is
 * an evaluation cap, never result pagination; the response warning says so.
 */
function evaluatedSymbols(symbols:SymbolMeta[],maxSymbols?:number,symbolOffset=0):SymbolMeta[]{
  const pool=symbolOffset>0?symbols.slice(Math.max(0,Math.floor(symbolOffset))):symbols;
  if(maxSymbols===undefined||!Number.isFinite(maxSymbols))return pool;
  const cap=Math.max(1,Math.min(Math.floor(maxSymbols),pool.length));
  return cap>=pool.length?pool:pool.slice(0,cap);
}

function rankNearMatches(r:UniverseScanResponse):void{
  r.nearMatches.sort((a,b)=>(b.score??0)-(a.score??0)||a.symbolId-b.symbolId);
  r.nearMatches=r.nearMatches.slice(0,NEAR_MATCH_LIMIT);
}

export function scanUniverse(strategy:StrategyAST,name='nifty50',limit=35,o:ScanOptions={}):UniverseScanResponse{
  validateStrategy(strategy);
  const required=minimumBars(strategy);
  const all=universe(name);
  const symbols=evaluatedSymbols(all,o.maxSymbols,o.symbolOffset);
  const r=initialize(name,symbols,{...o,limit});
  if(symbols.length<all.length)r.warnings.push('Evaluated the first '+symbols.length+' of '+all.length+' configured symbols (maxSymbols); this is not full coverage.');
  for(const sym of symbols){r.attempted++;try{evaluate(sym,getMarketSeries(sym.id,o),strategy,r,required);}catch(e){error(sym,e,r);}}
  r.scanned=r.attempted;
  r.matches=r.matches.slice(r.offset,r.offset+r.limit);
  rankNearMatches(r);
  return r;
}

export async function scanUniverseAsync(strategy:StrategyAST,name='nifty50',o:ScanOptions={}):Promise<UniverseScanResponse>{
  validateStrategy(strategy);
  const required=minimumBars(strategy);
  const requestedAsOf=o.asOf;
  const latestObserved=readObservedDates(1)[0];
  if(requestedAsOf&&latestObserved&&requestedAsOf>latestObserved)o={...o,asOf:latestObserved};
  const real=(o.mode??getDataMode())==='real';
  const customIds=Array.isArray(o.symbolIds)?[...new Set(o.symbolIds)]:null;
  const membership=real&&!customIds?await resolveObservedUniverse(name,{skipCap:o.skipUniverseCap===true||(o.symbolOffset??0)>0}):undefined;
  const resolvedSymbols=customIds?customIds.map(id=>({...getSymbolById(id)})):(membership?.symbols??universe(name));
  if(resolvedSymbols.length>2500)throw new MarketDataError('SCAN_BUDGET_EXCEEDED','Universe exceeds scan budget');
  const symbols=evaluatedSymbols(resolvedSymbols,o.maxSymbols,o.symbolOffset);
  const r=initialize(name,symbols,o);
  if(requestedAsOf&&latestObserved&&requestedAsOf>latestObserved)r.warnings.push('Requested asOf '+requestedAsOf+' is after the latest observed session '+latestObserved+'; the scan used '+latestObserved+' instead.');
  if(!symbols.length)r.warnings.push('The requested symbolOffset/page resolved zero symbols; nothing was evaluated. This is not a zero-match market result.');
  if(o.symbolOffset&&o.symbolOffset>0)r.warnings.push('symbolOffset '+o.symbolOffset+' paginates into the full configured catalog; this page is outside the universe\'s first capped page.');
  if(o.skipUniverseCap&&!['NSE','ALL'].includes(name.toUpperCase()))r.warnings.push('fullCatalog did not expand '+name+'; only NSE and ALL have a 200-symbol cap to remove. This result covers '+symbols.length+' symbols, not the whole market.');
  if(symbols.length<resolvedSymbols.length)r.warnings.push('Evaluated the first '+symbols.length+' of '+resolvedSymbols.length+' resolved symbols (maxSymbols); this is not full coverage.');
  if(customIds){
    r.universe='CUSTOM';
    r.requested=symbols.length;
    r.warnings.push('Scan evaluated '+symbols.length+' caller-supplied symbol id(s); universe membership and survivorship warnings do not apply.');
  }
  if(membership){
    const {symbols:_,...metadata}=membership;
    r.membership=metadata;r.requested=symbols.length+membership.unmapped.length;
    r.warnings=[...membership.warnings,...r.warnings,'Public delayed/end-of-day observations, not live streaming'];
    for(const missing of membership.unmapped){r.unavailable++;r.errors.push({symbolId:0,ticker:missing.ticker,code:'IDENTITY_UNVERIFIED',message:missing.reason});}
  }
  if(o.cacheOnly){
    // Full-catalog sweeps must not turn into one rate-limited provider request
    // per symbol (2s spacing at Angel means a 2,000-symbol refresh is ~1 hour).
    // Evaluate exactly what the durable cache holds and report the gaps.
    let scanAsOf=o.asOf??readObservedDates(1)[0];
    let bhavcopy:BhavcopyWindow|null=null;
    if(o.bhavcopyOverlay&&scanAsOf){
      try{
        bhavcopy=await loadBhavcopyWindow(scanAsOf,12,{},o.signal);
        if(bhavcopy.dates.length){
          // A bhavcopy date is the last *published* session; withholding today
          // keeps every symbol on the same as-of date instead of mixing one
          // exchange-close day across a handful of refreshed names.
          if(!o.asOf)scanAsOf=bhavcopy.dates[bhavcopy.dates.length-1];
        }else{
          r.warnings.push('NSE bhavcopy overlay requested but no published session could be loaded; this scan used cached bars only.');
        }
      }catch(error){
        bhavcopy=null;
        r.warnings.push('NSE bhavcopy overlay failed ('+(error instanceof Error?error.message:String(error)).slice(0,160)+'); this scan used cached bars only.');
      }
    }
    r.warnings.push('Cache-only scan: evaluated locally stored daily bars without contacting a provider; symbols with no cached bars are reported unavailable.');
    if(scanAsOf)r.warnings.push('Freshness is per symbol: bars older than '+scanAsOf+' are counted as stale and were NOT refreshed for this scan.');
    let overlaid=0;
    for(const sym of symbols){
      r.attempted++;
      if(r.attempted%250===0)o.onProgress?.('cached '+r.attempted+'/'+symbols.length,{processed:r.attempted,total:symbols.length});
      try{
        let series=getCachedMarketSeries(sym.id,{mode:'real',asOf:scanAsOf,freshSince:scanAsOf});
        if(bhavcopy&&scanAsOf){
          const mapped=series.provenance.providerSymbol?.startsWith('NSE_ALIAS:')?series.provenance.providerSymbol.slice('NSE_ALIAS:'.length):undefined;
          series=overlayBhavcopy(sym,series,bhavcopy,scanAsOf,mapped);
          if(series.provenance.source==='NSE_BHAVCOPY_OVERLAY')overlaid++;
        }
        const lastBar=series.bars[series.bars.length-1];
        if(scanAsOf&&lastBar){
          const gapDays=(Date.parse(scanAsOf)-Date.parse(lastBar.date))/86_400_000;
          if(gapDays>7)throw new MarketDataError('OUT_OF_COVERAGE','Last cached bar '+lastBar.date+' is '+Math.round(gapDays)+' days older than '+scanAsOf+'; excluded from a current screen');
        }
        evaluate(sym,series,strategy,r,required);
      }catch(e){error(sym,e,r);}
    }
    r.dataSource=overlaid?'NSE_BHAVCOPY_OVERLAY':'LOCAL_CANDLE_CACHE';
    if(overlaid){
      r.warnings.push('Appended official NSE bhavcopy sessions '+bhavcopy!.dates[0]+'..'+bhavcopy!.dates[bhavcopy!.dates.length-1]+' to '+overlaid+' cached series for a current screen. Bhavcopy rows are unadjusted exchange closes; candidates must be confirmed with a provider refresh.');
    }else if(bhavcopy?.dates.length){
      r.warnings.push('NSE bhavcopy window '+bhavcopy.dates[0]+'..'+bhavcopy.dates[bhavcopy.dates.length-1]+' was loaded, but no cached series needed a tail; no bhavcopy rows were appended.');
    }
  }else{
    await forEachMarketSymbol(symbols,async sym=>{r.attempted++;o.onProgress?.('scan '+r.attempted+'/'+symbols.length,{processed:r.attempted,total:symbols.length});try{const series=await loadMarketSeries(sym.id,o);if(o.requireAngel&&series.provenance.source!=='ANGEL_SMARTAPI')throw new MarketDataError('PROVIDER_UNAVAILABLE','Refresh fell back to '+series.provenance.source+' for '+sym.ticker+'; a forced refresh requires the broker feed, so this symbol was not evaluated');evaluate(sym,series,strategy,r,required);}catch(e){error(sym,e,r);}});
  }
  if(r.observationDates&&r.observationDates.earliest!==r.observationDates.latest)r.warnings.push('Latest observed dates vary across symbols: '+r.observationDates.earliest+' through '+r.observationDates.latest);
  r.asOf=r.observationDates?.latest??r.asOf??o.asOf;
  r.scanned=r.attempted;
  r.status=r.succeeded===0?'unavailable':r.succeeded===r.requested?'complete':'partial';
  if(!r.succeeded)r.warnings.push('No usable datasets; zero matches does not establish that no symbols meet the rules');
  r.matches.sort((a,b)=>a.symbolId-b.symbolId);
  r.matches=r.matches.slice(r.offset,r.offset+r.limit);
  rankNearMatches(r);
  return r;
}
