// One signed request. Never submit an entry, cancel an order or change leverage.
const reject = code => { throw Object.assign(Error(code), {code,status:409}); };
const positive = n => Number.isFinite(n) && n>0;
export function validateProtection(c) {
  const o=c?.order, long=o?.position_side==='LONG';
  const fields=['type','market','identifier','position_side','position_effect','side',
    'basis','stop_price','targets','expires','quantity','entry_id'];
  if (c?.exchange!=='binance_futures'||c.action!=='create_order'||c.manual_order!==true||
      'leverage' in c||o?.type!=='PROTECT_ENTRY'||o.position_effect!=='CLOSE'||
      Object.keys(o).some(k=>!fields.includes(k))||
      !['LONG','SHORT'].includes(o.position_side)||o.side!==(long?'SELL':'BUY')||
      typeof o.market!=='string'||!/^[A-Z0-9]{1,24}USDT$/.test(o.market)||
      typeof o.identifier!=='string'||!/^tb-manual-[A-Za-z0-9_-]{8,22}$/.test(o.identifier)||
      !(o.entry_id===null||(typeof o.entry_id==='string'&&/^[1-9][0-9]{0,19}$/.test(o.entry_id)))||
      !Number.isSafeInteger(o.expires)||o.expires<=Date.now()||o.expires>Date.now()+600000||
      !positive(o.quantity)||!positive(o.basis)||!positive(o.stop_price)||
      !Array.isArray(o.targets)||o.targets.length!==3||!o.targets.every(positive))
    reject('PROTECTION_INVALID');
  const levels=[o.stop_price,o.basis,...o.targets];
  if(levels.slice(1).some((v,i)=>long?v<=levels[i]:v>=levels[i])) reject('PROTECTION_GEOMETRY');
  return true;
}

// Bind the request to one exact pending limit or one already filled position.
export function exposure(o,portfolio,pending,expected=[]) {
  if(portfolio?.exchange!=='binance_futures'||portfolio.positions_complete!==true||
     !Array.isArray(portfolio.positions)||pending?.complete!==true||
     !Array.isArray(pending.orders)||!Array.isArray(pending.algos)||
     [...pending.orders,...pending.algos,...portfolio.positions].some(x=>!(x.symbol||x.market)))
    reject('PROTECTION_INCOMPLETE');
  const orders=pending.orders.filter(x=>x.symbol===o.market);
  const positions=portfolio.positions.filter(x=>x.market===o.market);
  const algos=pending.algos.filter(x=>x.symbol===o.market);
  const [p]=positions,[e]=orders;
  if(positions.length>1||orders.length>1||(!p&&!e)||
    (p&&(p.side!==o.position_side||+p.entry_price!==o.basis||!positive(+p.quantity)))||
    (e&&(e.side!==(o.position_side==='LONG'?'BUY':'SELL')||e.positionSide!=='BOTH'||
      e.type!=='LIMIT'||!['NEW','PARTIALLY_FILLED'].includes(e.status)||
      String(e.reduceOnly)!=='false'||+e.price!==o.basis||!positive(+e.origQty)||
      +e.executedQty!==(p?+p.quantity:0)||!(+e.executedQty<+e.origQty)||
      !Number.isSafeInteger(+e.orderId)||!(+e.orderId>0))))
    reject('PROTECTION_EXPOSURE_CHANGED');
  if(algos.length!==expected.length||!expected.every(a=>algos.some(x=>
    x.clientAlgoId===a.clientAlgoId&&x.orderType===a.type&&x.algoStatus==='NEW'&&
    x.side===o.side&&x.positionSide==='BOTH'&&String(x.reduceOnly)==='true'&&
    String(x.closePosition)==='false'&&String(x.priceProtect)==='false'&&
    x.algoType==='CONDITIONAL'&&x.workingType==='CONTRACT_PRICE'&&
    +x.quantity===+a.quantity&&+x.triggerPrice===+a.triggerPrice&&
    (a.type==='STOP_MARKET'||(+x.price===+a.price&&x.timeInForce==='GTC')))))
    reject('PROTECTION_ORDERS_CHANGED');
  const quantity=e?+e.origQty:+p.quantity,entry_id=e?String(e.orderId):null;
  if(('quantity' in o&&o.quantity!==quantity)||('entry_id' in o&&o.entry_id!==entry_id))
    reject('PROTECTION_ENTRY_CHANGED');
  return {quantity,entry_id};
}

export async function protectEntry(c,{read,quote,request,info,dual,format}) {
  validateProtection(c);
  const o=c.order, symbol=o.market, step=Number(info.quantity_step);
  const units=Math.round(o.quantity/step);
  if(dual!==false||info.symbol!==symbol||!positive(step)||!Number.isSafeInteger(units)||
     !(o.quantity<=info.market_max_quantity)||+format(o.quantity,step)!==o.quantity)
    reject('PROTECTION_MODE_OR_SIZE');
  const a=Math.floor(units*40/100), b=Math.floor(units*35/100);
  const sizes=[units,a,b,units-a-b];
  const specs=[o.stop_price,...o.targets].map((level,i)=>{
    const quantity=format(sizes[i]*step,step), price=format(level,info.price_tick);
    if(+price!==level||Math.round(+quantity/step)!==sizes[i]||!(+quantity>0&&
       +quantity>=info.min_quantity&&+quantity<=info.max_quantity&&(
         +quantity*level>=info.min_notional||
         // Binance exempts reduce-only exits. Require a fully held position,
         // rechecked before posting, and retain all quantity/price filters.
         (i>0&&o.entry_id===null&&+quantity<o.quantity))))
      reject('PROTECTION_TICK_OR_LOT');
    return {symbol,side:o.side,positionSide:'BOTH',reduceOnly:'true',quantity,
      clientAlgoId:i?o.identifier+'-t'+i:o.identifier.replace(/^tb-manual-/,'tb-msl-'),
      algoType:'CONDITIONAL',workingType:'CONTRACT_PRICE',priceProtect:'false',triggerPrice:price,
      ...(i?{type:'TAKE_PROFIT',price,timeInForce:'GTC'}:{type:'STOP_MARKET'})};
  });
  const expected=[];
  const verify=async()=>{
    const {portfolio,pending}=await read();
    exposure(o,portfolio,pending,expected);
  };
  await verify();
  for(const spec of specs){
    const last=await quote();
    if(!(last>Math.min(o.stop_price,o.targets[0])&&last<Math.max(o.stop_price,o.targets[0]))||
       Date.now()>=o.expires)reject('PROTECTION_PRICE_OR_TIME');
    const ack=await request('POST',spec);
    if(!ack?.algoId||ack.clientAlgoId!==spec.clientAlgoId||ack.symbol!==symbol||
       ack.algoStatus!=='NEW')reject('PROTECTION_ACK_UNCERTAIN');
    expected.push(spec);
    await verify();
  }
  return {order:{status:o.position_side+'_EXITS_VERIFIED'}};
}
