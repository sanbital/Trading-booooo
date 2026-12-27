const refuse=code=>{throw Object.assign(Error(code),{status:409,code})};
const id=x=>typeof x==='string' && /^tb-manual-[A-Za-z0-9_-]{8,26}$/.test(x);
export function assertCancel(command) {
  const o=command?.order;
  if(command?.manual_order!==true || command.action!=='cancel_order'||command.exchange!=='binance_futures'||
    Object.keys(command).some(k=>!['manual_order','action','exchange','order','engine_version'].includes(k))||
    o?.type!=='CANCEL_SHORT_GROUP'||typeof o.market!=='string'||!/^[A-Z0-9]{1,24}USDT$/.test(o.market)||
    !id(o.entry_identifier)||!id(o.identifier)||o.entry_identifier===o.identifier||
    Object.keys(o).some(k=>!['identifier','market','type','entry_identifier'].includes(k)))refuse('MANUAL_CANCEL_INVALID');
  return true;
}

export async function cancelShortGroup(command,claim,{request,read}) {
  assertCancel(command);
  const {entry,profits}=claim;
  const {market:symbol,entry_identifier:origClientOrderId}=command.order;
  if(entry?.identifier!==origClientOrderId||entry.market!==symbol||entry.side!=='SELL'||
     entry.position_effect!=='OPEN'||entry.position_side!=='SHORT'||!Array.isArray(profits))
     refuse('CANCEL_CLAIM_INVALID');
  const stopId=origClientOrderId.replace(/^tb-manual-/,'tb-msl-');
  const params={symbol,origClientOrderId};
  const verify=r=>{
    if(r?.symbol!==symbol||r.clientOrderId!==origClientOrderId||r.side!=='SELL'||
        r.type!=='LIMIT'||r.positionSide!=='BOTH'||String(r.reduceOnly)!=='false'||
        Number(r.price)!==entry.price||Number(r.origQty)!==entry.quantity||
        r.executedQty==null||!Number.isFinite(Number(r.executedQty))||Number(r.executedQty)<0)
      refuse('CANCEL_ENTRY_MISMATCH');
    return r;
  };
  const lookup=async()=>verify(await request('GET','/fapi/v1/order',params));
  const pending=await lookup();
  if(['NEW','PARTIALLY_FILLED'].includes(pending.status)){
    await request('DELETE','/fapi/v1/order',params);
  }
  const terminal=await lookup();
  if(!['CANCELED','EXPIRED','EXPIRED_IN_MATCH','FILLED'].includes(terminal.status))refuse('CANCEL_NOT_TERMINAL');
  const snapshot=async()=>{
    const {account,orders,algos,complete}=await read();
    if(!complete||!Array.isArray(orders)||!Array.isArray(algos)||!Array.isArray(account?.positions)||
      !account.positions.some(p=>p.symbol===symbol)||!account.positions.every(p=>p.symbol&&p.positionAmt!=null&&String(p.positionAmt).trim()&&Number.isFinite(Number(p.positionAmt)))||
      orders.some(r=>r.clientOrderId===origClientOrderId))refuse('CANCEL_INCOMPLETE_READ');
    const exposed=account.positions.some(p=>p.symbol===symbol&&Number(p.positionAmt)!==0);
    const linked=algos.filter(r=>r.symbol===symbol&&(r.clientAlgoId===stopId||
        profits.some(p=>p.identifier===r.clientAlgoId&&p.entry_identifier===origClientOrderId&&p.market===symbol)));
    return {exposed,linked,other:orders.some(r=>r.symbol===symbol)};
  };
  const filled=terminal.status==='FILLED'||Number(terminal.executedQty)>0;
  let view=await snapshot();
  const preserve=()=>({status:'PROTECTION_RETAINED',entryStatus:terminal.status,filled,exposed:view.exposed});
  if(filled||view.exposed||view.other)return preserve();
  let removed=0;
  // Recheck flatness after cancelling the entry and before each linked exit.
  // Stop is always last. A fill or an unrelated open entry prevents cleanup.
  const targets=view.linked.map(r=>r.clientAlgoId).sort((a,b)=>Number(a===stopId)-Number(b===stopId));
  for (const clientAlgoId of targets) {
    if(removed>0)view=await snapshot();
    if(view.exposed||view.other)return preserve();
    const a=view.linked.find(x=>x.clientAlgoId===clientAlgoId);
    if(!a)continue;
    const stop=clientAlgoId===stopId;
    const spec=stop?entry:profits.find(p=>p.identifier===clientAlgoId);
    if(!spec||a.side!=='BUY'||a.positionSide!=='BOTH'||a.algoStatus!=='NEW'||
       String(a.reduceOnly)!=='true'||String(a.closePosition)!=='false'||
       a.orderType!==(stop?'STOP_MARKET':'TAKE_PROFIT')||
       Number(a.quantity)!==spec.quantity||Number(a.triggerPrice)!==(stop?entry.stop_price:spec.price))
       refuse('CANCEL_EXIT_MISMATCH');
    await request('DELETE','/fapi/v1/algoOrder',{clientAlgoId});
    removed++;
  }
  view=await snapshot();
  if(view.linked.length||view.exposed)refuse('CANCEL_RECHECK_REQUIRED');
  return {status:'VERIFIED_FLAT',entryStatus:terminal.status,filled:false,removed};
}
