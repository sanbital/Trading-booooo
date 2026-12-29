import { assertManualOrder } from '../gateway/manual-order-authority.mjs';
import { MANUAL_MARGIN_FRACTION, assertManualSymbolBudget } from '../gateway/manual-order-budget.mjs';

// Expand only an explicit, expiring manual request. Reuse the standard signed
// order, replay guard and gateway-side budget checks after sizing.
export function sizeLong(input,exchange,leverage,portfolio,pending,info,now=Date.now()) {
  const {market,identifier,price,expires}=input;
  if (exchange!=='binance_futures'||input.type!=='EQUITY_LIMIT_LONG'||
      Object.keys(input).sort().join(',')!=='expires,identifier,margin_fraction,market,price,type'||
      input.margin_fraction!==MANUAL_MARGIN_FRACTION||!Number.isSafeInteger(expires)||
      expires<=now||expires>now+600000||!Number.isFinite(price)||price<=0||
      info.symbol!==market||info.quote_asset!=='USDT'||portfolio.positions_complete!==true||
      !Array.isArray(portfolio.positions)||portfolio.positions.some(p=>p.market===market))
    throw Error('MANUAL_LONG_REQUEST_OR_POSITION');
  const step=info.quantity_step;
  if (![step,info.price_tick,info.min_quantity,info.max_quantity,info.min_notional,portfolio.total_equity_quote]
       .every(v=>Number.isFinite(v)&&v>0)||
      Math.abs(price/info.price_tick-Math.round(price/info.price_tick))>1e-8)
    throw Error('MANUAL_LONG_FILTERS');
  const lots=Math.floor(portfolio.total_equity_quote*MANUAL_MARGIN_FRACTION*leverage/price/step);
  const quantity=Number((lots*step).toFixed(12));
  if (!Number.isSafeInteger(lots)||quantity<info.min_quantity||quantity>info.max_quantity||
      quantity*price<info.min_notional) throw Error('MANUAL_LONG_LOT');
  const order={market,identifier,price,quantity,side:'BUY',position_effect:'OPEN',
    position_side:'LONG',type:'LIMIT',time_in_force:'GTC'};
  const command={exchange,leverage,order,manual_order:true,action:'create_order'};
  assertManualOrder(command);
  assertManualSymbolBudget(command,portfolio,pending);
  return order;
}

export function confirmLong(row,expected) {
  if(row.client_order_id!==expected.identifier||row.market!==expected.market||
      row.side!=='BUY'||row.raw?.type!=='LIMIT'||row.raw?.timeInForce!=='GTC'||
      !['BOTH','LONG'].includes(row.position_side)||row.reduce_only!==false||
      Number(row.raw?.price)!==expected.price||
      (expected.quantity!=null && Number(row.requested_volume)!==expected.quantity)||
      !['NEW','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED'].includes(row.raw_status))
    throw Error('MANUAL_LONG_READBACK_MISMATCH');
  return {verified_status:row.raw_status,any_fill:row.executed_volume>0};
}
