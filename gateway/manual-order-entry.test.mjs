import test from 'node:test';
import assert from 'node:assert/strict';
import { assertManualOrder } from './manual-order-authority.mjs';
import { prepareManualEntry } from './manual-order-entry.mjs';
import { createAccountContinuity } from './futures-account-stream.mjs';

const order = { market: 'TESTUSDT', identifier: 'tb-manual-protection1', quantity: 2,
  price: 200, stop_price: 205, side: 'SELL', position_side: 'SHORT', position_effect: 'OPEN',
  type: 'LIMIT_MAKER' };
const command = { exchange: 'binance_futures', action: 'create_order', manual_order: true,
  order, leverage: 5 };
const portfolio = { exchange: command.exchange, accounts: [], positions_complete: true,
  positions: [], total_equity_quote: 200, available_quote: 200 };

function fixture(dual = false) {
  const state = { portfolio, orders: [], algos: [] };
  const stream = createAccountContinuity({ readSnapshot: async () => ({ ...state,
    account: { positions: [], assets: [], availableBalance: 200, totalWalletBalance: 200 } }) });
  const g = stream.open();
  stream.pong(g);
  const api = {
    dual, read: () => stream.read(),
    arm: async (params, evidence) => {
      stream.assertSubmission(evidence);
      const done = stream.beginMutation();
      state.stop = params;
      state.algos.push({ ...params, closePosition: false, orderType: params.type, algoStatus: 'NEW', algoId: 42 });
      done();
      return state.algos[0];
    },
    disarm: async id => { state.removed = id; return { code: '200' }; },
  };
  return { api, stream, state };
}

test('manual order accepts only protective stop on a post-only short', () => {
  assertManualOrder(command);
  for (const patch of [{ stop_price: 200 }, { stop_price: 199 }, { stop_price: null },
    { side: 'BUY', position_side: 'LONG' }, { type: 'LIMIT' }, { time_in_force: 'IOC' }])
    assert.throws(() => assertManualOrder({ ...command, order: { ...order, ...patch } }));
});

test('final observation follows account mutations and preserves stale-read rejection', async () => {
  for (const dual of [true, false]) {
    const { api, stream, state } = fixture(dual);
    const initial = await api.read();
    stream.beginMutation()();
    const { observation } = await prepareManualEntry(command, api);
    assert.equal(state.stop.side, 'BUY');
    assert.equal(state.stop.closePosition, undefined);
    assert.equal(state.stop.reduceOnly, dual ? undefined : 'true');
    assert.equal(state.stop.quantity, order.quantity);
    assert.equal(state.stop.positionSide, dual ? 'SHORT' : 'BOTH');
    assert.equal(state.stop.triggerPrice, order.stop_price);
    assert.throws(() => stream.assertSubmission(initial.observation));
    stream.assertSubmission(observation);
    stream.beginMutation()();
    assert.throws(() => stream.assertSubmission(observation));
  }
});

test('no entry with bad stop, extra orders, or changed margin and only own stop cleaned', async () => {
  for (const change of [
    s => { s.algos[0].triggerPrice = 400; },
    s => { s.algos[0].closePosition = 'true'; },
    s => { s.algos[0].reduceOnly = false; },
    s => { s.algos[0].quantity = 1; },
    s => { s.algos.push({ symbol: order.market }); },
    s => { s.portfolio = { ...portfolio, available_quote: 30 }; },
  ]) {
    const { api, state } = fixture();
    const arm = api.arm;
    api.arm = async (...args) => { const a = await arm(...args); change(state); return a; };
    await assert.rejects(prepareManualEntry(command, api), /MANUAL_/);
    assert.equal(state.removed, 'tb-msl-protection1');
  }
});

test('no stop on a symbol with an existing position or order', async () => {
  for (const change of [
    { orders: [{ symbol: order.market }] },
    { portfolio: { ...portfolio, positions: [{ market: order.market }] } },
  ]) {
    const { api, state } = fixture();
    Object.assign(state, change);
    await assert.rejects(prepareManualEntry(command, api), /MANUAL_/);
    assert.equal(state.stop, undefined);
  }
});

test('unprotected manual entry also receives a current observation', async () => {
  const { api, stream, state } = fixture();
  const { stop_price, ...plain } = order;
  const { observation } = await prepareManualEntry({ ...command, order: plain }, api);
  stream.assertSubmission(observation);
  assert.equal(state.stop, undefined);
});
