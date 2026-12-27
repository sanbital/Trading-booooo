import { assertManualSymbolBudget } from './manual-order-budget.mjs';

function fail(code) {
  throw Object.assign(new Error(code), { code, status: 409 });
}

// A native stop is independent of the entry. Require a flat symbol and no
// other orders. Never accept the stop as authority for a different entry.
export function manualStop(order, dual) {
  return {
    symbol: order.market, clientAlgoId: order.identifier.replace(/^tb-manual-/, 'tb-msl-'),
    side: 'BUY', positionSide: dual ? 'SHORT' : 'BOTH',
    // Binance rejects closePosition while flat. Bind the maximum exit
    // quantity to this entry. Hedge mode uses BUY/SHORT to reduce.
    algoType: 'CONDITIONAL', type: 'STOP_MARKET', quantity: order.quantity,
    ...(dual ? {} : { reduceOnly: 'true' }),
    workingType: 'CONTRACT_PRICE', triggerPrice: order.stop_price, priceProtect: 'false',
  };
}

export function verifyManualStop(row, stop) {
  if (!row || row.clientAlgoId !== stop.clientAlgoId || row.symbol !== stop.symbol ||
    row.side !== stop.side || row.positionSide !== stop.positionSide ||
    row.algoType !== stop.algoType || row.orderType !== stop.type ||
    row.algoStatus !== 'NEW' || row.workingType !== stop.workingType ||
    String(row.closePosition) !== 'false' || String(row.priceProtect) !== 'false' ||
    Number(row.quantity) !== stop.quantity ||
    (stop.positionSide === 'BOTH' && String(row.reduceOnly) !== 'true') ||
    Number(row.triggerPrice) !== stop.triggerPrice) fail('MANUAL_STOP_UNVERIFIED');
}

export async function prepareManualEntry(command, { dual, read, arm, disarm }) {
  const { order } = command;
  const check = async stop => {
    const { portfolio, orders, algos, observation } = await read();
    if (!Array.isArray(orders) || !Array.isArray(algos) ||
      observation?.source !== 'BINANCE_ACCOUNT_STREAM' || portfolio?.positions_complete !== true)
      fail('MANUAL_STREAM_UNVERIFIED');
    if (order.stop_price != null && portfolio.positions.some(p => p.market === order.market))
      fail('MANUAL_STOP_REQUIRES_FLAT_SYMBOL');
    let pending = algos;
    if (stop) {
      const own = algos.filter(a => a.clientAlgoId === stop.clientAlgoId);
      if (own.length !== 1) fail('MANUAL_STOP_UNVERIFIED');
      verifyManualStop(own[0], stop);
      pending = algos.filter(a => a !== own[0]);
    }
    assertManualSymbolBudget(command, portfolio, { complete: true, orders, algos: pending });
    return observation;
  };
  const observation = await check();
  if (order.stop_price == null) return { observation };
  const stop = manualStop(order, dual);
  const ack = await arm(stop, observation);
  if (ack?.clientAlgoId !== stop.clientAlgoId || ack.symbol !== stop.symbol || !ack.algoId)
    fail('MANUAL_STOP_ACK_UNKNOWN');
  // Remove only this newly accepted stop if entry was never transmitted.
  const cleanup = async () => {
    const response = await disarm(stop.clientAlgoId);
    if (String(response?.code) !== '200') fail('MANUAL_STOP_CLEANUP_UNVERIFIED');
  };
  try {
    return { observation: await check(stop), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
