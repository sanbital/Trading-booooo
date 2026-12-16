import assert from "node:assert/strict";
import test from "node:test";
import { classifyPriceStructure } from "./structure.mjs";

function bars(prices) {
  return prices.map((close, i) => ({ openMs: i * 300000, high: close + 1, low: close - 1, close }));
}

test("a bounce in a sequence of lower highs and lows must reclaim the prior high", () => {
  const history = bars([100, 104, 112, 109, 106, 102, 105, 109, 106, 100, 96, 100, 102]);
  assert.deepEqual(classifyPriceStructure(history, 110), { pattern: "LOWER_HIGH_BOUNCE", level: 113 });
  assert.deepEqual(classifyPriceStructure(history, 114), { pattern: "SWING_HIGH_BREAKOUT", level: 110 });
});

test("head and shoulders requires a neckline break before the signal and an unreclaimed shoulder", () => {
  const history = [90, 97, 106, 102, 96, 91, 98, 108, 119, 108, 101, 90, 103, 107, 103, 95];
  assert.equal(classifyPriceStructure(bars([...history, 92, 93, 94]), 106).pattern, "NO_CONFIRMED_PATTERN");
  const confirmed = bars([...history, 88, 92, 94]);
  assert.deepEqual(classifyPriceStructure(confirmed, 106), {
    pattern: "CONFIRMED_HEAD_AND_SHOULDERS", level: 108, neckline: 89,
  });
  assert.equal(classifyPriceStructure(confirmed, 110).pattern, "LOWER_HIGH_BOUNCE");
  assert.equal(classifyPriceStructure(confirmed, 121).pattern, "SWING_HIGH_BREAKOUT");
});

test("unconfirmed pivots and missing neighboring candles do not create a structural signal", () => {
  const history = bars([100, 102, 108, 102, 100]);
  assert.equal(classifyPriceStructure(history.slice(0, 4), 110).pattern, "NO_CONFIRMED_PATTERN");
  assert.equal(classifyPriceStructure(history.filter((_, i) => i !== 1), 110).pattern, "NO_CONFIRMED_PATTERN");
  assert.deepEqual(classifyPriceStructure(history, 110), { pattern: "SWING_HIGH_BREAKOUT", level: 109 });
});
