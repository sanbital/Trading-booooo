import test from 'node:test';
import assert from 'node:assert/strict';
import {bind,validTerms,sourceFilled,size,execute} from './single-transition.mjs';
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
for(const scenario of ['fill','not flat','missing stop','unknown','expired']){
  test(scenario,async()=>{
    let buys=0,guards=[];
    const io={claim:async()=>{},run:(_,fn)=>fn(),info:()=>info,
      account:()=>scenario==='not flat'?{...account,positions:[p]}:account,
      public:()=>({markPrice:100,bidPrice:99,askPrice:100}),
      get:name=>({'positionSide/dual':{dualSidePosition:false},symbolConfig:[cfg],commissionRate:fees,
        openOrders:[],openAlgoOrders:scenario==='missing stop'?guards.slice(1):guards})[name],
      request:async(method,path,x)=>{
        if(method==='DELETE'){guards=guards.filter(g=>g.clientAlgoId!==x.clientAlgoId);return {code:200}}
        if(path.endsWith('/algoOrder')){
          guards.push({...x,orderType:x.type,algoStatus:'NEW'});
          return {...x,algoId:guards.length};
        }
        buys++;assert.equal(guards.length,2);assert.equal(x.timeInForce,'FOK');
        if(scenario==='unknown')throw Error('timeout');
        if(scenario==='expired')return {...x,clientOrderId:x.newClientOrderId,status:'EXPIRED',executedQty:0};
        return {...x,clientOrderId:x.newClientOrderId,status:'FILLED',executedQty:qty,orderId:12};
      }};
    if(['fill','expired'].includes(scenario))assert.equal((await execute(io,t,e,qty)).state,scenario==='fill'?'filled':'unfilled');
    else await assert.rejects(()=>execute(io,t,e,qty));
    assert.equal(buys,['not flat','missing stop'].includes(scenario)?0:1);
    assert.equal(guards.length,['fill','unknown'].includes(scenario)?2:0);
  });
}
