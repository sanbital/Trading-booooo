import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preflight, validateSet, verifySet } from './manual-protected-set.mjs';
import { manualStop } from '../gateway/manual-order-entry.mjs';
import { assertManualSymbolBudget } from '../gateway/manual-order-budget.mjs';
const entry = {market:'TESTUSDT', identifier:'tb-manual-fixture001', side:'SELL',
  position_side:'SHORT',position_effect:'OPEN',type:'LIMIT_MAKER',quantity:24,price:10,stop_price:11};
const targets = [9,8,7].map((price,i)=>({price,quantity:8,identifier:entry.identifier+i}));
const exchange='binance_futures';
const set={entry,targets};
test('an arbitrary protected order cannot elevate its budget',()=>{
  assert.throws(()=>validateSet(set,exchange,3),/NOT_AUTHORIZED/);
  assert.throws(()=>assertManualSymbolBudget({exchange,action:'create_order',manual_order:true,
    order:entry,leverage:3},{exchange,accounts:[],positions:[],positions_complete:true,
    total_equity_quote:100,available_quote:100},{complete:true,orders:[],algos:[]}),/MARGIN_EXCEEDED/);
});
test('preflight rejects changed pricing or margin mode',async()=>{
  const data={precision_risk:{duplicate_check:true,account_permissions:true,exit_support:true,
    liquidation_buffer:true,portfolio_risk:{feasible:true,margin_mode:'cross',leverage:3}},
    symbol_info:{quantity_step:1,market_max_quantity:50,min_quantity:1,min_notional:5,
    raw:{orderTypes:['TAKE_PROFIT']},price_tick:0.01},quote:{best_bid:9.4,best_ask:9.5}};
  const check=()=>preflight(set,3,k=>data[k]);
  await check();
  data.quote.best_bid=8;
  await assert.rejects(check,/PRICE_MOVED/);
  data.precision_risk.portfolio_risk.margin_mode='isolated';
  await assert.rejects(check,/ACCOUNT/);
});
test('venue readback requires a stop and three exact reducing targets',async()=>{
  const algos=[{...manualStop(entry,false),orderType:'STOP_MARKET',algoStatus:'NEW',closePosition:false},
    ...targets.map(t=>({...t,symbol:entry.market,clientAlgoId:t.identifier,side:'BUY',positionSide:'BOTH',
      algoStatus:'NEW',orderType:'TAKE_PROFIT',reduceOnly:true,triggerPrice:t.price}))];
  const read=k=>k==='get_order'?{raw_status:'NEW',client_order_id:entry.identifier,market:entry.market,
    side:'SELL',raw:entry,requested_volume:24,executed_volume:0}:{complete:true,algos};
  await verifySet(set,read);
  algos[2].reduceOnly=false;
  await assert.rejects(()=>verifySet(set,read),/TARGET_REVIEW/);
  algos.shift();
  await assert.rejects(()=>verifySet(set,read),/STOP_UNVERIFIED/);
});
