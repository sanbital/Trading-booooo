import { assertProfitCapacity } from './manual-order-profit.mjs';
export const MANUAL_MARGIN_FRACTION = 0.40;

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
  if (existingMargin + newMargin > equity * MANUAL_MARGIN_FRACTION + 1e-8) {
    refuse('MANUAL_SYMBOL_MARGIN_EXCEEDED');
  }
  if (newMargin > available + 1e-8) refuse('MANUAL_AVAILABLE_MARGIN_EXCEEDED');
  return true;
}
