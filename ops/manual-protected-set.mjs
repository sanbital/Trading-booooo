import { createHash } from 'node:crypto';
import { assertManualOrder } from '../gateway/manual-order-authority.mjs';
import { boundMarket, boundPair, matchesSingleEntry } from '../gateway/manual-order-budget.mjs';
import { verifyManualStop, manualStop } from '../gateway/manual-order-entry.mjs';

export function validateSet(input, exchange, leverage) {
  const {entry, targets} = input;
  const base = {exchange, manual_order:true, action:'create_order'};
  const command = {...base, order:entry, leverage};
  assertManualOrder(command);
  const marketEntry=boundMarket(command);
  const pair=boundPair(command);
  if ((!pair && !marketEntry && !matchesSingleEntry(command)) || !Array.isArray(targets) || targets.length !== 3)
    throw Error('MANUAL_SET_NOT_AUTHORIZED');
  const ids = new Set();
  let remaining = entry.quantity;
  let above = marketEntry ? 50200 : entry.price;
  for (const t of targets) {
    assertManualOrder({...base, order:t});
    if (t.entry_identifier !== entry.identifier || t.market !== entry.market ||
        t.type !== 'TAKE_PROFIT' || ids.has(t.identifier) || (!pair && !marketEntry && !Number.isInteger(t.quantity)) ||
        !(t.price < above)) throw Error('MANUAL_SET_INVALID_TARGET');
    ids.add(t.identifier);
    remaining -= t.quantity;
    above = t.price;
  }
  if (Math.abs(remaining)>1e-12) throw Error('MANUAL_SET_INVALID_SIZE');
  const split = targets.map(t=>[t.identifier,t.quantity,t.price]);
  if (marketEntry) {
    if (createHash('sha256').update(JSON.stringify(split)).digest('hex') !==
        '064f0ccfed4e8ef3badca8185aefd97d43f0789e447e59c9d7349e573eeb32a8') throw Error('MANUAL_SET_UNAPPROVED_TARGETS');
    return;
  }
  if (pair) {
    if (createHash('sha256').update(JSON.stringify(split)).digest('hex') !==
        'eb03751856cab1aa54f128fd38f2a031b931de617b2750c2189444e311739f53') throw Error('MANUAL_SET_UNAPPROVED_TARGETS');
    return;
  }
  if (createHash('sha256').update(JSON.stringify(split)).digest('hex') !==
      '6cf56bae2e547a43c466a5bae986be073fbae183ce2ea2dc54a2a36cdfb7eafa') throw Error('MANUAL_SET_UNAPPROVED_TARGETS');
}

export async function preflight({entry:e,targets}, leverage, read) {
  const market = e.market;
  const marketEntry=e.type==='MARKET';
  const pair=marketEntry || boundPair({exchange:'binance_futures',manual_order:true,
    action:'create_order',order:e,leverage});
  if(pair) validateSet({entry:e,targets},'binance_futures',leverage);
  const [risk, info, book] = await Promise.all([
    read('precision_risk', {symbol:market.slice(0,-4), entry:marketEntry ? 50900 : e.price, stop:e.stop_price,
      side:'SHORT', targets:targets.map(t=>t.price),
      ...(pair?{manual_lots:targets.map(t=>t.quantity)}:{})}),
    read('symbol_info',{market}), read('quote',{market})
  ]);
  const p = risk.portfolio_risk;
  if(pair){
    // Preserve configured mode, never switch collateral settings. A missing SAPI flag
    // must be backed by canTrade and a successful native order/test before submission.
    if(!risk.duplicate_check) throw Error('PAIR_DUPLICATE');
    if(risk.account_permissions===false||risk.futures_account_enabled!==true)
      throw Error('PAIR_PERMISSION');
    if(!risk.exit_support||!risk.liquidation_buffer) throw Error('PAIR_EXITS_OR_BUFFER');
    if(!p?.budget_available) throw Error('PAIR_MARGIN');
    if(!p.feasible||!['cross','isolated'].includes(p.margin_mode)) throw Error('PAIR_RISK');
    if(p.leverage!==leverage) throw Error('PAIR_LEVERAGE');
  } else if (!risk.duplicate_check || !risk.account_permissions || !risk.exit_support ||
      !risk.liquidation_buffer || !p?.feasible || p.margin_mode !== 'cross' ||
      p.leverage !== leverage) throw Error('MANUAL_SET_ACCOUNT');
  if (!(book.best_bid > targets[0].price && (marketEntry ? book.best_bid > 50200 && book.best_ask <= 50900 : book.best_ask < e.price) && book.best_bid <= book.best_ask))
    throw Error('MANUAL_SET_PRICE_MOVED');
  if (info.quantity_step !== (pair ? .001 : 1) || e.quantity > info.market_max_quantity ||
      !info.raw.orderTypes.includes('TAKE_PROFIT') || targets.some(t=>
        t.quantity < info.min_quantity || t.quantity*t.price < info.min_notional ||
        !(Math.abs(t.price/info.price_tick - Math.round(t.price/info.price_tick)) < 1e-8)))
    throw Error('MANUAL_SET_LOT_OR_TICK');
}

export async function verifySet({entry:e,targets}, read) {
  const [lookup, pending] = await Promise.all([
    read('get_order',{market:e.market,identifier:e.identifier}),
    read('v18_open_orders',{force_rest:true})
  ]);
  const row = lookup.order ?? lookup;
  const algos = pending.algos.filter(a=>a.symbol===e.market);
  const stop = manualStop(e,false);
  const sl = algos.find(a=>a.clientAlgoId===stop.clientAlgoId);
  const hits = targets.map(t=>algos.some(a=>a.clientAlgoId===t.identifier &&
    a.side==='BUY' && a.positionSide==='BOTH' && a.algoStatus==='NEW' &&
    a.orderType==='TAKE_PROFIT' && String(a.reduceOnly)==='true' &&
    +a.quantity===t.quantity && +a.price===t.price && +a.triggerPrice===t.price));
  console.log(JSON.stringify({entryState:row.raw_status,filled:row.executed_volume>0,
    nativeStopPresent:!!sl, takeProfits:hits}));
  if (!pending.complete || row.client_order_id!==e.identifier || row.market!==e.market ||
      row.side!=='SELL' || (e.type==='MARKET' ? (row.raw?.type!=='MARKET' || row.raw_status!=='FILLED' ||
       +row.executed_volume!==e.quantity || !(+row.raw.avgPrice>0)) : +row.raw?.price!==e.price) || +row.requested_volume!==e.quantity ||
      !['NEW','PARTIALLY_FILLED','FILLED'].includes(row.raw_status)) throw Error('MANUAL_ENTRY_REVIEW');
  verifyManualStop(sl,stop);
  if (!hits.every(Boolean)) throw Error('MANUAL_TARGET_REVIEW');
  console.log('MANUAL_SET_VERIFIED');
}
