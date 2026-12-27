import test from 'node:test';
import assert from 'node:assert/strict';
import {assertManualOrder} from './manual-order-authority.mjs';
import {assertManualSymbolBudget} from './manual-order-budget.mjs';
import {replaceShortExits} from './manual-order-replace.mjs';
function fixture(){
  const symbol='TESTUSDT', order={market:symbol,identifier:'tb-manual-review0123',
    type:'REPLACE_SHORT_EXITS',side:'BUY',position_side:'SHORT',position_effect:'CLOSE',
    basis:100,quantity:20,stop_price:104,expires:Date.now()+60000,
    targets:[{price:96,quantity:8},{price:92,quantity:7},{price:85,quantity:5}],
    previous:[{type:'STOP_MARKET',identifier:'tb-msl-protected10',price:104,quantity:16},
      {type:'TAKE_PROFIT',identifier:'tb-manual-protected10-t2',price:91,quantity:4}]};
  const c={exchange:'binance_futures',manual_order:true,action:'create_order',order};
  const portfolio={exchange:c.exchange,total_equity_quote:1000,available_quote:1,accounts:[],
    positions_complete:true,positions:[{side:'SHORT',market:symbol,quantity:20,entry_price:100}]};
  const pending={complete:true,orders:[],algos:order.previous.map(e=>({symbol,clientAlgoId:e.identifier,
    orderType:e.type,price:e.price,quantity:e.quantity,triggerPrice:e.price,algoStatus:'NEW',
    side:'BUY',positionSide:'BOTH',reduceOnly:true,closePosition:false,workingType:'CONTRACT_PRICE',
    algoType:'CONDITIONAL',timeInForce:'GTC'}))};
  const calls=[];
  const api={dual:false,info:{symbol,quantity_step:1,price_tick:1,max_quantity:100,
    market_max_quantity:100,min_quantity:1,min_notional:5},quote:async()=>100,
    read:async()=>({portfolio,pending}),format:x=>String(Math.floor(x)),
    request:async(method,p)=>{
      calls.push([method,p]);
      if(method==='POST'){
        const row={...p,orderType:p.type,algoId:55,algoStatus:'NEW',closePosition:false};
        pending.algos.push(row);return row;
      }
      pending.algos=pending.algos.filter(a=>a.clientAlgoId!==p.clientAlgoId);
      return {code:200};
    }};
  return {c,api,portfolio,pending,calls,run:()=>replaceShortExits(c,api)};
}
test('reduce-only set verified before replacement, previous stop removed last',async()=>{
 const {c,portfolio,pending,calls,run}=fixture();
 assertManualOrder(c);assertManualSymbolBudget(c,portfolio,pending);
 assert.equal((await run()).order.status,'SHORT_EXITS_VERIFIED');
 assert.equal(calls[0][1].type,'STOP_MARKET');
 assert.deepEqual(calls.map(x=>x[0]),['POST','POST','POST','POST','DELETE','DELETE']);
 assert.ok(calls.slice(0,4).every(([,p])=>p.side==='BUY'&&p.reduceOnly==='true'));
 assert.equal(calls.at(-1)[1].clientAlgoId,c.order.previous[0].identifier);
 assert.equal(pending.algos.length,4);
});
test('wrong position, extra order, unauthorized stop, sizing, side, stale request fail closed',async()=>{
 for(const edit of [s=>s.portfolio.positions[0].quantity--,s=>s.portfolio.positions[0].entry_price++,
   s=>s.c.order.side='SELL',s=>s.c.order.targets[0].quantity++,s=>s.c.order.stop_price=115,
   s=>s.pending.algos[0].reduceOnly=false,s=>s.pending.orders.push({symbol:'TESTUSDT'}),
   s=>s.c.order.expires=0,s=>s.api.dual=true,s=>s.api.quote=async()=>94,s=>s.c.leverage=3]){
  const s=fixture();edit(s);await assert.rejects(s.run);assert.equal(s.calls.length,0);
 }
});
test('incomplete acknowledgement or size race never removes protection',async()=>{
 for (const mode of ['race','ack','wrong-price']){
  const s=fixture(),req=s.api.request;
  s.api.request=async(...args)=>{
    const row=await req(...args);
    if(mode==='ack')return {};
    if(mode==='race')s.portfolio.positions[0].quantity--;
    if(mode==='wrong-price')row.triggerPrice='103';
    return row;
  };
  await assert.rejects(s.run);assert.equal(s.calls.length,1);
  assert.equal(s.pending.algos[0].orderType,'STOP_MARKET');
 }
});

test('repricing, size changes and vague permission cannot move a stop',async()=>{
  for(const proof of [undefined,true,'approve','',{},'edited-basis']) {
    const s=fixture();
    s.c.order.stop_price=102;
    s.c.order.stop_approval=proof;
    assert.throws(()=>assertManualOrder(s.c),/EXIT_STOP_LOCKED/);
    await assert.rejects(s.run,/EXIT_STOP_LOCKED/);
    assert.equal(s.calls.length,0);
  }
});
test('omitting the previous stop cannot evade the exchange snapshot',async()=>{
  const s=fixture();
  s.c.order.previous.shift();
  s.c.order.stop_price=102;
  await assert.rejects(s.run,/EXIT_ORDERS_CHANGED/);
  assert.equal(s.calls.length,0);
});
test('quantity and target edits preserve the exact exchange stop',async()=>{
  const s=fixture();
  s.portfolio.positions[0].entry_price=s.c.order.basis=101;
  s.portfolio.positions[0].quantity=s.c.order.quantity=24;
  s.c.order.targets[0]={price:97,quantity:12};
  await s.run();
  assert.equal(+s.calls[0][1].triggerPrice,104);
  assert.equal(+s.calls[0][1].quantity,24);
});
