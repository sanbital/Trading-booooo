import test from 'node:test';
import assert from 'node:assert/strict';
import {protectEntry, exposure} from './manual-protection.mjs';
import {assertManualOrder} from './manual-order-authority.mjs';
import {assertManualSymbolBudget} from './manual-order-budget.mjs';

function fixture(long=true,held=0){
  const symbol='TESTUSDT',side=long?'LONG':'SHORT';
  const portfolio={exchange:'binance_futures',positions_complete:true,accounts:[],
    total_equity_quote:100,available_quote:0,positions:held?[{market:symbol,side,entry_price:100,quantity:held}]:[]};
  const pending={complete:true,algos:[],orders:held===101?[]:[{symbol,side:long?'BUY':'SELL',orderId:124,
    type:'LIMIT',positionSide:'BOTH',status:held?'PARTIALLY_FILLED':'NEW',reduceOnly:false,
    origQty:101,price:100,executedQty:held}]};
  const order={type:'PROTECT_ENTRY',identifier:'tb-manual-abcdefgh',market:symbol,
    side:long?'SELL':'BUY',position_effect:'CLOSE',position_side:side,basis:100,
    targets:long?[102,104,106]:[98,96,94],stop_price:long?97:103,expires:Date.now()+120000};
  Object.assign(order,exposure(order,portfolio,pending));
  const c={manual_order:true,exchange:'binance_futures',action:'create_order',order};
  const calls=[];
  const api={dual:false,info:{symbol,quantity_step:1,price_tick:1,market_max_quantity:500,
    min_quantity:1,max_quantity:500,min_notional:5},format:x=>String(Math.floor(x)),
    quote:async()=>100,read:async()=>({portfolio,pending}),
    request:async(method,p)=>{
      assert.equal(method,'POST');calls.push(p);
      const a={...p,orderType:p.type,algoId:20+calls.length,algoStatus:'NEW',closePosition:false};
      pending.algos.push(a);return a;
    }};
  return {c,order,portfolio,pending,calls,api,run:()=>protectEntry(c,api)};
}
test('one-way pending, partial and held positions are protected stop first on both sides',async()=>{
  for(const long of [true,false])for(const size of [0,9,101]){
    const f=fixture(long,size);
    assertManualOrder(f.c);assertManualSymbolBudget(f.c,f.portfolio,f.pending);
    assert.equal((await f.run()).order.status,f.order.position_side+'_EXITS_VERIFIED');
    assert.deepEqual(f.calls.map(x=>+x.quantity),[101,40,35,26]);
    assert.equal(f.calls[0].type,'STOP_MARKET');
    assert.ok(f.calls.every(x=>x.side===(long?'SELL':'BUY')&&x.reduceOnly==='true'));
    await assert.rejects(f.run);assert.equal(f.calls.length,4);
  }
});
test('fail before any write on mismatches, ambiguous orders, expiry or invalid lot',async()=>{
  for(const edit of [f=>f.order.side='BUY',f=>f.order.stop_price=110,f=>f.order.targets.reverse(),
    f=>f.order.expires=0,f=>f.c.leverage=10,f=>f.api.dual=true,f=>f.api.info.min_quantity=36,
    f=>f.pending.orders[0].orderId++,f=>f.pending.orders[0].executedQty++,
    f=>f.pending.orders.push(f.pending.orders[0]),f=>f.pending.algos.push({symbol:'TESTUSDT'}),
    f=>f.api.quote=async()=>103,f=>f.pending.orders=[],f=>f.order.quantity++]){
    const f=fixture();edit(f);await assert.rejects(f.run);assert.equal(f.calls.length,0);
  }
});
test('exchange uncertainty never cancels the stop or retries a target',async()=>{
  const f=fixture(), send=f.api.request;
  f.api.request=async(...args)=>{const a=await send(...args);if(f.calls.length===2)a.reduceOnly=false;return a};
  await assert.rejects(f.run);assert.equal(f.calls.length,2);
  assert.equal(f.pending.algos[0].orderType,'STOP_MARKET');
});
test('small reduce-only targets require a held position and exact exposure',async()=>{
  for(const held of [0,101]){
    const f=fixture(true,held);
    f.api.info.min_notional=5000;
    if(!held){await assert.rejects(f.run);assert.equal(f.calls.length,0);continue;}
    await f.run();
    assert.equal(f.calls.length,4);
    assert.ok(f.calls.every(a=>a.reduceOnly==='true'));
    assert.equal(f.calls.slice(1).reduce((s,a)=>s+Number(a.quantity),0),101);
  }
});
