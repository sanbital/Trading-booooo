import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { assertManualOrder, assertManualSignature } from './manual-order-authority.mjs';

const futures = { exchange: 'binance_futures', action: 'create_order', manual_order: true,
  engine_version: 'version', leverage: 3,
  order: { market: 'TAOUSDT', identifier: 'tb-manual-0123456789abcdef', side: 'BUY',
    quantity: 1, type: 'LIMIT', price: 179, time_in_force: 'GTC',
    position_side: 'LONG', position_effect: 'OPEN' } };

test('manual authority validates futures intent and rejects risky mutations', () => {
  assert.equal(assertManualOrder(futures), true);
  assert.throws(() => assertManualOrder({ ...futures, order: { ...futures.order, side: 'SELL' } }),
    /MANUAL_FUTURES_INTENT_INVALID/);
  assert.throws(() => assertManualOrder({ ...futures, order: { ...futures.order, type: 'MARKET' } }),
    /MANUAL_MARKET_BUY_DISABLED/);
  assert.throws(() => assertManualOrder({ ...futures, arbitrary: true }),
    /MANUAL_ORDER_SHAPE_INVALID/);
});

test('manual authority accepts a close and Upbit limit, but rejects a spot market buy', () => {
  const close = { ...futures, leverage: undefined, order: { ...futures.order, side: 'SELL',
    position_effect: 'CLOSE', type: 'MARKET', price: undefined, time_in_force: undefined } };
  delete close.leverage; delete close.order.price; delete close.order.time_in_force;
  assert.equal(assertManualOrder(close), true);
  const upbit = { exchange: 'upbit', action: 'create_order', manual_order: true,
    engine_version: 'version', order: { market: 'KRW-BTC',
      identifier: 'tb-manual-0123456789abcdef', side: 'BUY', quantity: 0.001,
      type: 'LIMIT', price: 90000000 } };
  assert.equal(assertManualOrder(upbit), true);
  assert.throws(() => assertManualOrder({ ...upbit, order: { ...upbit.order, type: 'MARKET' } }),
    /MANUAL_MARKET_BUY_DISABLED/);
});

test('manual signature binds the exact command body', () => {
  const secret = 's'.repeat(32), timestamp = '123', nonce = 'nonce';
  const rawBody = JSON.stringify(futures);
  const signature = crypto.createHmac('sha256', secret)
    .update(`${timestamp}\n${nonce}\n${rawBody}`).digest('hex');
  assert.equal(assertManualSignature({ secret, timestamp, nonce, rawBody, signature }), true);
  assert.throws(() => assertManualSignature({ secret, timestamp, nonce,
    rawBody: rawBody + ' ', signature }), /MANUAL_ORDER_AUTH_INVALID/);
});

test('gateway refuses manual order with only the ordinary shared signature', async t => {
  const gatewaySecret = 'x'.repeat(32);
  process.env.GATEWAY_SHARED_SECRET = gatewaySecret;
  process.env.MANUAL_ORDER_SECRET = 'm'.repeat(32);
  process.env.SCHEDULER_ENABLED = 'false';
  const { createServer } = await import('./server.mjs');
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const rawBody = JSON.stringify(futures), timestamp = String(Date.now()), nonce = crypto.randomUUID();
  const signature = crypto.createHmac('sha256', gatewaySecret)
    .update(`${timestamp}\n${nonce}\n${rawBody}`).digest('hex');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/command`, {
    method: 'POST', body: rawBody, headers: { 'content-type': 'application/json',
      'x-gateway-ts': timestamp, 'x-gateway-nonce': nonce, 'x-gateway-signature': signature },
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'MANUAL_ORDER_AUTH_UNAVAILABLE');
});
