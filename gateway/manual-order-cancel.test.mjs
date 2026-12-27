import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cancelShortGroup,assertCancel} from './manual-order-cancel.mjs';
const symbol='TESTUSDT',key='tb-manual-abcdefgh';
const cmd={manual_order:true,action:'cancel_order',exchange:'binance_futures',order:{type:'CANCEL_SHORT_GROUP',market:symbol,identifier:'tb-manual-abcdefgh1',entry_identifier:key}};
const entry={identifier:key,price:100,quantity:2,market:symbol,side:'SELL',position_side:'SHORT',position_effect:'OPEN',stop_price:105};
const profit={identifier:'tb-manual-profittp',market:symbol,entry_identifier:key,price:95,quantity:1};
const claim={entry,profits:[profit]};
function fixture({filled='0',pos='0',mismatch=false}={}) {
 let state='NEW',algos=[{clientAlgoId:'tb-msl-abcdefgh',orderType:'STOP_MARKET',triggerPrice:105,quantity:2},{clientAlgoId:profit.identifier,orderType:'TAKE_PROFIT',triggerPrice:95,quantity:1},{clientAlgoId:'tb-manual-notlinked'}].map(r=>({...r,symbol,positionSide:'BOTH',reduceOnly:true,closePosition:false,side:'BUY',algoStatus:'NEW'}));
 const deletes=[];
 const request=async (method,path,p)=>{
  if(method==='GET')return {clientOrderId:key,side:'SELL',symbol,type:'LIMIT',positionSide:'BOTH',price:mismatch?99:100,origQty:2,executedQty:state==='NEW'?'0':filled,status:state,reduceOnly:false};
  assert.equal(method,'DELETE');deletes.push(p.clientAlgoId??p.origClientOrderId);
  if(path==='/fapi/v1/order')state='CANCELED';
  else algos=algos.filter(a=>a.clientAlgoId!==p.clientAlgoId);
 };
 const read=async()=>({account:{positions:[{symbol,positionAmt:pos}]},orders:[],algos,complete:true});
 return {deletes,run:()=>cancelShortGroup(cmd,claim,{request,read})};
}
test('only exact entry and linked exits, stop last',async()=>{
 const f=fixture();assert.equal((await f.run()).status,'VERIFIED_FLAT');
 assert.deepEqual(f.deletes,[key,profit.identifier,'tb-msl-abcdefgh']);
});
test('preserve protections if filled or exposed during cancellation',async()=>{
 for(const opt of [{filled:'0.5'},{pos:'-1'}]){
  const f=fixture(opt);assert.equal((await f.run()).status,'PROTECTION_RETAINED');
  assert.deepEqual(f.deletes,[key]);
 }
});
test('wrong order terms or injected command cannot proceed',async()=>{
 const f=fixture({mismatch:true});await assert.rejects(f.run(),/MISMATCH/);assert.deepEqual(f.deletes,[]);
 assert.throws(()=>assertCancel({...cmd,leverage:1}));
 assert.throws(()=>assertCancel({...cmd,action:'create_order'}));
});
