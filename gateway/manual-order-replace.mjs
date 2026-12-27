// A single, signed close-only instruction. No leverage, opening or arbitrary cancel.
const fail = code => { throw Object.assign(Error(code), {code,status:409}); };
const id = x => typeof x==='string' && /^tb-manual-[A-Za-z0-9_-]{8,26}$/.test(x);
const pos = x => Number.isFinite(x) && x>0;
const shape = (o,keys) => !!o && typeof o==='object' && !Array.isArray(o) &&
  Object.keys(o).every(k=>keys.includes(k));
export function checkReplacement(c) {
  const o=c?.order;
  if (c?.exchange!=='binance_futures'||c.manual_order!==true||c.action!=='create_order'||
      'leverage' in c || !shape(o,['identifier','market','position_side','position_effect','side',
      'type','basis','quantity','stop_price','targets','previous','expires','stop_approval']) ||
      o.type!=='REPLACE_SHORT_EXITS'||o.side!=='BUY'||o.position_effect!=='CLOSE'||
      o.position_side!=='SHORT'||!id(o.identifier)||o.identifier.length>32||
      typeof o.market!=='string'||!/^[A-Z0-9]{1,24}USDT$/.test(o.market)||
      !pos(o.quantity)||!pos(o.basis)||!pos(o.stop_price)||o.stop_price<=o.basis||
      !Number.isSafeInteger(o.expires)||o.expires<=Date.now()||o.expires>Date.now()+600000||
      !Array.isArray(o.targets)||o.targets.length!==3||!Array.isArray(o.previous)||
      o.previous.length>8) fail('EXIT_INSTRUCTION_INVALID');
  let sum=0, above=o.basis;
  for (const t of o.targets) {
    if(!shape(t,['price','quantity'])||!pos(t.price)||!pos(t.quantity)||t.price>=above)
      fail('EXIT_LADDER_INVALID');
    above=t.price; sum+=t.quantity;
  }
  if(Math.abs(sum-o.quantity)>1e-9)fail('EXIT_SIZE_INVALID');
  const ids=new Set();
  for (const a of o.previous) {
    if(!shape(a,['identifier','type','price','quantity'])||
        !(a.type==='STOP_MARKET' ? /^tb-msl-[A-Za-z0-9_-]{8,26}$/.test(a.identifier)
         : a.type==='TAKE_PROFIT' && id(a.identifier)) ||
        !pos(a.price)||!pos(a.quantity)||ids.has(a.identifier)||
        (a.type==='STOP_MARKET' && a.price<o.stop_price)) fail('EXIT_PREVIOUS_INVALID');
    ids.add(a.identifier);
  }
  // A reference is not authority. The database must independently match it
  // to a single approved order and changed structure before the writer lease.
  const stops=o.previous.filter(a=>a.type==='STOP_MARKET');
  if(stops.length>1)fail('EXIT_STOP_AMBIGUOUS');
  const moves=stops.length===1 && stops[0].price!==o.stop_price;
  if(moves && (typeof o.stop_approval!=='string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(o.stop_approval)))
    fail('EXIT_STOP_LOCKED');
  if(!moves && 'stop_approval' in o)fail('EXIT_APPROVAL_UNEXPECTED');
  return true;
}

function same(a,e) {
  return a.clientAlgoId===e.identifier && a.orderType===e.type && a.algoStatus==='NEW' &&
    a.side==='BUY' && a.positionSide==='BOTH' && String(a.reduceOnly)==='true' &&
    String(a.closePosition)==='false' && a.workingType==='CONTRACT_PRICE' &&
    a.algoType==='CONDITIONAL' && +a.quantity===e.quantity && +a.triggerPrice===e.price &&
    (e.type==='STOP_MARKET'||(+a.price===e.price && a.timeInForce==='GTC'));
}

export function checkExitSnapshot(o,portfolio,pending,expected=o.previous) {
  if(portfolio?.exchange!=='binance_futures'||portfolio.positions_complete!==true||
      !Array.isArray(portfolio.positions)||pending?.complete!==true||
      !Array.isArray(pending.orders)||!Array.isArray(pending.algos)||
      pending.orders.some(r=>!r.symbol||r.symbol===o.market)||
      pending.algos.some(r=>!r.symbol))fail('EXIT_SNAPSHOT_INVALID');
  const positions=portfolio.positions.filter(r=>r.market===o.market);
  const p=positions[0];
  if(positions.length!==1||p.side!=='SHORT'||+p.quantity!==o.quantity||+p.entry_price!==o.basis)
    fail('EXIT_POSITION_CHANGED');
  const algos=pending.algos.filter(r=>r.symbol===o.market);
  if(algos.length!==expected.length||!expected.every(e=>algos.some(a=>same(a,e))))
    fail('EXIT_ORDERS_CHANGED');
  return true;
}

export async function replaceShortExits(c,{read,quote,request,info,dual,format}) {
  checkReplacement(c);
  const o=c.order, symbol=o.market;
  if(dual!==false||info.symbol!==symbol||!(o.quantity<=info.market_max_quantity))
    fail('EXIT_MODE_OR_LOT');
  const stop={identifier:o.identifier.replace('tb-manual-','tb-msl-'),type:'STOP_MARKET',
    price:o.stop_price,quantity:o.quantity};
  const fresh=[stop,...o.targets.map((t,i)=>({...t,identifier:o.identifier+'-t'+(i+1),type:'TAKE_PROFIT'}))];
  const specs=fresh.map(e=>{
    const quantity=format(e.quantity,info.quantity_step), price=format(e.price,info.price_tick);
    if(o.previous.some(p=>p.identifier===e.identifier)||+quantity!==e.quantity||+price!==e.price||
        !(e.quantity>=info.min_quantity && e.quantity<=info.max_quantity && e.quantity*e.price>=info.min_notional))
      fail('EXIT_TICK_OR_LOT');
    return {symbol,clientAlgoId:e.identifier,type:e.type,algoType:'CONDITIONAL',side:'BUY',
      positionSide:'BOTH',reduceOnly:'true',quantity,triggerPrice:price,workingType:'CONTRACT_PRICE',
      priceProtect:'false',...(e.type==='TAKE_PROFIT'?{price,timeInForce:'GTC'}:{})};
  });
  let expected=[...o.previous];
  const verify=async()=>{
    const {portfolio,pending}=await read();
    checkExitSnapshot(o,portfolio,pending,expected);
  };
  const last=await quote();
  if(!(last>o.targets[0].price && last<stop.price))fail('EXIT_PRICE_MOVED');
  await verify();
  // Verify each new exchange-native BUY reduction. Keep all legacy exits in
  // place on any uncertain acknowledgement. Never send a compensating trade.
  for(const [i,params] of specs.entries()){
    const ack=await request('POST',params);
    if(!ack?.algoId || ack.clientAlgoId!==params.clientAlgoId || ack.symbol!==symbol ||
        ack.algoStatus!=='NEW')fail('EXIT_ACK_UNCERTAIN');
    expected.push(fresh[i]);
    await verify();
  }
  // Only delete the exact, previously inspected bot tickets, old stop last.
  for(const e of [...o.previous].sort((a,b)=>Number(a.type==='STOP_MARKET')-Number(b.type==='STOP_MARKET'))){
    const ack=await request('DELETE',{clientAlgoId:e.identifier});
    if(String(ack?.code)!=='200')fail('EXIT_CANCEL_UNCERTAIN');
    expected=expected.filter(p=>p.identifier!==e.identifier);
    await verify();
  }
  return {order:{status:'SHORT_EXITS_VERIFIED'}};
}
