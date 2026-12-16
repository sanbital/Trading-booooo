const BAR_MS = 5 * 60_000;

function trough(lows, left, right) {
  return lows.reduce((lowest, low) =>
    low.index > left && low.index < right && (!lowest || low.price < lowest.price) ? low : lowest, null);
}

export function classifyPriceStructure(bars, signalClose) {
  const highs = [];
  const lows = [];
  for (let i = 2; i + 2 < bars.length; i++) {
    const pivot = bars[i];
    const neighbors = [bars[i - 2], bars[i - 1], bars[i + 1], bars[i + 2]];
    if (neighbors[0].openMs !== pivot.openMs - 2 * BAR_MS || neighbors[1].openMs !== pivot.openMs - BAR_MS ||
      neighbors[2].openMs !== pivot.openMs + BAR_MS || neighbors[3].openMs !== pivot.openMs + 2 * BAR_MS) continue;
    if (neighbors.every((bar) => pivot.high > bar.high)) highs.push({ index: i, price: pivot.high });
    if (neighbors.every((bar) => pivot.low < bar.low)) lows.push({ index: i, price: pivot.low });
  }

  const [left, head, right] = highs.slice(-3);
  if (right && signalClose < right.price) {
    const firstLow = trough(lows, left.index, head.index);
    const secondLow = trough(lows, head.index, right.index);
    const prominence = head.price - Math.max(left.price, right.price);
    // Both shoulders and neckline lows must be closer to each other than the head rises above the shoulders.
    if (prominence > 0 && firstLow && secondLow &&
      Math.abs(left.price - right.price) <= prominence &&
      Math.abs(firstLow.price - secondLow.price) <= prominence) {
      const neckline = Math.min(firstLow.price, secondLow.price);
      if (bars.slice(right.index + 1).some(({ close }) => close < neckline)) {
        return { pattern: "CONFIRMED_HEAD_AND_SHOULDERS", level: right.price, neckline };
      }
    }
  }

  const [olderHigh, recentHigh] = highs.slice(-2);
  const [olderLow, recentLow] = lows.slice(-2);
  if (recentHigh && recentLow && recentHigh.price < olderHigh.price && recentLow.price < olderLow.price &&
    olderHigh.index < olderLow.index && olderLow.index < recentHigh.index && recentHigh.index < recentLow.index &&
    signalClose < olderHigh.price) {
    return { pattern: "LOWER_HIGH_BOUNCE", level: olderHigh.price };
  }
  const lastHigh = highs.at(-1);
  if (lastHigh && signalClose > lastHigh.price) return { pattern: "SWING_HIGH_BREAKOUT", level: lastHigh.price };
  return { pattern: "NO_CONFIRMED_PATTERN", level: lastHigh?.price ?? null };
}
