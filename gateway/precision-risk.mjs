// Read-only portfolio simulation. No raw balances, order IDs or position rows may leave this module.
const number = v => v != null && v !== '' && Number.isFinite(+v);
const positive = x => number(x) && +x > 0;
const round = x => +x.toFixed(8);
const requireData = condition => { if (!condition) throw Error("PRECISION_EVIDENCE_INCOMPLETE"); };

export function validateScenario({ exchange, symbol, entry, stop, side, targets, manual_lots }) {
  requireData(['binance_futures','upbit'].includes(exchange) && /^[A-Z0-9]{1,20}$/.test(symbol)
    && typeof symbol==='string' && positive(entry) && positive(stop)
    && ['SHORT','LONG'].includes(side) && (exchange!=='upbit'||side==='LONG')
    && Array.isArray(targets) && targets.every(positive)
    && (manual_lots===undefined?targets.length===3:
       exchange==='binance_futures' && side==='SHORT' && [2,3].includes(targets.length) &&
       Array.isArray(manual_lots) && manual_lots.length===targets.length &&
       manual_lots.every(x=>Number.isFinite(x)&&x>0)));
  const sign=side==='LONG'?1:-1;
  requireData(sign*(entry-stop)>0 && targets.every((t,i)=>sign*(t-(i?targets[i-1]:entry))>0));
}

export function futuresScenario(input, account, pending, info, brackets, dual, manual) {
  validateScenario(input);
  const symbol=input.symbol+'USDT';
  const equity=Number(account.totalMarginBalance);
  requireData(equity>0 && number(account.availableBalance) && number(account.totalMaintMargin)
    && typeof account.canTrade==='boolean' && typeof dual==='boolean'
    && Array.isArray(account.positions) && account.positions.every(p=>p.symbol&&number(p.positionAmt))
    && pending.complete===true && Array.isArray(pending.orders) && Array.isArray(pending.algos)
    && [...pending.orders,...pending.algos].every(r=>r.symbol)
    && info.symbol===symbol && positive(info.quantity_step) && positive(info.min_notional));
  const rows=account.positions.filter(p=>p.symbol===symbol);
  const pos=rows[0];
  const leverage=Number(pos?.leverage);
  requireData(Number.isInteger(leverage)&&leverage>0 && typeof pos.isolated==='boolean');
  const sizes=input.manual_lots;
  const quantity=sizes?sizes.reduce((sum,q)=>sum+q,0):Math.floor((0.4*equity*leverage/input.entry)/info.quantity_step)*info.quantity_step;
  const exposure=quantity*input.entry;
  const loss=quantity*Math.abs(input.entry-input.stop);
  const bracket=brackets.find(r=>r.symbol===symbol)?.brackets?.find(
    b=>b.notionalFloor<=quantity*Math.max(input.entry,input.stop) && b.notionalCap>quantity*Math.max(input.entry,input.stop));
  requireData(bracket && positive(bracket.maintMarginRatio) && number(bracket.cum));
  const required=Math.max(0,quantity*Math.max(input.entry,input.stop)*bracket.maintMarginRatio-bracket.cum);
  const stress=account.positions.filter(p=>+p.positionAmt!==0).reduce((total,p)=>{
    requireData(number(p.notional));
    return total+Math.abs(+p.notional)*0.05;
  },0);
  const free=Number(account.availableBalance);
  // Simultaneous 5% adverse mark shock to existing positions and stop on the candidate.
  // Include a cost reserve and cap the candidate buffer at isolated margin.
  const risk=loss+exposure*0.002;
  const buffer=Math.min(exposure/leverage, equity-account.totalMaintMargin-stress)-required-risk;
  const ok=quantity>=info.min_quantity && quantity<=Math.min(info.max_quantity,info.market_max_quantity)
    && exposure>=info.min_notional && input.targets.every((t,i)=>{
      const size=sizes?sizes[i]:Math.floor(quantity*[.4,.35,.25][i]/info.quantity_step)*info.quantity_step;
      return Math.abs(size/info.quantity_step-Math.round(size/info.quantity_step))<1e-7 && size>=info.min_quantity && size*t>=info.min_notional;
    });
  // Post-only entry fee reserve. Retain full round-trip stress for liquidation.
  const fundingNeeded=exposure/leverage+exposure*(sizes ? (sizes.length===3 ? .0006 : .0003) : .002);
  const unique=rows.every(p=>+p.positionAmt===0)
    && ![...pending.orders,...pending.algos].some(r=>r.symbol===symbol);
  const types=info.raw.orderTypes;
  requireData(Array.isArray(types));
  return {
    account_permissions:manual && account.canTrade && !dual && leverage<=20,
    duplicate_check:unique,
    exit_support:manual && !dual && ['LIMIT','STOP_MARKET','MARKET','TAKE_PROFIT'].every(t=>types.includes(t)),
    liquidation_buffer:buffer>0 && !dual && exposure>0,
    portfolio_risk:{basis:'configured_leverage',leverage,margin_mode:pos.isolated?'isolated':'cross',
      notional_per_equity:round(exposure/equity),margin_fraction:round(exposure/leverage/equity),
      stop_plus_existing_5pct_shock:round((stress+risk)/equity),estimated_buffer_fraction:round(buffer/equity),
      budget_available:free>=fundingNeeded, valid_lots:ok,
      within_bracket:leverage<=bracket.initialLeverage, symbol_held:rows.some(p=>+p.positionAmt!==0),
      symbol_pending:[...pending.orders,...pending.algos].some(r=>r.symbol===symbol),
      feasible:ok && free>=fundingNeeded && leverage<=bracket.initialLeverage && buffer>0},
    observed_at:Date.now()
  };
}

export function spotScenario(input,portfolio,orders,chance,manual) {
  validateScenario(input);
  const market='KRW-'+input.symbol;
  const equity=portfolio.total_equity_quote;
  requireData(positive(equity) && number(portfolio.available_quote) && portfolio.unpriced_assets.length===0 &&
    Array.isArray(orders) && orders.length<100 && chance.market?.id===market && chance.bid_account?.currency==='KRW'
    && Array.isArray(chance.market.order_sides));
  const notional=.4*equity;
  const used=portfolio.accounts.some(a=>a.currency===input.symbol && +a.balance + +a.locked>0);
  return {account_permissions:manual && chance.market.state==='active' && chance.market.order_sides.includes('bid'),
    duplicate_check:orders.length===0 && !used,
    // Native protective stop orders are not implemented on the manual KRW route.
    exit_support:false,
    portfolio_risk:{basis:'cash',notional_per_equity:.4,margin_fraction:.4,
      stop_plus_existing_5pct_shock:round(.4*Math.abs(input.entry-input.stop)/input.entry+
        Math.max(0,1-(portfolio.available_quote+portfolio.locked_quote)/equity)*.05),
      feasible:portfolio.available_quote>=notional*1.0005 && notional*.25>=5000},
    observed_at:Date.now()};
}
