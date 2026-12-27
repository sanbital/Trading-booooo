// A one-way BUY reduce-only conditional cannot open a long. The exchange
// keeps each target independent of its sell entry and protective stop.
const fail = code => { throw Object.assign(Error(code), { code, status: 409 }); };
const positive = n => Number.isFinite(n) && n > 0;
const manualId = s => typeof s === 'string' && /^tb-manual-[A-Za-z0-9_-]{8,26}$/.test(s);
const allowed = new Set(['market','identifier','entry_identifier','position_effect',
  'position_side','side','type','quantity','price']);

export function assertProfitIntent(command) {
  const o = command.order;
  if (command.exchange !== 'binance_futures' || command.manual_order !== true ||
      command.action !== 'create_order' || 'leverage' in command ||
      Object.keys(o).some(k => !allowed.has(k)) || !manualId(o.identifier) ||
      !manualId(o.entry_identifier) || o.identifier === o.entry_identifier ||
      typeof o.market !== 'string' || !/^[A-Z0-9]{1,24}USDT$/.test(o.market) ||
      o.type !== 'TAKE_PROFIT' || o.side !== 'BUY' || o.position_side !== 'SHORT' ||
      o.position_effect !== 'CLOSE' || !positive(o.quantity) || !positive(o.price))
    fail('MANUAL_TP_INTENT_INVALID');
  return true;
}

export function assertProfitCapacity(command, portfolio, pending) {
  assertProfitIntent(command);
  const o = command.order;
  if (portfolio.positions_complete !== true || pending.complete !== true ||
      !Array.isArray(portfolio.positions) || !Array.isArray(pending.orders) ||
      !Array.isArray(pending.algos)) fail('MANUAL_TP_INCOMPLETE');
  const positions = portfolio.positions.filter(p => p.market === o.market);
  const entries = pending.orders.filter(p => p.symbol === o.market);
  const algos = pending.algos.filter(p => p.symbol === o.market);
  const stopId = o.entry_identifier.replace(/^tb-manual-/, 'tb-msl-');
  const stops = algos.filter(p => p.clientAlgoId === stopId);
  if (entries.length > 1 || positions.length > 1 || stops.length !== 1 ||
      algos.some(a => a.side !== 'BUY' || a.positionSide !== 'BOTH' ||
        a.algoStatus !== 'NEW' || String(a.reduceOnly) !== 'true' ||
        String(a.closePosition) !== 'false' || !positive(Number(a.quantity)) ||
        a.algoType !== 'CONDITIONAL' || a.workingType !== 'CONTRACT_PRICE'))
    fail('MANUAL_TP_UNVERIFIED_EXPOSURE');
  const [entry] = entries, [position] = positions, [stop] = stops;
  const held = position ? Number(position.quantity) : 0;
  if (position && (position.side !== 'SHORT' || !positive(held) ||
      !positive(Number(position.entry_price)))) fail('MANUAL_TP_POSITION_MISMATCH');
  if (entry && (entry.clientOrderId !== o.entry_identifier || entry.side !== 'SELL' ||
      entry.positionSide !== 'BOTH' || entry.type !== 'LIMIT' ||
      !['NEW','PARTIALLY_FILLED'].includes(entry.status) ||
      String(entry.reduceOnly) !== 'false' || !positive(Number(entry.origQty)) ||
      !positive(Number(entry.price)) || !(Number(entry.executedQty) >= 0) ||
      Number(entry.executedQty) >= Number(entry.origQty) ||
      Math.abs(Number(entry.executedQty) - held) > 1e-9))
    fail('MANUAL_TP_ENTRY_MISMATCH');
  const size = entry ? Number(entry.origQty) : held;
  const basis = Number(entry?.price ?? position?.entry_price);
  if (!positive(size) || !(o.price < basis) || stop.orderType !== 'STOP_MARKET' ||
      !(Number(stop.triggerPrice) > basis) || Math.abs(Number(stop.quantity) - size) > 1e-9)
    fail('MANUAL_TP_STOP_OR_PRICE_MISMATCH');
  let reserved = 0;
  for (const a of algos) {
    if (a === stop) continue;
    if (a.orderType !== 'TAKE_PROFIT' || !manualId(a.clientAlgoId) ||
        a.clientAlgoId === o.identifier || !positive(Number(a.triggerPrice)) ||
        Number(a.triggerPrice) === o.price) fail('MANUAL_TP_CONFLICT');
    reserved += Number(a.quantity);
  }
  if (reserved + o.quantity > size + 1e-9) fail('MANUAL_TP_EXCESS_QUANTITY');
  return true;
}

export function profitParams(order, price, quantity) {
  if (Number(price) !== order.price || Number(quantity) !== order.quantity)
    fail('MANUAL_TP_TICK_OR_LOT_MISMATCH');
  return { symbol: order.market, clientAlgoId: order.identifier, algoType: 'CONDITIONAL',
    type: 'TAKE_PROFIT', side: 'BUY', positionSide: 'BOTH', reduceOnly: 'true',
    workingType: 'CONTRACT_PRICE', priceProtect: 'false', timeInForce: 'GTC',
    triggerPrice: price, price, quantity };
}
