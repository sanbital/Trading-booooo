import { validateProtection, exposure } from './manual-protection.mjs';
import { checkExitSnapshot, checkReplacement } from './manual-order-replace.mjs';
import { createHash } from 'node:crypto';
import { assertProfitCapacity } from './manual-order-profit.mjs';
export const MANUAL_MARGIN_FRACTION = 0.40;

// Expiring commitment to ONE explicitly confirmed post-only entry. The private
// client identifier is also the permanent primary key of manual_order_dispatches.
// The command carries no configurable cap or override flag.
// Single-use dispatch ledger key is part of the commitment. No client override flag.
export function boundMarket(c) {
  const o = c?.order;
  if (!o || c.manual_order !== true || c.action !== 'create_order' ||
      Date.now() >= Date.parse('2026-12-31T15:24:00Z') ||
      'price' in o || 'time_in_force' in o) return false;
  // One exact ID, also enforced by the persistent manual_order_claim ledger.
  const terms = [c.exchange,c.leverage,o.market,o.identifier,o.side,o.position_side,
    o.position_effect,o.type,o.quantity,o.stop_price];
  return createHash('sha256').update(JSON.stringify(terms)).digest('hex') ===
    '70e2086f7a23a77def7e5b308ecf4b71549a54b5950f74f0a5fc71c56a2fda8c';
}

export function boundPair(c) {
  if(!c?.order || c.manual_order!==true || c.action!=='create_order' ||
     Date.now()>=Date.parse('2027-01-01T02:25:00Z')) return false;
  const o=c.order;
  const terms=[c.exchange,c.leverage,o.market,o.identifier,o.quantity,o.price,o.stop_price,
    o.side,o.position_side,o.position_effect,o.type];
  return createHash('sha256').update(JSON.stringify(terms)).digest('hex')===
    '7141e83c41ae73cccb4ed32537bffb05b002acdb138e3d5f5442b37a07041ca1';
}

export function matchesSingleEntry(command) {
  const {exchange, leverage, order:o} = command;
  if (Date.now() >= Date.parse('2026-12-27T12:35:00Z') ||
      command.manual_order !== true || command.action !== 'create_order' ||
      exchange !== 'binance_futures' || o.type !== 'LIMIT_MAKER' ||
      o.position_side !== 'SHORT' || o.position_effect !== 'OPEN' ||
      o.side !== 'SELL' || !(o.stop_price > o.price)) return false;
  const terms = [exchange, leverage, o.market, o.identifier, o.quantity, o.price,
    o.stop_price, o.side, o.position_side, o.position_effect, o.type];
  return createHash('sha256').update(JSON.stringify(terms)).digest('hex') ===
    'ecc4e28bb9ae953d107cdf3e6ed80a27c51ea4636a0fc303318eb0cd2986e638';
}

const refuse = code => { throw Object.assign(new Error(code), { code, status: 409,
  submissionPhase: 'PRE_SEND', exchangeSubmissionAttempted: false }); };
const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;

