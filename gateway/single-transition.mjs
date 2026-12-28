import {createHash} from 'node:crypto';
const commitment='befd8b77d75e4e73a2d3503f1c817b4f00ef88be1d3a0291d9a4614ac2b90c74';
const identifier='tb-manual-'+commitment.slice(0,20);
const api='/fapi/v1/';
const yes=x=>String(x)==='true';
const check=(ok,reason)=>{if(!ok) throw Object.assign(Error(reason),{reason})};
export function validTerms({symbol,price,profit,stop,until,before}) {
  return createHash('sha256').update(JSON.stringify([symbol,price,profit,stop,until,before])).digest('hex')===commitment;
}
export function bind(t,account,algos) {
  const positions=account.positions.filter(p=>p.symbol===t.symbol && Number(p.positionAmt)!==0);
  const p=positions[0], qty=-Number(p?.positionAmt), leverage=Number(p?.leverage);
  check(positions.length===1 && qty>0 && Number.isInteger(leverage)&&leverage>0,'short');
  const matches=algos.filter(a=>a.symbol===t.symbol && a.side==='BUY' && +a.triggerPrice===t.price);
  const a=matches[0];
  check(matches.length===1 && a.algoStatus==='NEW' && ['TAKE_PROFIT','TAKE_PROFIT_MARKET'].includes(a.orderType)
    && a.positionSide===p.positionSide && (a.positionSide==='SHORT'||yes(a.reduceOnly)||yes(a.closePosition))
    && (yes(a.closePosition)||+a.quantity===qty) && a.createTime>0 && +a.createTime<=t.before
    && /^\d+$/.test(String(a.algoId)) && a.clientAlgoId,'source');
  return {algoId:String(a.algoId),client:a.clientAlgoId,qty,leverage,side:p.positionSide,isolated:yes(p.isolated)};
}
export function sourceFilled(e,a,o,symbol){
  return a.symbol===symbol && String(a.algoId)===e.algoId && a.clientAlgoId===e.client &&
    a.algoStatus==='FINISHED' && +a.actualOrderId>0 && String(a.actualOrderId)===String(o.orderId) &&
    o.symbol===symbol && o.positionSide===e.side && o.side==='BUY' && o.status==='FILLED' &&
    +o.executedQty===e.qty && +o.avgPrice>0;
}
export function size(t,e,account,config,fees,info,mark) {
  const usd=account.assets.find(a=>a.asset==='USDT');
  const free=Math.min(+usd?.availableBalance,+account.availableBalance);
  const rate=Math.max(+fees.takerCommissionRate,+fees.makerCommissionRate);
  check(account.canTrade===true && !yes(account.multiAssetsMargin) && free>0 && rate>=0 && rate<0.01,'funds');
  check(config.symbol===t.symbol && +config.leverage===e.leverage &&
    config.marginType===(e.isolated?'ISOLATED':'CROSSED'),'configuration');
  const step=info.quantity_step;
  const cost=t.price/e.leverage+(t.price+t.profit)*rate+Math.max(0,t.price-mark);
  const qty=Number((Math.floor(free/cost/step)*step).toFixed(8));
  check(mark>t.stop && qty>0 && qty>=info.min_quantity && qty*t.price>=info.min_notional &&
    qty<=Math.min(info.max_quantity,info.market_max_quantity) && qty*t.price<=+config.maxNotionalValue &&
    qty*cost<=free,'lot');
  return qty;
}
function guard(t,e,qty,stop) {
  return {symbol:t.symbol,algoType:'CONDITIONAL',type:stop?'STOP_MARKET':'TAKE_PROFIT_MARKET',
    clientAlgoId:identifier+(stop?'-s':'-t'),side:'SELL',quantity:qty,workingType:'CONTRACT_PRICE',
    triggerPrice:stop?t.stop:t.profit,positionSide:e.side==='SHORT'?'LONG':'BOTH',
    ...(e.side==='BOTH'?{reduceOnly:'true'}:{})};
}
function verifyGuard(g,a){
  check(a?.symbol===g.symbol && a.clientAlgoId===g.clientAlgoId && a.algoStatus==='NEW' &&
    a.side==='SELL' && a.positionSide===g.positionSide && a.orderType===g.type &&
    a.workingType===g.workingType && +a.triggerPrice===g.triggerPrice && +a.quantity===g.quantity &&
    (g.positionSide==='LONG'||yes(a.reduceOnly)),'protection');
}
function command(t,e,qty) {
  return {manual_order:true,action:'create_order',exchange:'binance_futures',leverage:e.leverage,
    order:{identifier,market:t.symbol,side:'BUY',position_side:'LONG',position_effect:'OPEN',
      type:'LIMIT',time_in_force:'GTC',price:t.price,quantity:qty,stop_price:t.stop,
      target:t.profit,source:e.algoId}};
}

