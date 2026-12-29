import test from 'node:test';
import assert from 'node:assert/strict';
import {sizeLong,confirmLong} from './manual-equity-limit.mjs';
const request={market:'TESTUSDT',type:'EQUITY_LIMIT_LONG',margin_fraction:0.4,price:30000,identifier:'tb-manual-unittest',expires:5000};
const p={positions_complete:true,exchange:'binance_futures',accounts:[],positions:[],total_equity_quote:213,available_quote:200};
const open={orders:[],algos:[],complete:true};
const info={symbol:request.market,quote_asset:'USDT',price_tick:.1,quantity_step:.001,min_quantity:.001,max_quantity:100,min_notional:100};
const make=(r={},a={},o={})=>sizeLong({...request,...r},p.exchange,15,{...p,...a},{...open,...o},info,1000);
test('flat account, round down, one limit only',()=>{
 const x=make();assert.equal(x.quantity,.042);assert.equal(x.side,'BUY');assert.equal(x.time_in_force,'GTC');assert.equal(x.stop_price,undefined);
});
test('reject stale, extra terms, exposure, insufficient funds, pending orders and algos',()=>{
 for(const args of [[{expires:999}],[{quantity:5}],[{margin_fraction:1}],[{},{positions:[{market:request.market}]}],[{},{available_quote:1}],[{},{},{complete:false}],[{},{},{orders:[{symbol:request.market}]}],[{},{},{algos:[{symbol:request.market}]}]])assert.throws(()=>make(...args));
});
test('readback binds exact limit and ID',()=>{
 const o=make(),r={market:o.market,client_order_id:o.identifier,raw:{price:o.price,type:'LIMIT',timeInForce:'GTC'},position_side:'BOTH',side:'BUY',reduce_only:false,requested_volume:o.quantity,executed_volume:0,raw_status:'NEW'};
 assert.equal(confirmLong(r,o).verified_status,'NEW');
 assert.throws(()=>confirmLong({...r,client_order_id:'other'},o));
});

import {allocationFloor} from '../gateway/manual-order-budget.mjs';
test('independent minimum binds full allocation to flat account and signed intent',()=>{
 const order=make({identifier:'tb-manual-eq40-unittest'});
 const cmd={manual_order:true,exchange:p.exchange,action:'create_order',order,leverage:15};
 assert.equal(allocationFloor(cmd,p,info),84);
 assert.equal(allocationFloor(null,p,info),null);
 assert.equal(allocationFloor({...cmd,order:make()},p,info),null);
 for(const quantity of [.001,.041,.043])assert.throws(()=>allocationFloor({...cmd,order:{...order,quantity}},p,info));
 assert.throws(()=>allocationFloor({...cmd,manual_order:false},p,info));
 assert.throws(()=>allocationFloor(cmd,{...p,positions:[{market:order.market}]},info));
});
