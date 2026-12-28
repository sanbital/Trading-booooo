import test from 'node:test';
import assert from 'node:assert/strict';
import {snapshot,follow,bind,validTerms,sourceFilled,size,execute} from './single-transition.mjs';
const t={symbol:'TESTUSDT',price:100,profit:105,stop:97,until:Date.now()+60000,before:2};
const p={symbol:t.symbol,positionAmt:'-2',positionSide:'BOTH',leverage:5};
const a={symbol:t.symbol,side:'BUY',triggerPrice:100,positionSide:'BOTH',algoId:4,clientAlgoId:'src',
  algoStatus:'NEW',orderType:'TAKE_PROFIT_MARKET',closePosition:true,createTime:1};
const e=bind(t,{positions:[p]},[a]);
const o={symbol:t.symbol,side:'BUY',positionSide:'BOTH',status:'FILLED',avgPrice:99,executedQty:2,orderId:8};
test('reject unrelated, new, partial or cancelled fills',()=>{
  assert.equal(validTerms(t),false);
  assert.throws(()=>bind(t,{positions:[p]},[a,a]));
  assert.throws(()=>bind(t,{positions:[p]},[{...a,createTime:3}]));
  const done={...a,algoStatus:'FINISHED',actualOrderId:8};
  assert.equal(sourceFilled(e,done,o,t.symbol),true);
  for(const patch of [{orderId:9},{status:'PARTIALLY_FILLED'},{executedQty:1},{status:'CANCELED'}])
    assert.equal(sourceFilled(e,done,{...o,...patch},t.symbol),false);
  assert.equal(sourceFilled(e,a,o,t.symbol),false);
});
const account={positions:[{...p,positionAmt:0}],assets:[{asset:'USDT',availableBalance:100}],availableBalance:100,canTrade:true};
const cfg={symbol:t.symbol,leverage:5,marginType:'CROSSED',maxNotionalValue:10000};
const fees={makerCommissionRate:.0002,takerCommissionRate:.0005};
const info={quantity_step:.01,min_quantity:.01,max_quantity:50,market_max_quantity:50,min_notional:5};
const qty=size(t,e,account,cfg,fees,info,100);
test('reserve fees, reject leverage changes',()=>{
  assert.equal(qty,4.97);
  assert.throws(()=>size(t,e,account,{...cfg,leverage:6},fees,info,100));
});
for(const scenario of ['resting','partial','fill','not flat','missing stop','unknown','expired']){
  test(scenario,async()=>{
    let buys=0,guards=[];
    const io={claim:async()=>{},run:(_,fn)=>fn(),info:()=>info,
      account:()=>scenario==='not flat'?{...account,positions:[p]}:account,
      public:()=>({markPrice:100,bidPrice:101,askPrice:102}),
      get:name=>({'positionSide/dual':{dualSidePosition:false},symbolConfig:[cfg],commissionRate:fees,
        openOrders:[],openAlgoOrders:scenario==='missing stop'?guards.slice(1):guards})[name],
      request:async(method,path,x)=>{
        if(method==='DELETE'){guards=guards.filter(g=>g.clientAlgoId!==x.clientAlgoId);return {code:200}}
        if(path.endsWith('/algoOrder')){
          guards.push({...x,orderType:x.type,algoStatus:'NEW'});
          return {...x,algoId:guards.length};
        }
        buys++;assert.equal(guards.length,2);assert.equal(x.timeInForce,'GTC');
        if(scenario==='unknown')throw Error('timeout');
        const ack={...x,origQty:x.quantity,orderId:12,clientOrderId:x.newClientOrderId};
        if(scenario==='resting')return {...ack,status:'NEW',executedQty:0};
        if(scenario==='partial')return {...ack,status:'PARTIALLY_FILLED',executedQty:0.01};
        if(scenario==='expired')return {...ack,status:'EXPIRED',executedQty:0};
        return {...ack,status:'FILLED',executedQty:qty,orderId:12};
      }};
    if(['fill','expired','resting','partial'].includes(scenario))assert.equal((await execute(io,t,e,qty)).state,scenario==='fill'?'filled':scenario==='expired'?'unfilled':scenario);
    else await assert.rejects(()=>execute(io,t,e,qty));
    assert.equal(buys,['not flat','missing stop'].includes(scenario)?0:1);
    assert.equal(guards.length,['fill','unknown','partial','resting'].includes(scenario)?2:0);
  });
}
test('accepted GTC stays open through partial fills past source expiry',async()=>{
  let id;
  const io={claim:c=>{id=c.order.identifier},run:(_,fn)=>fn(),request:()=>{throw Error('no order')}};
  await assert.rejects(()=>execute(io,t,e,qty));
  const row={state:'resting',terms:{...t,until:1},evidence:{...e,order:'12',qtyLong:qty,executed:0}};
  const order={symbol:t.symbol,orderId:12,side:'BUY',positionSide:'BOTH',origQty:qty,executedQty:.1,
    clientOrderId:id,type:'LIMIT',price:t.price,timeInForce:'GTC',status:'PARTIALLY_FILLED'};
  const guards=[true,false].map(stop=>({symbol:t.symbol,side:'SELL',positionSide:'BOTH',quantity:qty,
    workingType:'CONTRACT_PRICE',reduceOnly:true,algoStatus:'NEW',orderType:stop?'STOP_MARKET':'TAKE_PROFIT_MARKET',
    triggerPrice:stop?t.stop:t.profit,clientAlgoId:id+(stop?'-s':'-t')}));
  io.get=name=>name==='order'?order:guards;
  io.save=(state,patch)=>{assert.equal(state,row.state);Object.assign(row,patch)};
  await follow(io,row);
  assert.equal(row.state,'partial');
  await follow(io,row);
  assert.equal(row.evidence.executed,.1);
  order.status='FILLED';order.executedQty=qty;
  await follow(io,row);
  assert.equal(row.state,'filled');
});
test('new short inspection does not place or duplicate exits',async()=>{
  let orders=[],algos=[a];
  const io={account:()=>({...account,positions:[{...p,entryPrice:103,updateTime:1}]}),
    get:key=>({commissionRate:fees,openOrders:orders,openAlgoOrders:algos})[key]};
  assert.equal((await snapshot(io,t)).state,'ready');
  algos=[];assert.equal((await snapshot(io,t)).state,'missing');
  orders=[{...o,origQty:2,executedQty:0,status:'NEW',time:1,clientOrderId:'another',price:100,type:'LIMIT',reduceOnly:true}];
  assert.equal((await snapshot(io,t)).evidence.regular,true);
  algos=[a];assert.equal((await snapshot(io,t)).state,'conflict');
});
