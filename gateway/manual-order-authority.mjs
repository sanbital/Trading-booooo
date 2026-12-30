import { validateProtection } from './manual-protection.mjs';
import { checkReplacement } from './manual-order-replace.mjs';
import { assertProfitIntent } from './manual-order-profit.mjs';
import { boundMarket } from './manual-order-budget.mjs';
import crypto from 'node:crypto';

const keys = new Set(['exchange', 'action', 'manual_order', 'engine_version', 'order', 'leverage']);
const orderKeys = new Set(['market', 'identifier', 'side', 'quantity', 'type', 'price',
  'time_in_force', 'position_side', 'position_effect', 'stop_price']);
const ownKeys = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => allowed.has(key));
const finitePositive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const refuse = code => { throw Object.assign(new Error(code), { code, status: 403 }); };

export function isManualOrder(command) {
  return command?.manual_order === true;
}

export function assertManualOrder(command) {
  if (!ownKeys(command, keys) || command.manual_order !== true || command.action !== 'create_order' ||
    !['upbit', 'binance_futures'].includes(command.exchange) ||
    !command.order || typeof command.order !== 'object') refuse('MANUAL_ORDER_SHAPE_INVALID');
  if (command.order.type === 'PROTECT_ENTRY') return validateProtection(command);
  if (command.order.type === 'REPLACE_SHORT_EXITS') return checkReplacement(command);
  if (command.order.type === 'TAKE_PROFIT') return assertProfitIntent(command);
  if (!ownKeys(command.order, orderKeys)) refuse('MANUAL_ORDER_SHAPE_INVALID');
  const order = command.order;
  const futures = command.exchange === 'binance_futures';
  const symbol = futures ? /^[A-Z0-9]{1,24}USDT$/ : /^KRW-[A-Z0-9]{1,24}$/;
  if (!symbol.test(order.market) || !/^tb-manual-[A-Za-z0-9_-]{8,26}$/.test(order.identifier) ||
    !['BUY', 'SELL'].includes(order.side) || !finitePositive(order.quantity) ||
    !['LIMIT', 'LIMIT_MAKER', 'MARKET'].includes(order.type)) refuse('MANUAL_ORDER_VALUE_INVALID');
  if (boundMarket(command)) return true;
  if ('stop_price' in order && (!futures || order.position_effect !== 'OPEN' ||
    order.position_side !== 'SHORT' || order.type !== 'LIMIT_MAKER' ||
    !finitePositive(order.stop_price) || order.stop_price <= order.price ||
    'time_in_force' in order)) refuse('MANUAL_STOP_INVALID');
  if (order.type === 'MARKET') {
    if ((futures ? order.position_effect !== 'CLOSE' : order.side !== 'SELL') ||
      'price' in order || 'time_in_force' in order) {
      refuse('MANUAL_MARKET_BUY_DISABLED');
    }
  } else if (!finitePositive(order.price) ||
    (order.time_in_force != null && !['GTC', 'IOC', 'FOK'].includes(order.time_in_force))) {
    refuse('MANUAL_LIMIT_INVALID');
  }
  if (futures) {
    if (!['LONG', 'SHORT'].includes(order.position_side) ||
      !['OPEN', 'CLOSE'].includes(order.position_effect) ||
      order.side !== (order.position_side === 'LONG'
        ? order.position_effect === 'OPEN' ? 'BUY' : 'SELL'
        : order.position_effect === 'OPEN' ? 'SELL' : 'BUY')) refuse('MANUAL_FUTURES_INTENT_INVALID');
    if (order.position_effect === 'OPEN') {
      if (!Number.isInteger(command.leverage) || command.leverage < 1 || command.leverage > 20) {
        refuse('MANUAL_LEVERAGE_INVALID');
      }
    } else if ('leverage' in command) refuse('MANUAL_CLOSE_LEVERAGE_INVALID');
  } else if ('leverage' in command || 'position_side' in order || 'position_effect' in order) {
    refuse('MANUAL_SPOT_INTENT_INVALID');
  }
  return true;
}

export function assertManualSignature({ secret, timestamp, nonce, rawBody, signature }) {
  if (typeof secret !== 'string' || secret.length < 32 || typeof signature !== 'string' ||
    !/^[a-f0-9]{64}$/.test(signature)) refuse('MANUAL_ORDER_AUTH_UNAVAILABLE');
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}\n${nonce}\n${rawBody}`).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) refuse('MANUAL_ORDER_AUTH_INVALID');
  return true;
}
