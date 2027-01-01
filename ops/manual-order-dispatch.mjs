import {sizeLong,confirmLong} from './manual-equity-limit.mjs';
import { exposure } from '../gateway/manual-protection.mjs';
import { validateSet, preflight, verifySet } from './manual-protected-set.mjs';
import { assertCancel } from '../gateway/manual-order-cancel.mjs';
import { readFileSync } from 'node:fs';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { assertManualOrder } from '../gateway/manual-order-authority.mjs';
import { assertManualSymbolBudget, MANUAL_MARGIN_FRACTION } from '../gateway/manual-order-budget.mjs';

// Keep order terms out of the public runner's step environment log.
const orderInput = process.env.GITHUB_EVENT_PATH
  ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).inputs.order_json
  : process.env.ORDER_JSON;
const exchange = process.env.EXCHANGE;
const app = exchange === 'upbit' ? process.env.UPBIT_APP :
  exchange === 'binance_futures' ? process.env.BINANCE_APP : null;
const token = process.env.LEARNING_ACCESS_TOKEN;
if (!app || !token || token.length < 32 || !orderInput) throw Error('MANUAL_DISPATCH_CONFIG');
const secretResponse = await fetch('https://api.supabase.com/v1/projects/etaajwpernzrcdrifdnw/database/query', {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
  headers: { authorization: `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}`, 'content-type': 'application/json' },
  body: JSON.stringify({ query: "select token from public.edge_internal_tokens where name='manual-order-gateway'" }),
});
if (!secretResponse.ok) throw Error('MANUAL_SECRET_UNAVAILABLE');
const secretRows = await secretResponse.json();
const manualSecret = Array.isArray(secretRows) && secretRows.length === 1 ? secretRows[0]?.token : null;
if (typeof manualSecret !== 'string' || !/^[a-f0-9]{64}$/.test(manualSecret)) {
  throw Error('MANUAL_SECRET_MISSING');
}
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
  if(action==='get_order' && !response.ok && String(data?.code)==='-2013')
    throw Error('BINANCE_ORDER_NOT_FOUND');
  if (!response.ok || data?.ok !== true) throw Error(`MANUAL_READ_FAILED_${response.status}`);
  return data.result;
}

