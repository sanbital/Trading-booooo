import {publicFeed,risk} from './evidence.ts'
// Only a main-branch analysis job can read public market data or append reports.
// Never accept an arbitrary URL, SQL, exchange credential or order instruction.
import { createRemoteJWKSet, jwtVerify } from 'npm:jose@5.10.0'
const issuer = 'https://token.actions.githubusercontent.com'
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'))
const repo = 'sanbital/Trading-booooo'
const version = 'precision-1.4.0'
const out = (x: unknown,status=200) => Response.json(x,{status,headers:{'cache-control':'no-store'}})
async function db(path:string, body?:unknown) {
  const secret = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const response = await fetch(Deno.env.get('SUPABASE_URL')+'/rest/v1/'+path,{
    method:body?'POST':'GET',redirect:'error',headers:{apikey:secret,Authorization:'Bearer '+secret,
    'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(12000)})
  if(!response.ok)throw Error('db-'+response.status)
  return body?true:response.json()
}
const U='https://api.upbit.com/v1/', F='https://fapi.binance.com/fapi/v1/'
const fixed:Record<string,string>={
  b_all:F+'ticker/24hr',taxonomy:F+'exchangeInfo',b_info:F+'exchangeInfo',u_all:U+'ticker/all?quote_currencies=KRW',
  u_info:U+'market/all?is_details=true', fear:'https://api.alternative.me/fng/',
  global:'https://api.coingecko.com/api/v3/global',trending:'https://api.coingecko.com/api/v3/search/trending',
  nq:'https://query1.finance.yahoo.com/v8/finance/chart/NQ%3DF?interval=1d&range=5d',
  dxy:'https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1d&range=5d',
  calendar:'https://nfs.faireconomy.media/ff_calendar_thisweek.json',
  sectors:'https://api.coingecko.com/api/v3/coins/categories'
}
const ratios:Record<string,string> = {oi:'openInterestHist',ratio:'globalLongShortAccountRatio',
 top:'topLongShortAccountRatio',pos:'topLongShortPositionRatio',taker:'takerlongshortRatio'}
function url([key,s,frame,end,n]:[string,string,string,number,number]) {
 if(Object.hasOwn(fixed,key))return fixed[key]
 if(!/^[A-Z0-9]{1,24}$/.test(s))throw Error('market')
 const symbol=s+'USDT'
 if(key==='btcTape' && s==='BTC' && Number.isSafeInteger(end) && end>0){
   if(frame==='start' && end>Date.now()-3*3600000 && end<=Date.now()-3600000)
     return F+'aggTrades?symbol=BTCUSDT&limit=1000&startTime='+end+'&endTime='+(end+3599999)
   if(frame==='next')return F+'aggTrades?symbol=BTCUSDT&limit=1000&fromId='+end
   throw Error('tape range')
 }
 if(key==='depth')return F+'depth?symbol='+symbol+'&limit=100'
 if(key==='book')return U+'orderbook?markets=KRW-'+s
 if(key==='perpindex')return F+'premiumIndex?symbol='+symbol
 if(key==='basis5m')return 'https://fapi.binance.com/futures/data/basis?pair='+symbol+'&contractType=PERPETUAL&period=5m&limit=3'
 if(key==='spot')return 'https://api.binance.com/api/v3/ticker/price?symbol='+symbol
 if(key==='funding')return F+'fundingRate?symbol='+symbol+'&limit=500'+(end?'&endTime='+Number(end):'')
 if(Object.hasOwn(ratios,key))return 'https://fapi.binance.com/futures/data/'+ratios[key]+'?symbol='+symbol+'&period=1h&limit=30'
 if(!Number.isSafeInteger(end)||end<1500000000000||!Number.isSafeInteger(n)||n<1||n>1500||
   !['1m','5m','15m','1h','4h','1d'].includes(frame))throw Error('range')
 if(key==='b')return F+'klines?symbol='+symbol+'&interval='+frame+'&limit='+n+'&endTime='+(end-1)
 if(key==='u'&&n<=200){
   const kind=frame==='1d'?'days':'minutes/'+(frame==='4h'?240:frame==='1h'?60:parseInt(frame))
   return U+'candles/'+kind+'?market=KRW-'+s+'&count='+n+'&to='+encodeURIComponent(new Date(end).toISOString())
 }
 throw Error('invalid')
}
async function market(q:Parameters<typeof url>[0]){
 try{
  if(q[0]==='feed')return await publicFeed(q[1],q[2]||'')
  const r=await fetch(url(q),{redirect:'error',signal:AbortSignal.timeout(12000),headers:{Accept:'application/json','User-Agent':'Mozilla/5.0 (compatible; MarketResearch/1.0)'}})
  if(!r.ok){await r.body?.cancel();return {error:r.status}}
  const x=await r.json()
  if(q[0]==='btcTape')return x.map((v:any)=>[v.a,v.T,+v.p,+v.q,v.m])
  if(q[0]==='b')return x.map((v:any[])=>[v[0],+v[1],+v[2],+v[3],+v[4],+v[5],+v[7],+v[9]])
  if(q[0]==='u')return x.reverse().map((v:any)=>[Date.parse(v.candle_date_time_utc+'Z'),v.opening_price,v.high_price,v.low_price,v.trade_price,v.candle_acc_trade_volume,v.candle_acc_trade_price,null])
  if(q[0]==='taxonomy')return x.symbols.filter((a:any)=>a.status==='TRADING'&&a.contractType==='PERPETUAL'&&a.quoteAsset==='USDT').map((a:any)=>[a.symbol,a.underlyingSubType||[]])
  if(q[0]==='b_info')return x.symbols.filter((a:any)=>a.status==='TRADING'&&a.contractType==='PERPETUAL'&&a.quoteAsset==='USDT').map((a:any)=>[a.symbol,a.filters])
  if(q[0]==='sectors')return x.slice(0,30).map((a:any)=>[a.name,a.market_cap_change_24h,a.volume_24h])
  return x
 }catch{return {error:'source_unavailable'}}
}
Deno.serve(async req=>{
 if(req.method!=='POST')return out({},405)
 let identity
 try{
  const {payload:p}=await jwtVerify(req.headers.get('x-precision-id')||'',keys,{
   issuer,audience:'precision-analysis-v1',algorithms:['RS256'],clockTolerance:15})
  if(p.repository!==repo || String(p.repository_id)!=='1305483278'||p.ref!=='refs/heads/main'||
     p.workflow_ref!==repo+'/.github/workflows/precision-analysis.yml@refs/heads/main'||
     !['schedule','workflow_dispatch'].includes(String(p.event_name))||!p.run_id||!p.sha)throw Error()
  identity=p
 }catch{return out({error:'identity'},401)}
 try{
  const body=await req.json()
  if(body.op==='risk')return out(await risk(body.scenario))
  if(body.op==='data'&&Array.isArray(body.queries)&&body.queries.length>0&&body.queries.length<=6)
    return out(await Promise.all(body.queries.map(market)))
  if(body.op==='analogues'){
   const {market,cursor,until}=body
   if(typeof market!=='string'||!/^[bu]:[A-Z0-9]{1,24}$/.test(market)||
      !Number.isSafeInteger(cursor)||cursor<0||!Number.isSafeInteger(until)||
      until>Date.now()+60000||until<Date.now()-3900000)return out({},400)
   const hour=3600000
   return out(await db('precision_observations?select=id,run_id,saved_ms,asset,btc&eligible=is.true'+
     '&market=eq.'+encodeURIComponent(market)+'&id=gt.'+cursor+'&saved_ms=gte.'+(until-9000*hour)+
     '&saved_ms=lte.'+(until-120*hour)+'&order=id.asc&limit=100'))
  }
  if(['hourly_baseline','route_previous','fractal100','scenario_picks'].includes(body.op)){
   const at=body.at
   if(!Number.isSafeInteger(at)||at%3600000!==0||at>Date.now()||at<Date.now()-7200000)return out({},400)
   if(body.op==='scenario_picks'){
    const [locks,trials,saved,due]=await Promise.all([
     db('precision_locked_paths?select=selection&anchor_ms=lte.'+at+'&order=anchor_ms.desc&limit=1'),
     db('precision_path_trials?select=anchor_ms,hours,hits&until_ms=lte.'+at+'&order=anchor_ms.desc,hours.asc&limit=1000'),
     db('precision_scenario_forecasts?select=forecast&anchor_ms=eq.'+at),
     db('precision_scenario_pending?select=run_id,hours,forecast&until_ms=lte.'+at+
      '&anchor_ms=gte.'+(at-20999*3600000)+'&order=until_ms.asc,run_id.asc&limit=8')
    ])
    return out({current:saved[0]?.forecast??null,due,locks,trials})
   }
   if(body.op==='fractal100'){
    return out(await db('precision_fractal100?select=anchor_ms,run_id,analysis&anchor_ms=lte.'+at+
     '&order=anchor_ms.desc&limit=1'))
   }
   if(body.op==='route_previous'){
    return out(await db('precision_route_history?select=market,anchor_ms,run_id,comparison&anchor_ms=lt.'+at+
     '&anchor_ms=gte.'+(at-24*3600000)+'&order=anchor_ms.desc,market.asc&limit=1000'))
   }
   return out(await db('precision_hourly_baseline?select=market,run_id,analysis&anchor_ms=eq.'+at))
  }
  if(body.op==='candle_baseline'){
   const at=body.at
   if(!Number.isSafeInteger(at)||at%900000!==0||at>Date.now()||at<Date.now()-7200000)return out({},400)
   const [lock]=await db('precision_candle_routes?select=run_id&anchor_ms=eq.'+at)
   if(!lock)return out(null)
   const [row]=await db('precision_runs?select=run_id,report&run_id=eq.'+encodeURIComponent(lock.run_id))
   if(row?.report?.candle_route?.data?.at!==at)return out({},409)
   const {candle_route,wave_audit,conditional,fractal_first,wave_actuals,weighted}=row.report
   return out({candle_route,wave_audit,conditional,fractal_first,wave_actuals,
    weighted:{'b:BTC':weighted['b:BTC']},candle_baseline_run:lock.run_id})
  }
  if(body.op==='snapshot'){
   if(!/^[0-9]+-[0-9]+$/.test(body.source)||!/^[A-Z0-9]{1,20}$/.test(body.symbol)||body.symbol==='BTC')
    return out({error:'invalid source'},400)
   const [old]=await db('precision_runs?select=report&status=eq.ERROR&policy_version=eq.'+version+
     '&valid_until=gt.now&run_id=eq.'+encodeURIComponent(body.source))
   if(!old)return out({error:'snapshot unavailable'},404)
   const rows=old.report.candidates.filter((c:any)=>['b:BTC','b:'+body.symbol].includes(c.market))
   if(rows.length!==2)return out({error:'snapshot incomplete'},422)
   return out({...old.report,candidates:rows})
  }
  if(body.op==='context'){
   const [policy,extra]=await Promise.all([db('precision_policies?version=eq.'+version+'&select=policy'),
    db('precision_evidence?observed_at=lte.now&valid_until=gt.now&order=observed_at.asc')])
   return out({policy:policy[0].policy,extra})
  }
  if(body.op==='store'){
   const report=body.report
   if(!report || report.version!==version || !Array.isArray(report.candidates) ||
      !Array.isArray(report.recommendations) || JSON.stringify(report).length>3500000) return out({},400)
   const policy=(await db('precision_policies?version=eq.'+version+'&select=policy'))[0].policy
   const at=Date.parse(report.as_of)
   if(!Number.isFinite(at)||at>Date.now()+60000||Date.now()-at>3900000)return out({error:'stale'},400)
   const approved=report.candidates.filter((c:any)=>c.decision==='PASS')
   const wavesComplete = (row:any) => policy.frames.every((tf:string) => {
    const wave = row?.frames?.[tf]?.elliott
    const count = wave?.count
    return wave?.state==='후보' && Array.isArray(wave.pivots) &&
      [2,3,4,5].includes(count?.legs) && wave.pivots.length>=count.legs+1 &&
      ['상승','하락'].includes(count.direction) && Number.isFinite(count.reference) &&
      count.scenario && count.alternative && count.reference_rule &&
      Number.isFinite(count.ratios?.wave2)
   })
   const pathsComplete = (row:any) => {
    const replay = row?.replay ?? row?.benchmark
    const s = replay?.scenario
    if(s?.basis!=='interval_close'||s.forecast!=='unranked'||
       JSON.stringify(s.minutes)!==JSON.stringify(policy.scenario.minutes)||
       !/^[UDF]{4}$/.test(s.candidate)||s.all?.n!==replay.n||
       !(s.train?.n>=policy.thresholds.minimum_cases&&s.holdout?.n>=10&&
         s.train.n+s.holdout.n===s.all.n)) return false
    const allCounts = {...s.train.counts}
    for(const [key,n] of Object.entries<number>(s.holdout.counts??{}))
      allCounts[key]=(allCounts[key]??0)+n
    if(Object.keys(allCounts).length!==Object.keys(s.all.counts??{}).length||
       Object.keys(allCounts).some(k=>allCounts[k]!==s.all.counts[k])||
       s.train.counts?.[s.candidate]!==Math.max(...Object.values<number>(s.train.counts??{})))return false
    return [s.train,s.holdout,s.all].every(part=>{
     const pairs=Object.entries<number>(part.counts??{})
     if(pairs.some(([k,n])=>!/^[UDF]{4}$/.test(k)||!Number.isInteger(n)||n<=0)||
        pairs.reduce((a,[,n])=>a+n,0)!==part.n||part.steps?.length!==4)return false
     let eligible=part.n
     for(let i=0;i<4;i++){
      const step=part.steps[i]
      const cumulative=pairs.reduce((a,[k,n])=>a+(k.startsWith(s.candidate.slice(0,i+1))?n:0),0)
      const individual=pairs.reduce((a,[k,n])=>a+(k[i]===s.candidate[i]?n:0),0)
      if(step?.eligible!==eligible||step.cumulative!==cumulative||step.individual!==individual||
         (eligible?(!Number.isFinite(step.conditional)||Math.abs(step.conditional-cumulative/eligible)>1e-9)
          :step.conditional!==null))return false
      eligible=cumulative
     }
     return part.full===eligible&&Number.isFinite(part.frequency)&&Math.abs(part.frequency-eligible/part.n)<1e-9
    })
   }
   const joint = (row:any) => {
    const proof=row?.metrics?.integrated, obs=row?.observation, r=row?.replay??row?.benchmark
    const cfg=policy.matching, hour=3600000
    if(!proof||!obs||!r||proof.method!==cfg.method||obs.method!==cfg.method||
       obs.at!==at||obs.market!==row.market||proof.market!==row.market||
       proof.state!=='ready'||proof.missing?.length!==0||obs.missing?.length!==0||
       JSON.stringify(proof.frames)!==JSON.stringify(policy.frames)||
       !policy.frames.every((tf:string)=>['wave','fib','gann','profile','structure','pattern','momentum','volume','path']
          .every(k=>Object.keys(obs.groups?.[tf+'/'+k]??{}).length>0))||
       !['book','flow','environment',...(row.market.endsWith(':BTC')?[]:['relative'])]
          .every(k=>Object.keys(obs.groups?.[k]??{}).length>0))return false
    const n=proof.train+proof.holdout
    if(!(n===r.n&&proof.train>=policy.thresholds.minimum_cases&&proof.train<=cfg.caps[0]&&
         proof.holdout>=10&&proof.holdout<=cfg.caps[1]&&r.scenario?.train?.n===proof.train&&
         r.scenario?.holdout?.n===proof.holdout&&proof.split===at-cfg.holdout_days*24*hour&&
         proof.starts?.length===n&&proof.runs?.length===n&&new Set(proof.runs).size===n&&
         proof.max_group?.length===n&&proof.max_group.every((x:number)=>Number.isFinite(x)&&x>=0&&x<=policy.thresholds.max_distance)&&
         JSON.stringify(proof.starts)===JSON.stringify(r.observations)))return false
    return proof.starts.every((t:number,i:number)=>Number.isSafeInteger(t)&&t%hour===0&&
      t+120*hour<=at&&(i<proof.train?t+cfg.forward_hours*hour<proof.split:t>=proof.split)&&
      proof.starts.slice(0,i).every((p:number)=>Math.abs(t-p)>=policy.thresholds.min_gap_hours*hour))
   }
   const benchmark = report.candidates.find((row:any)=>row.market==='b:BTC')
   for(const c of approved){
    if(!joint(benchmark)||!joint(c)||c.checklist?.['26_통합표본검증']?.state!=='완료')
      return out({error:'integrated_history'},422)
    if(!pathsComplete(benchmark)||!pathsComplete(c)||c.checklist?.['25_전체경로사전검증']?.state!=='완료')
      return out({error:'scenario'},422)
    if(!wavesComplete(benchmark)||!wavesComplete(c)||c.checklist?.['24_엘리엇파동']?.state!=='완료')
      return out({error:'elliott'},422)
    const t=policy.thresholds, s=c.replay
    const e=c.plan?.stop_evidence
    if(!e || e.method!=='structure_first_v1'||e.method!==policy.stop_lock?.method||
       e.stop!==c.plan.stop||e.pivot!==c.plan.invalidation||!(e.training_n>=t.minimum_cases)||
       !['anchor','fib','trend','volume','atr','adverse_4h_median','stop','pivot','reference_close']
         .every(k=>Number.isFinite(e[k]))||!e.candle) return out({error:'stop_lock'},422)
    if(!Object.keys(policy.checklist).every(k=>['완료','해당 없음'].includes(c.checklist?.[k]?.state)&&c.checklist[k].missing.length===0)
      || !s || !(s.n>=t.minimum_cases&&s.ev>0&&s.conditional_ev>0&&s.tp_given_fill[0]>=t.min_tp1_given_fill&&
         s.direct_stop_given_fill<=t.max_direct_stop_given_fill&&s.holdout>0&&s.stable===true&&
         c.plan.rr>=t.min_reward_risk&&c.plan.confluence.length>=t.min_independent_reasons))return out({error:'gate'},422)
   }
   if(JSON.stringify(report.recommendations)!==JSON.stringify(approved.map((c:any)=>c.market)))return out({},422)
   const run_id=identity.run_id+'-'+identity.run_attempt
   await db('precision_runs',{run_id,policy_version:version,code_sha:identity.sha,as_of:report.as_of,
    valid_until:new Date(at+3900000).toISOString(),status:report.error?'ERROR':approved.length?'PASS':'HOLD',report})
   return out({run_id})
  }
  return out({},400)
 }catch(e){return out({error:String(e).match(/db-\d+/)?.[0]||'invalid_response'},502)}
})
