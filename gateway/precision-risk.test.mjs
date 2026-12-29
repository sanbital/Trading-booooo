import test from 'node:test';
import assert from 'node:assert/strict';
import {futuresScenario,validateScenario,spotScenario} from './precision-risk.mjs';
import {hasExchangeSideEffect} from './order-writer-fence.mjs';
const q={symbol:'BTC',exchange:'binance_futures',side:'SHORT',entry:100,stop:101,targets:[99,98,97]};
const a={canTrade:true,availableBalance:'999',totalMarginBalance:'1000',totalMaintMargin:'1',
 positions:[{symbol:'BTCUSDT',positionAmt:'0',isolated:false,leverage:'10'}]};
const o={orders:[],algos:[],complete:true};
const i={symbol:'BTCUSDT',quantity_step:.01,min_quantity:.01,max_quantity:1000,market_max_quantity:500,min_notional:5,raw:{orderTypes:['LIMIT','MARKET','STOP_MARKET','TAKE_PROFIT']}};
const brackets=[{symbol:i.symbol,brackets:[{notionalFloor:0,notionalCap:50000,maintMarginRatio:.005,cum:0,initialLeverage:50}]}];
const check=(p=a,b=o,plan=q)=>futuresScenario(plan,p,b,i,brackets,false,true);
test('read-only output uses configured leverage and excludes portfolio records',()=>{
 assert.equal(hasExchangeSideEffect({action:'precision_risk'}),false);
 const x=check();
 assert.equal(x.portfolio_risk.notional_per_equity,4);
 assert.equal(x.portfolio_risk.feasible,true);
 assert.equal(x.exit_support,true);
 assert.equal(x.liquidation_buffer,true);
 assert.doesNotMatch(JSON.stringify(x),/positions|Balance|orders|999/);
});
test('refuse missing evidence, infeasible, duplicate, unsupported and unsafe cases',()=>{
 assert.throws(()=>check(a,{...o,complete:false}));
 assert.throws(()=>validateScenario({...q,symbol:'ABC/DEF'}));
 assert.equal(check(a,{...o,algos:[{symbol:'BTCUSDT'}]}).duplicate_check,false);
 assert.equal(check({...a,availableBalance:100}).portfolio_risk.feasible,false);
 assert.equal(check({...a,availableBalance:100}).portfolio_risk.budget_available,false);
 const blocked=check(a,{...o,orders:[{symbol:'BTCUSDT'}]});
 assert.equal(blocked.portfolio_risk.symbol_pending,true);
 assert.equal(blocked.duplicate_check,false);
 assert.equal(blocked.liquidation_buffer,true);
 assert.equal(check({...a,canTrade:false}).account_permissions,false);
 assert.equal(check(a,o,{...q,stop:115}).liquidation_buffer,false);
 assert.equal(check(a,o,{...q,side:'LONG',stop:99,targets:[101,102,103]}).exit_support,true);
});
test('KRW review never approves automatic protective exits',()=>{
 const x=spotScenario({...q,exchange:'upbit',side:'LONG',stop:99,targets:[101,102,103]},
 {total_equity_quote:100000,available_quote:100000,locked_quote:0,unpriced_assets:[],accounts:[]},[],
 {market:{id:'KRW-BTC',state:'active',order_sides:['bid','ask']},bid_account:{currency:'KRW'}},true);
 assert.equal(x.exit_support,false);
 assert.equal(x.duplicate_check,true);
});
test('two explicit maker exit lots use the actual exposure and check fee capacity',()=>{
 const plan={...q,targets:[99,98],manual_lots:[1.25,1.75]};
 assert.equal(check(a,o,plan).portfolio_risk.notional_per_equity,.3);
 assert.equal(check({...a,availableBalance:30},o,plan).portfolio_risk.feasible,false);
 assert.equal(check(a,o,{...plan,manual_lots:[1.251,1.749]}).portfolio_risk.feasible,false);
 assert.throws(()=>check(a,o,{...plan,manual_lots:[1]}));
});
