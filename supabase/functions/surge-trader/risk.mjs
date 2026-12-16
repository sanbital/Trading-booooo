export const POLICY = Object.freeze({
  marginFraction: 0.40,
  maxSlotsPerVenue: 2,
  leverage: Object.freeze({ binance_futures: 3, upbit: 1 }),
  tp1Pct: 0.05,
  tp1Fraction: 0.50,
  tp2Pct: 0.10,
  hardStopPct: 0.10,
  maxEntrySpreadPct: 0.0025,
  maxHoldMs: Object.freeze({ binance_futures: 30 * 60_000, upbit: 30 * 60_000 }),
});

function positive(value) {
  return Number.isFinite(value) && value > 0;
}

function nonnegative(value) {
  return Number.isFinite(value) && value >= 0;
}

function stepDecimals(step) {
  const [mantissa, exponent = "0"] = String(step).split("e");
  return Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent));
}

export function floorToStep(quantity, step) {
  if (!positive(quantity) || !positive(step)) return 0;
  const units = quantity / step;
  const precision = stepDecimals(step);
  if (!Number.isFinite(units) || units >= Number.MAX_SAFE_INTEGER || precision > 100) return 0;
  // Decimal exchange quantities can acquire a few ULPs of error in division.
  const roundingNoise = Math.min(1e-9, 4 * Number.EPSILON * Math.max(1, units));
  const wholeUnits = Math.floor(units + roundingNoise);
  return Number((wholeUnits * step).toFixed(precision));
}

function comparePrice(value, threshold) {
  const noise = 4 * Number.EPSILON * Math.max(Math.abs(value), Math.abs(threshold));
  if (Math.abs(value - threshold) <= noise) return 0;
  return Math.sign(value - threshold);
}

export function entryBookRejection(venue, { bid, ask }, { high, close, breakoutLevel }) {
  const midpoint = (bid + ask) / 2;
  const highFloor = venue === "upbit" ? 0.99 : 0.985;
  if ((ask - bid) / midpoint > POLICY.maxEntrySpreadPct) return "ENTRY_SPREAD_TOO_WIDE";
  if (comparePrice(midpoint, high * highFloor) < 0) return "ENTRY_PULLED_BACK_FROM_HIGH";
  if (comparePrice(ask, close * 1.0075) > 0) return "ENTRY_EXTENDED_FROM_CLOSE";
  if (positive(breakoutLevel) && comparePrice(bid, breakoutLevel) < 0) return "ENTRY_BREAKOUT_NOT_HELD";
  return null;
}

export function sizeEntry({
  equity, available, venue, ask, quantityStep, minQuantity = 0, minNotional = 0,
}) {
  const leverage = Object.hasOwn(POLICY.leverage, venue) ? POLICY.leverage[venue] : null;
  if (!leverage || ![equity, available, ask, quantityStep].every(positive) ||
    ![minQuantity, minNotional].every(nonnegative)) return null;

  const budget = Math.min(POLICY.marginFraction * equity, available);
  const quantity = floorToStep(budget * leverage / ask, quantityStep);
  const notional = quantity * ask;
  if (!positive(quantity) || !positive(notional) || quantity < minQuantity ||
    comparePrice(notional, minNotional) < 0) return null;

  return { quantity, leverage, margin: notional / leverage, notional };
}

export function decideExit({
  entryPrice, highBid, initialQty, remainingQty, tp1FilledQty = 0, bid, quantityStep,
  breakoutLevel, confirmedClose, holdUntilMs, nowMs,
}) {
  const hold = { highBid, reason: null, quantity: 0 };
  if (![entryPrice, initialQty, bid, quantityStep].every(positive) ||
    ![remainingQty, tp1FilledQty].every(nonnegative)) return hold;

  hold.highBid = Math.max(entryPrice, positive(highBid) ? highBid : entryPrice, bid);
  const tp1Price = entryPrice * (1 + POLICY.tp1Pct);
  const whole = floorToStep(remainingQty, quantityStep);
  if (whole <= 0) return hold;

  if (comparePrice(bid, entryPrice * (1 - POLICY.hardStopPct)) <= 0) {
    return { highBid: hold.highBid, reason: "HARD_STOP", quantity: whole };
  }
  if (comparePrice(hold.highBid, tp1Price) > 0 && comparePrice(bid, entryPrice) <= 0) {
    return { highBid: hold.highBid, reason: "BREAKEVEN", quantity: whole };
  }
  if (comparePrice(bid, entryPrice * (1 + POLICY.tp2Pct)) >= 0) {
    return { highBid: hold.highBid, reason: "TP2", quantity: whole };
  }
  if (Number.isSafeInteger(holdUntilMs) && holdUntilMs > 0 && nowMs >= holdUntilMs) {
    return { highBid: hold.highBid, reason: "TIME_LIMIT", quantity: whole };
  }
  if (comparePrice(bid, tp1Price) >= 0) {
    const target = floorToStep(initialQty * POLICY.tp1Fraction, quantityStep);
    const remainingTarget = Math.min(remainingQty, target - tp1FilledQty);
    const quantity = floorToStep(remainingTarget, quantityStep);
    if (quantity > 0) return { highBid: hold.highBid, reason: "TP1", quantity };
  }
  if (positive(breakoutLevel) && positive(confirmedClose) &&
    comparePrice(confirmedClose, breakoutLevel) < 0 && comparePrice(bid, breakoutLevel) < 0) {
    return { highBid: hold.highBid, reason: "BREAKOUT_INVALIDATED", quantity: whole };
  }
  return hold;
}