const healthResponse = await fetch(`${origin}/health`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
if (!healthResponse.ok) throw Error('MANUAL_HEALTH_FAILED');
const health = await healthResponse.json();
if (health.ok !== true || health.deployment_commit !== process.env.GITHUB_SHA ||
  health.scheduler_enabled !== false || health.surge_order_gateway?.enabled !== false ||
  health.manual_order_gateway?.enabled !== true || health.order_writer?.required !== true ||
  health.manual_order_gateway?.max_margin_fraction_per_symbol !== MANUAL_MARGIN_FRACTION ||
  health.keys_configured?.[exchange] !== true) throw Error('MANUAL_GATEWAY_NOT_READY');

async function submit(order) {
const cancel = order.type === 'CANCEL_SHORT_GROUP';
const command = { exchange, action: cancel ? 'cancel_order' : 'create_order', manual_order: true,
  engine_version: health.version, order };
if (exchange === 'binance_futures' && order.position_effect === 'OPEN') {
  command.leverage = Number(process.env.LEVERAGE);
}
if (cancel) {
  assertCancel(command);
  if (process.env.LEVERAGE) throw Error('NO_LEVERAGE_ON_CANCEL');
} else {
assertManualOrder(command);
const [portfolio, pending] = await Promise.all([
  signedRead('portfolio'),
  exchange === 'binance_futures' ? signedRead('v18_open_orders') :
    signedRead('open_orders', { market: order.market }),
]);
if (portfolio?.exchange !== exchange || !Array.isArray(portfolio.accounts)) {
  throw Error('MANUAL_PORTFOLIO_UNVERIFIED');
}
if (exchange === 'binance_futures' && !Array.isArray(portfolio.positions)) {
  throw Error('MANUAL_FUTURES_POSITIONS_UNVERIFIED');
}
assertManualSymbolBudget(command, portfolio, pending);
}

const body = JSON.stringify(command);
const timestamp = String(Date.now()), nonce = randomUUID();
const signature = createHmac('sha256', baseSecret).update(`${timestamp}\n${nonce}\n${body}`).digest('hex');
const manualSignature = createHmac('sha256', manualSecret).update(`${timestamp}\n${nonce}\n${body}`).digest('hex');
let response;
try {
  response = await fetch(`${origin}/v1/command`, { method: 'POST', body,
    redirect: 'error', signal: AbortSignal.timeout(45000), headers: {
      'content-type': 'application/json', 'x-gateway-ts': timestamp,
      'x-gateway-nonce': nonce, 'x-gateway-signature': signature,
      'x-manual-signature': manualSignature,
    } });
} catch {
  console.error(JSON.stringify({ status: 'UNKNOWN',
    instruction: 'Read the exchange order by exact client identifier before any retry.' }));
  throw Error('MANUAL_SUBMISSION_UNKNOWN');
}
const data = await response.json().catch(() => ({}));
if (!response.ok || data.ok !== true) {
  console.error(JSON.stringify({ status: 'UNCONFIRMED',
    code: data.code ?? `HTTP_${response.status}`, submissionPhase: data.submissionPhase ?? null,
    exchangeSubmissionAttempted: data.exchangeSubmissionAttempted ?? null }));
  throw Error('MANUAL_SUBMISSION_UNCONFIRMED');
} else {
  const result = data.result?.order ?? data.result;
  console.log(JSON.stringify({ status: result?.status ?? 'UNKNOWN',
    ...(cancel?{entryStatus:result.entryStatus,filled:result.filled,removed:result.removed}:{}),
    reconciliation_pending: data.result?.reconciliation_pending ?? false }));
}

}

const input = JSON.parse(orderInput);
if (input.type === 'CHECK_SPLIT_ONLY') {
  // One short-lived, read-only sizing check. No submission or account mutation.
  if (exchange !== 'binance_futures' || process.env.LEVERAGE ||
      Date.now() >= Date.parse('2027-01-01T02:25:00Z') ||
      createHash('sha256').update(JSON.stringify(input)).digest('hex') !== '9a328423ff172e71185b0d38c068326018b03426c3ab66d10940909aa9595b7d')
    throw Error('PREFLIGHT_NOT_BOUND');
  const [pf,open,info]=await Promise.all([
    signedRead('p10_portfolio',{force_rest:true}),signedRead('v18_open_orders',{force_rest:true}),
    signedRead('symbol_info',{market:input.market})]);
  if (pf.exchange !== exchange || pf.positions_complete !== true || !Array.isArray(pf.positions) ||
      !open.complete || !Array.isArray(open.orders) || !Array.isArray(open.algos) ||
      ![pf.available_quote,pf.total_equity_quote].every(n=>Number.isFinite(n) && n>=0) ||
      info.symbol!==input.market || info.quantity_step!==0.001 || info.price_tick!==0.1)
    throw Error('PREFLIGHT_INCOMPLETE');
  const funds=Math.min(pf.available_quote,pf.total_equity_quote);
  const lots=Math.floor(funds/(input.entry*info.quantity_step*(1/input.leverage+0.0003)));
  const ok=lots>0 && lots%20===0 && input.targets.every((price,i)=>{
    const size=lots*[8,7,5][i]/20*info.quantity_step;
    return size>=info.min_quantity && size*price>=info.min_notional;
  });
  const flat=!pf.positions.length && !open.orders.length && !open.algos.length;
  console.log('CHECK_ONLY',flat ? 'CLEAR' : 'CONFLICT',ok ? 'EXACT' :
    lots===7 ? 'ROUNDING_CASE_A' : 'INEXACT');
} else if (input.type==='EQUITY_LIMIT_LONG'||input.type==='VERIFY_LONG_LIMIT') {
  if(exchange!=='binance_futures'||!/^tb-manual-[A-Za-z0-9_-]{8,26}$/.test(input.identifier)||
     !/^[A-Z0-9]{1,24}USDT$/.test(input.market)) throw Error('MANUAL_LONG_INVALID');
  const {market,identifier}=input;
  let expected=input;
  if(input.type==='EQUITY_LIMIT_LONG'){
    if(input.prior_identifier!==undefined){
      if(!/^tb-manual-[A-Za-z0-9_-]{8,26}$/.test(input.prior_identifier))throw Error('INVALID_PRIOR_ID');
      try {
        await signedRead('get_order',{market,identifier:input.prior_identifier});
        throw Error('PREVIOUS_ORDER_EXISTS');
      } catch(e){
        if(e.message!=='BINANCE_ORDER_NOT_FOUND')throw e;
        console.log('PRIOR_ID_NOT_FOUND_ON_EXCHANGE');
      }
      delete input.prior_identifier;
    }
    const [portfolio,pending,info]=await Promise.all([
      signedRead('p10_portfolio',{force_rest:true}), signedRead('v18_open_orders',{force_rest:true}),
      signedRead('symbol_info',{market})]);
    expected=sizeLong(input,exchange,Number(process.env.LEVERAGE),portfolio,pending,info);
    await submit(expected);
  }
  const result=await signedRead('get_order',{market,identifier});
  console.log(JSON.stringify(confirmLong(result.order??result,expected)));
} else if (input.type === 'PROTECT_ENTRY') {
  if (exchange!=='binance_futures'||process.env.LEVERAGE) throw Error('PROTECTION_VENUE');
  const [portfolio,pending]=await Promise.all([
    signedRead('p10_portfolio',{force_rest:true}),signedRead('v18_open_orders',{force_rest:true})
  ]);
  if (input.filled_entry) {
    const e=input.filled_entry;
    if (!/^tb-manual-[A-Za-z0-9_-]{8,26}$/.test(e.identifier)||input.position_side!=='LONG'||
        !(e.price>0&&e.quantity>0)||input.basis!==undefined) throw Error('INVALID_FILLED_ENTRY');
    const result=await signedRead('get_order',{market:input.market,identifier:e.identifier});
    const row=result.order??result;
    const state=confirmLong(row,{...e,market:input.market});
    if(state.verified_status!=='FILLED'||Number(row.executed_volume)!==e.quantity||
       !(Number(row.raw?.avgPrice)>0&&Number(row.raw.avgPrice)<=e.price))
      throw Error('ENTRY_NOT_FULLY_FILLED');
    input.basis=Number(row.raw.avgPrice);
    input.quantity=e.quantity;
    input.entry_id=null;
    delete input.filled_entry;
  }
  const bound=exposure(input,portfolio,pending);
  await submit({...input,...bound});
} else if (input.type === 'VERIFY_PROTECTED_SET') {
  if (exchange !== 'binance_futures') throw Error('MANUAL_VERIFY_VENUE');
  await verifySet(input, signedRead);
} else if (input.type === 'PROTECTED_SET') {
  const leverage = Number(process.env.LEVERAGE);
  validateSet(input, exchange, leverage);
  await preflight(input, leverage, signedRead);
  try {
    await submit(input.entry);
    for (const target of input.targets) await submit(target);
  } finally {
    await verifySet(input, signedRead);
  }
} else {
  await submit(input);
}