function orderState(o,t,e,qty){
  check(o.symbol===t.symbol && o.clientOrderId===identifier && +o.orderId>0 &&
    o.side==='BUY' && o.positionSide===(e.side==='SHORT'?'LONG':'BOTH') &&
    o.type==='LIMIT' && o.timeInForce==='GTC' && +o.price===t.price &&
    +o.origQty===qty && +o.executedQty>=0 && +o.executedQty<=qty,'uncertain');
  if(o.status==='FILLED' && +o.executedQty===qty)return 'filled';
  if(o.status==='NEW' && +o.executedQty===0)return 'resting';
  if(o.status==='PARTIALLY_FILLED' && +o.executedQty>0 && +o.executedQty<qty)return 'partial';
  if(['CANCELED','EXPIRED','EXPIRED_IN_MATCH'].includes(o.status))return +o.executedQty?'partial_closed':'unfilled';
  check(false,'uncertain');
}
export async function execute(io,t,e,qty) {
  const cmd=command(t,e,qty);
  await io.claim(cmd);
  return io.run(cmd,async()=>{
    const guards=[guard(t,e,qty,true),guard(t,e,qty,false)];
    const confirmed=[];
    let sent=false;
    try {
      for(const g of guards) {
        const ack=await io.request('POST',api+'algoOrder',g);
        check(ack.clientAlgoId===g.clientAlgoId && ack.algoId,'guard_ack');
        confirmed.push(g);
      }
      const fresh=await ready(io,t,e,guards);
      check(fresh>=qty && Date.now()<t.until,'changed');
      sent=true;
      const result=await io.request('POST',api+'order',{symbol:t.symbol,side:'BUY',type:'LIMIT',
        timeInForce:'GTC',price:t.price,quantity:qty,positionSide:guards[0].positionSide,
        newClientOrderId:identifier,newOrderRespType:'RESULT'});
      const state=orderState(result,t,e,qty);
      if(state==='unfilled'){sent=false;return {state}}
      const evidence={...e,qtyLong:qty,order:String(result.orderId),executed:+result.executedQty};
      if(state==='filled'){
        const active=await io.get('openAlgoOrders',{symbol:t.symbol});
        for(const g of guards)verifyGuard(g,active.find(a=>a.clientAlgoId===g.clientAlgoId));
      }
      return {state,evidence};
    } finally {
      // A lost entry response may conceal a fill. Never remove its protection or resend.
      if(!sent) for(const g of confirmed.reverse()){
        const r=await io.request('DELETE',api+'algoOrder',{clientAlgoId:g.clientAlgoId});
        check(+r.code===200,'cleanup');
      }
    }
  });
}
async function ready(io,t,e,guards=[]) {
  const symbol=t.symbol;
  const [account,config,fees,info,mark,orders,algos,mode,quote]=await Promise.all([
    io.account(),io.get('symbolConfig',{symbol}),io.get('commissionRate',{symbol}),io.info(symbol),
    io.public('premiumIndex',{symbol}),io.get('openOrders',{symbol}),io.get('openAlgoOrders',{symbol}),
    io.get('positionSide/dual',{}),io.public('ticker/bookTicker',{symbol})]);
  check(mode.dualSidePosition===(e.side==='SHORT') && account.positions.some(p=>p.symbol===symbol) &&
    account.positions.filter(p=>p.symbol===symbol).every(p=>Number(p.positionAmt)===0),'not_flat');
  check(orders.length===0 && algos.every(a=>guards.some(g=>g.clientAlgoId===a.clientAlgoId) ||
    (a.side==='BUY' && (yes(a.reduceOnly)||yes(a.closePosition)||a.positionSide==='SHORT'))),'conflict');
  for(const g of guards)verifyGuard(g,algos.find(a=>a.clientAlgoId===g.clientAlgoId));
  check(+quote.bidPrice>t.stop && +quote.askPrice>=+quote.bidPrice,'quote');
  return size(t,e,account,config.find(x=>x.symbol===symbol),fees,info,+mark.markPrice);
}
// Once accepted the exchange owns the GTC order. Never resubmit or expire it
// on a timer. Watch its unfilled remainder for loss of native protection.
export async function follow(io,row){
  const {terms:t,evidence:e,state}=row;
  const symbol=t.symbol,orderId=e.order,qty=e.qtyLong;
  const o=await io.get('order',{symbol,orderId});
  check(String(o.orderId)===orderId,'identity');
  const next=orderState(o,t,e,qty);
  const evidence={...e,executed:+o.executedQty};
  if(['resting','partial'].includes(next)){
    const active=await io.get('openAlgoOrders',{symbol});
    check(Array.isArray(active),'snapshot');
    for(const g of [guard(t,e,qty,true),guard(t,e,qty,false)]){
      try{verifyGuard(g,active.find(a=>a.clientAlgoId===g.clientAlgoId))}
      catch{
        // Only this entry's remainder. Never sell a partial fill or cancel its exits.
        await io.run(command(t,e,qty),async()=>{
          const r=await io.request('DELETE',api+'order',{symbol,orderId,origClientOrderId:identifier});
          check(String(r.orderId)===orderId && r.status==='CANCELED','cleanup');
          evidence.executed=+r.executedQty;
        });
        return io.save(state,{state:'review',detail:'protection_lost_remainder_cancelled',evidence});
      }
    }
  }
  if(next!==state || evidence.executed!==e.executed || Date.now()-Date.parse(row.updated_at)>30000)
    await io.save(state,{state:next,evidence,detail:'gtc_checked'});
}
export async function snapshot(io,t){
  const {symbol}=t;
  const [account,orders,algos,fees]=await Promise.all([io.account(),io.get('openOrders',{symbol}),
    io.get('openAlgoOrders',{symbol}),io.get('commissionRate',{symbol})]);
  const ps=account.positions.filter(x=>x.symbol===symbol && Number(x.positionAmt)!==0);
  const p=ps[0];
  check(ps.length===1 && +p.positionAmt<0 && +p.entryPrice>0,'short');
  const basis={qty:-p.positionAmt,entry:+p.entryPrice,side:p.positionSide,leverage:+p.leverage,
    isolated:yes(p.isolated),stamp:String(p.updateTime),wallet:+account.assets.find(a=>a.asset==='USDT').walletBalance,
    maker:+fees.makerCommissionRate,taker:+fees.takerCommissionRate};
  const targets=algos.filter(x=>x.side==='BUY' && !['STOP','STOP_MARKET'].includes(x.orderType));
  const notes={exits:targets.map(x=>[x.orderType,x.triggerPrice,x.quantity]),limits:orders.map(x=>[x.side,x.price,x.origQty])};
  if(orders.length===0 && targets.length===1 && +targets[0].triggerPrice===t.price){
    const bound=bind(t,account,targets);
    return {state:'ready',evidence:{...basis,...bound}};
  }
  if(!targets.length && orders.length===1){
    const o=orders[0];
    if(o.type==='LIMIT' && o.status==='NEW' && o.side==='BUY' && o.positionSide===basis.side &&
       +o.price===t.price && +o.origQty===basis.qty && +o.executedQty===0 && yes(o.reduceOnly) &&
       +o.time>0 && +o.time<=t.before && o.orderId && o.clientOrderId)
      return {state:'ready',evidence:{...basis,regular:true,algoId:String(o.orderId),client:o.clientOrderId}};
  }
  return {state:!orders.length && !targets.length?'missing':'conflict',evidence:{...basis,...notes}};
}
async function addExit(io,t,e){
  const {symbol}=t;
  const fresh=await snapshot(io,t);
  check(fresh.state==='missing' && ['qty','entry','stamp','side','isolated','leverage'].every(k=>e[k]===fresh.evidence[k])
    && e.side==='BOTH' && e.entry>t.price && +((await io.public('ticker/price',{symbol})).price)>t.price
    && Date.now()<t.before,'source_changed');
  if(!await io.save('place_exit',{state:'placing'}))return;
  const id=identifier+'-x';
  const cmd={manual_order:true,exchange:'binance_futures',action:'create_order',
    order:{identifier:id,market:symbol,side:'BUY',position_side:'SHORT',position_effect:'CLOSE',
      type:'TAKE_PROFIT_MARKET',price:t.price,quantity:e.qty}};
  try{
    await io.claim(cmd);
    await io.run(cmd,async()=>{
      const latest=await snapshot(io,t);
      check(latest.state==='missing' && ['qty','entry','stamp','side','isolated','leverage'].every(k=>e[k]===latest.evidence[k]),'changed');
      const ack=await io.request('POST',api+'algoOrder',{symbol,clientAlgoId:id,side:'BUY',positionSide:e.side,
        type:'TAKE_PROFIT_MARKET',algoType:'CONDITIONAL',triggerPrice:t.price,workingType:'CONTRACT_PRICE',
        quantity:e.qty,reduceOnly:'true'});
      check(ack.clientAlgoId===id && ack.algoId,'source_ack');
      const confirmed=await snapshot(io,t);
      check(confirmed.state==='ready' && confirmed.evidence.client===id && confirmed.evidence.algoId===String(ack.algoId),'source_readback');
      await io.save('placing',confirmed);
    });
  }catch(err){await io.save('placing',{state:'review',detail:err.reason||'verify_exit'})}
}
export async function step(io,row){
  const {state,terms:t,evidence:e}=row;
  check(validTerms(t),'terms');
  if(['resting','partial'].includes(state))return follow(io,row);
  if(Date.now()>=t.until)return io.save(state,{state:'expired'});
  const {symbol}=t;
  if(state==='inspect')return io.save(state,await snapshot(io,t));
  if(state==='place_exit')return addExit(io,t,e);
  if(state!=='gtc_armed')return;
  const a=e.regular?await io.get('order',{symbol,orderId:e.algoId}):await io.get('algoOrder',{algoId:e.algoId});
  if(e.regular){
    check(String(a.orderId)===e.algoId && a.clientOrderId===e.client && a.symbol===symbol && a.side==='BUY'
      && +a.price===t.price && +a.origQty===e.qty && yes(a.reduceOnly),'identity');
  }else{
    check(String(a.algoId)===e.algoId && a.clientAlgoId===e.client && a.symbol===symbol &&
      a.side==='BUY' && +a.triggerPrice===t.price,'identity');
  }
  const status=e.regular?a.status:a.algoStatus;
  if(status==='NEW'){
    if(Date.now()-Date.parse(row.updated_at)>30000){
      const ps=(await io.account()).positions.filter(p=>p.symbol===symbol && +p.positionAmt!==0);
      check(ps.length===1 && -ps[0].positionAmt===e.qty && +ps[0].entryPrice===e.entry &&
        ps[0].positionSide===e.side && +ps[0].leverage===e.leverage && yes(ps[0].isolated)===e.isolated,'changed_short');
      await io.save(state,{detail:'watching'});
    }
    return;
  }
  if(['CANCELED','CANCELLED','REJECTED','EXPIRED'].includes(status))return io.save(state,{state:'cancelled',detail:status});
  if(e.regular){
    if(status==='PARTIALLY_FILLED')return;
    check(status==='FILLED' && a.positionSide===e.side && +a.executedQty===e.qty && +a.avgPrice>0,'fill');
  }else{
    if(status!=='FINISHED'||!(+a.actualOrderId>0))return;
    const o=await io.get('order',{symbol,orderId:a.actualOrderId});
    if(o.status==='PARTIALLY_FILLED'||o.status==='NEW')return;
    check(sourceFilled(e,a,o,symbol),'fill');
  }
  const qty=await ready(io,t,e);
  if(!await io.save('gtc_armed',{state:'committed',detail:null}))return;
  try{
    const result=await execute(io,t,e,qty);
    await io.save('committed',result);
  }catch(err){
    await io.save('committed',{state:'review',detail:err.reason||'venue_or_writer'});
  }
}
export function startTransition(db,services){
  const endpoint=db.url+'/rest/v1/single_transition_1228b?id=eq.true';
  async function access(state,patch){
    const r=await fetch(endpoint+(state?'&state=eq.'+state:''),{
      method:patch?'PATCH':'GET',redirect:'error',signal:AbortSignal.timeout(3500),
      headers:{apikey:db.key,Authorization:'Bearer '+db.key,'Content-Type':'application/json',Prefer:'return=representation'},
      body:patch?JSON.stringify({...patch,updated_at:new Date().toISOString()}):undefined});
    if(!r.ok)throw Error('storage');
    return (await r.json())[0];
  }
  const io={...services,save:access,get:(name,p)=>services.request('GET',api+name,p)};
  let stopped=false,timer;
  async function poll(){
    let row;
    try{
      row=await access();
      if(!row || !['inspect','ready','missing','conflict','place_exit','gtc_armed','resting','partial'].includes(row.state))return;
      await step(io,row);
    }catch(err){
      if(row && err.reason && err.reason!=='quote'){
        try{await access(row.state,{state:'review',detail:err.reason})}catch{}
      } else if(row && Date.now()-Date.parse(row.updated_at)>45000){
        try{await access(row.state,{detail:'read_retry'})}catch{}
      }
    }
    if(!stopped)timer=setTimeout(poll,2500);
  }
  void poll();
  return ()=>{stopped=true;clearTimeout(timer)};
}
