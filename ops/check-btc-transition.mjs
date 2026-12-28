import { createHash, createHmac, randomUUID } from 'node:crypto';
const exchange='binance_futures', app=process.env.FLY_BINANCE_APP_NAME, token=process.env.LEARNING_ACCESS_TOKEN;
if(!app || !token || Date.now()>Date.parse('2026-12-29T14:00Z')) throw Error('Unavailable');
const origin = `https://${app}.fly.dev`;
const secret = label => createHash('sha256').update(`${label}:${token}`).digest('hex');
const baseSecret = secret('gateway');

async function signedRead(action, extra = {}) {
  const body = JSON.stringify({ exchange, action, ...extra });
  const timestamp = String(Date.now()), nonce = randomUUID();
  const signature = createHmac('sha256', baseSecret).update(`${timestamp}\n${nonce}\n${body}`).digest('hex');
  const response = await fetch(`${origin}/v1/command`, { method: 'POST', body,
    redirect: 'error', signal: AbortSignal.timeout(15000), headers: {
      'content-type': 'application/json', 'x-gateway-ts': timestamp,
      'x-gateway-nonce': nonce, 'x-gateway-signature': signature,
    } });
  const data = await response.json();
  if (!response.ok || data?.ok !== true) throw Error(`MANUAL_READ_FAILED_${response.status}`);
  return data.result;
}

const p=await signedRead('p10_portfolio',{force_rest:true});
const o=await signedRead('v18_open_orders',{force_rest:true});
const positions=p.positions.filter(x=>x.market==='BTCUSDT');
const short=positions.find(x=>x.side==='SHORT');
const matches=x=>x.symbol==='BTCUSDT' && x.side==='BUY' && (Number(x.triggerPrice || x.price)===47700);
const exits=[...o.orders,...o.algos].filter(matches);
console.log({oneShort:positions.length===1 && !!short,knownLeverage:short?.leverage>0,
  regular:o.orders.some(matches),conditional:o.algos.some(matches),
  singleExit:o.complete===true && exits.length===1,
  covers:!!short && exits.some(x=>String(x.closePosition)==='true'|| Number(x.origQty??x.quantity)-Number(x.executedQty??0)===short.quantity)});