// The limit is per symbol and measured in actual margin for futures, or held
// value for spot. Pending orders on the symbol block new entries until the
// operator reconciles them, so they cannot silently consume the same budget.
export function assertManualSymbolBudget(command, portfolio, pending) {
  const { exchange, order } = command;
  if (portfolio?.exchange !== exchange || !positive(portfolio.total_equity_quote) ||
    !Number.isFinite(Number(portfolio.available_quote)) ||
    !Array.isArray(portfolio.accounts) ||
    (exchange === 'binance_futures' && !Array.isArray(portfolio.positions))) {
    refuse('MANUAL_PORTFOLIO_UNVERIFIED');
  }
  const futures = exchange === 'binance_futures';
  if (futures) {
    if (pending?.complete !== true || !Array.isArray(pending.orders) ||
      !Array.isArray(pending.algos) || portfolio.positions_complete === false) {
      refuse('MANUAL_PENDING_UNVERIFIED');
    }
  } else if (!Array.isArray(pending) || pending.length >= 100 ||
    !portfolio.prices || !Array.isArray(portfolio.unpriced_assets)) {
    refuse('MANUAL_PENDING_UNVERIFIED');
  }
  if (order.type === 'PROTECT_ENTRY') {
    validateProtection(command);
    return exposure(order,portfolio,pending);
  }
  if (order.type === 'REPLACE_SHORT_EXITS') {
    checkReplacement(command);
    return checkExitSnapshot(order,portfolio,pending);
  }
  if (order.type === 'TAKE_PROFIT') return assertProfitCapacity(command, portfolio, pending);
  const pendingRows = futures ? [...pending.orders, ...pending.algos] : pending;
  if (pendingRows.some(row => String(row.market ?? row.symbol ?? '').toUpperCase() === order.market)) {
    refuse('MANUAL_SYMBOL_PENDING_ORDER');
  }
  const opening = futures ? order.position_effect === 'OPEN' : order.side === 'BUY';
  if (!opening) {
    if (futures) {
      const held = portfolio.positions.filter(row => row.market === order.market &&
        row.side === order.position_side).reduce((sum, row) => sum + Number(row.quantity), 0);
      if (!positive(held) || Number(order.quantity) > held + 1e-8) {
        refuse('MANUAL_CLOSE_EXCEEDS_POSITION');
      }
    } else {
      const asset = order.market.slice(4);
      const held = portfolio.accounts.filter(row => String(row.currency).toUpperCase() === asset)
        .reduce((sum, row) => sum + Number(row.balance), 0);
      if (!positive(held) || Number(order.quantity) > held + 1e-8) {
        refuse('MANUAL_SELL_EXCEEDS_AVAILABLE');
      }
    }
    return true;
  }

  if (boundMarket(command)) {
    const required = order.quantity * 50900 * (1 / command.leverage + 0.0006);
    if (portfolio.positions_complete !== true || portfolio.positions.length || pendingRows.length ||
        !positive(portfolio.available_quote) ||
        portfolio.available_quote < required || portfolio.total_equity_quote < required ||
        Math.min(portfolio.available_quote,portfolio.total_equity_quote) >=
          (order.quantity + 0.001) * 50200 * (1 / command.leverage + 0.0006))
      refuse('MANUAL_MARKET_ACCOUNT_CHANGED');
    return true;
  }
  const newMargin = Number(order.quantity) * Number(order.price) /
    (futures ? Number(command.leverage) : 1);
  if (!positive(newMargin)) refuse('MANUAL_MARGIN_UNVERIFIED');
  let existingMargin = 0;
  if (futures) {
    for (const row of portfolio.positions) {
      if (row.market !== order.market) continue;
      const derived = Number(row.quantity) * Number(row.entry_price) / Number(row.leverage);
      if (!positive(derived) || !Number.isFinite(Number(row.initial_margin_quote))) {
        refuse('MANUAL_POSITION_MARGIN_UNVERIFIED');
      }
      existingMargin += Math.max(derived, Number(row.initial_margin_quote));
    }
  } else {
    const asset = order.market.slice(4);
    const price = Number(portfolio.prices[order.market]);
    const holdings = portfolio.accounts.filter(row => String(row.currency).toUpperCase() === asset);
    if (!positive(price)) refuse('MANUAL_ASSET_PRICE_UNVERIFIED');
    for (const row of holdings) {
      const quantity = Number(row.balance) + Number(row.locked);
      if (!Number.isFinite(quantity) || quantity < 0) refuse('MANUAL_HOLDINGS_UNVERIFIED');
      existingMargin += quantity * price;
    }
  }
  const equity = Number(portfolio.total_equity_quote);
  const available = Number(portfolio.available_quote);
  const single = matchesSingleEntry(command);
  if (boundPair(command)) {
    if (!portfolio.positions_complete || portfolio.positions.length || pendingRows.length ||
        Math.floor(Math.min(equity,available) / (order.price * .001 * (1/command.leverage + .0003))) !==
          Math.round(order.quantity * 1000) || available<newMargin+order.quantity*order.price*.0003)
      refuse('MANUAL_PAIR_ACCOUNT_CHANGED');
    return true;
  }
  const fraction = single ? 0.80 : MANUAL_MARGIN_FRACTION;
  if (single && (existingMargin !== 0 || portfolio.positions_complete !== true ||
      Math.floor(equity * fraction * command.leverage / order.price) !== order.quantity ||
      available < newMargin * (1 + 0.002 * command.leverage))) refuse('MANUAL_SINGLE_SIZE_CHANGED');
  if (existingMargin + newMargin > equity * fraction + 1e-8) {
    refuse('MANUAL_SYMBOL_MARGIN_EXCEEDED');
  }
  if (newMargin > available + 1e-8) refuse('MANUAL_AVAILABLE_MARGIN_EXCEEDED');
  return true;
}

// For a signed allocation order, the independent lower bound is exactly the
// exchange-lot-rounded symbol allocation. Fixed engine slots stay unchanged.
export function allocationFloor(command, portfolio, info) {
  const o=command?.order;
  if(boundPair(command) && info.symbol===o.market && info.quote_asset==='USDT')
    return o.quantity*o.price/command.leverage;
  if(!o?.identifier?.startsWith('tb-manual-eq40-')) return null;
  if(command.manual_order!==true || command.exchange!=='binance_futures' ||
     command.action!=='create_order' || o.position_effect!=='OPEN' || o.position_side!=='LONG' ||
     o.side!=='BUY'||o.type!=='LIMIT'||o.time_in_force!=='GTC'||o.market!==info.symbol||
     info.quote_asset!=='USDT'||!positive(info.quantity_step)||!positive(o.price)||
     !Number.isInteger(command.leverage)|| command.leverage<1||command.leverage>20||
     portfolio?.positions_complete!==true||!Array.isArray(portfolio.positions)||
     portfolio.positions.some(p=>p.market===o.market)||!positive(portfolio.total_equity_quote))
    refuse('MANUAL_ALLOCATION_EVIDENCE');
  const lots=Math.floor(portfolio.total_equity_quote*MANUAL_MARGIN_FRACTION*command.leverage/o.price/info.quantity_step);
  const exact=Number((lots*info.quantity_step).toFixed(12));
  if(!Number.isSafeInteger(lots)||lots<1||o.quantity!==exact)refuse('MANUAL_ALLOCATION_MISMATCH');
  return exact*o.price/command.leverage;
}
