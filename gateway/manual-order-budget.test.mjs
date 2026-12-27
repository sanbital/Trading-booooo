import test from 'node:test';
import assert from 'node:assert/strict';
import { assertManualSymbolBudget } from './manual-order-budget.mjs';

const futures = { exchange: 'binance_futures', leverage: 3,
  order: { market: 'TAOUSDT', side: 'BUY', position_side: 'LONG',
    position_effect: 'OPEN', quantity: 3, price: 100 } };
const portfolio = { exchange: 'binance_futures', accounts: [], positions_complete: true,
  total_equity_quote: 1000, available_quote: 700,
  positions: [{ market: 'TAOUSDT', side: 'LONG', quantity: 3,
    entry_price: 100, leverage: 3, initial_margin_quote: 100 }] };
const pending = { complete: true, orders: [], algos: [] };

test('futures symbol budget includes held margin and blocks a third opening order', () => {
  assert.equal(assertManualSymbolBudget(futures, portfolio, pending), true);
  assert.throws(() => assertManualSymbolBudget({ ...futures, order: { ...futures.order,
    quantity: 10 } }, portfolio, pending), /MANUAL_SYMBOL_MARGIN_EXCEEDED/);
  assert.throws(() => assertManualSymbolBudget(futures, portfolio,
    { ...pending, orders: [{ symbol: 'TAOUSDT' }] }), /MANUAL_SYMBOL_PENDING_ORDER/);
});

test('futures close checks held quantity without consuming opening margin', () => {
  const close = { exchange: futures.exchange, order: { ...futures.order,
    side: 'SELL', position_effect: 'CLOSE', quantity: 2, price: 120 } };
  assert.equal(assertManualSymbolBudget(close, portfolio, pending), true);
  assert.throws(() => assertManualSymbolBudget({ ...close, order: { ...close.order,
    quantity: 4 } }, portfolio, pending), /MANUAL_CLOSE_EXCEEDS_POSITION/);
});

test('Upbit budget counts existing holdings and checks available KRW', () => {
  const order = { exchange: 'upbit', order: { market: 'KRW-BTC', side: 'BUY',
    quantity: 0.001, price: 100000000 } };
  const spot = { exchange: 'upbit', accounts: [{ currency: 'BTC', balance: '0.002', locked: '0' }],
    prices: { 'KRW-BTC': 100000000 }, unpriced_assets: [],
    total_equity_quote: 1000000, available_quote: 300000 };
  assert.equal(assertManualSymbolBudget(order, spot, []), true);
  assert.throws(() => assertManualSymbolBudget({ ...order, order: { ...order.order,
    quantity: 0.003 } }, spot, []), /MANUAL_SYMBOL_MARGIN_EXCEEDED/);
});
