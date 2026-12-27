import test from 'node:test';
import assert from 'node:assert/strict';
import { assertManualOrder } from './manual-order-authority.mjs';
import { assertManualSymbolBudget } from './manual-order-budget.mjs';
import { profitParams } from './manual-order-profit.mjs';

const market = 'TESTUSDT';
const order = { market, identifier: 'tb-manual-close001', entry_identifier: 'tb-manual-entry001',
  position_effect: 'CLOSE', position_side: 'SHORT', type: 'TAKE_PROFIT',
  side: 'BUY', price: 98, quantity: 4 };
const command = { exchange: 'binance_futures', action: 'create_order', manual_order: true, order };
const account = { exchange: command.exchange, positions_complete: true, accounts: [],
  positions: [], available_quote: 0, total_equity_quote: 200 };
const entry = { symbol: market, side: 'SELL', type: 'LIMIT', status: 'NEW', price: '100',
  positionSide: 'BOTH', clientOrderId: order.entry_identifier, origQty: '10', executedQty: '0', reduceOnly: false };
const stop = { symbol: market, side: 'BUY', positionSide: 'BOTH', algoType: 'CONDITIONAL',
  orderType: 'STOP_MARKET', algoStatus: 'NEW', reduceOnly: true, quantity: '10', triggerPrice: '101',
  workingType: 'CONTRACT_PRICE', closePosition: false, clientAlgoId: 'tb-msl-entry001' };
const target = { ...stop, clientAlgoId: 'tb-manual-close002', orderType: 'TAKE_PROFIT',
  triggerPrice: '97', quantity: '6' };
const pending = { complete: true, orders: [entry], algos: [stop, target] };
const check = (o = {}, p = {}, a = {}) => assertManualSymbolBudget(
  { ...command, order: { ...order, ...o } }, { ...account, ...a }, { ...pending, ...p });

test('profit intent is constrained to an explicit futures short close', () => {
  assertManualOrder(command);
  for (const patch of [{ position_effect: 'OPEN' }, { side: 'SELL' }, { reduceOnly: false },
    { quantity: 0 }, { price: 0 }, { position_side: 'LONG' }, { entry_identifier: 'unknown' }])
    assert.throws(() => assertManualOrder({ ...command, order: { ...order, ...patch } }));
  assert.throws(() => assertManualOrder({ ...command, leverage: 2 }));
  assert.throws(() => assertManualOrder({ ...command, exchange: 'upbit' }));
});

test('profit has matching trigger and limit price and can never increase exposure', () => {
  const p = profitParams(order, '98.00', '4.0');
  assert.equal(p.reduceOnly, 'true');
  assert.equal(p.price, p.triggerPrice);
  assert.equal(p.side, 'BUY');
  assert.equal(p.type, 'TAKE_PROFIT');
  assert.equal(p.timeInForce, 'GTC');
  assert.throws(() => profitParams(order, '98', '3.9'));
  assert.throws(() => profitParams(order, '97.9', '4'));
});

test('capacity accounts for other profit orders and never double counts partial fills', () => {
  check();
  const positions = [{ market, quantity: 3, side: 'SHORT', entry_price: 100 }];
  const partial = { orders: [{ ...entry, status: 'PARTIALLY_FILLED', executedQty: '3' }] };
  check({}, partial, { positions });
  assert.throws(() => check({ quantity: 5 }, partial, { positions }));
  assert.throws(() => check({}, partial));
  check({}, { orders: [] }, { positions: [{ ...positions[0], quantity: 10 }] });
  assert.throws(() => check({}, { orders: [] }));
});

test('fail closed on conflicting, unprotected, mismatched or oversized exit', () => {
  for (const patch of [{ price: 97 }, { price: 100 }, { quantity: 4.01 },
    { identifier: target.clientAlgoId }, { entry_identifier: 'tb-manual-entry002' }])
    assert.throws(() => check(patch));
  for (const patch of [{ algos: [] }, { orders: [entry, entry] }, { complete: false },
    { algos: [{ ...stop, reduceOnly: false }] }, { algos: [{ ...stop, quantity: '9' }] },
    { algos: [{ ...stop, positionSide: 'SHORT' }] }, { algos: [{ ...stop, triggerPrice: '99' }] }])
    assert.throws(() => check({}, patch));
});
