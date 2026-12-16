import assert from "node:assert/strict";
import test from "node:test";
import { decideExit, floorToStep, POLICY, sizeEntry } from "./risk.mjs";

const size = (options = {}) => sizeEntry({
  equity: 1000, available: 800, venue: "binance_futures", ask: 10,
  quantityStep: 0.1, minQuantity: 0.1, minNotional: 5, ...options,
});

const action = (options = {}) => decideExit({
  entryPrice: 100, highBid: 100, initialQty: 10, remainingQty: 10,
  tp1FilledQty: 0, bid: 100, quantityStep: 0.1, ...options,
});

test("allocates forty percent of equity at venue leverage, constrained by free funds", () => {
  assert.equal(POLICY.maxSlotsPerVenue, 2);
  assert.deepEqual(size(), { quantity: 120, leverage: 3, margin: 400, notional: 1200 });
  assert.deepEqual(size({ venue: "upbit" }), { quantity: 40, leverage: 1, margin: 400, notional: 400 });
  assert.deepEqual(size({ available: 50 }), { quantity: 15, leverage: 3, margin: 50, notional: 150 });
  assert.equal(size({ minNotional: 1201 }), null);
  assert.equal(size({ minQuantity: 121 }), null);
  assert.equal(size({ available: 0 }), null);
  assert.equal(size({ venue: "binance_spot" }), null);
});

test("uses gross price levels, retains the bid peak, and stops at minus ten regardless of peak", () => {
  assert.deepEqual(action({ bid: 90 }), { highBid: 100, reason: "HARD_STOP", quantity: 10 });
  assert.equal(action({ highBid: 110, bid: 85 }).reason, "HARD_STOP");
  assert.equal(action({ bid: 90.01 }).reason, null);
  assert.equal(action({ bid: 89.999 }).quantity, 10);
  assert.equal(action({ highBid: 106, bid: 102 }).highBid, 106);
});

test("exactly plus five takes half; only above plus five arms the breakeven exit", () => {
  assert.deepEqual(action({ bid: 105 }), { highBid: 105, reason: "TP1", quantity: 5 });
  assert.equal(action({ highBid: 105, bid: 100 }).reason, null);
  assert.deepEqual(action({ highBid: 105.01, bid: 100, tp1FilledQty: 5, remainingQty: 5 }), {
    highBid: 105.01, reason: "BREAKEVEN", quantity: 5,
  });
  assert.equal(action({ highBid: 105.01, bid: 100.01 }).reason, null);
  assert.equal(action({ highBid: 105.01, bid: 99 }).reason, "BREAKEVEN");
});

test("completes TP1 from confirmed partial fills without reselling the targeted half", () => {
  assert.equal(action({ bid: 106, remainingQty: 7, tp1FilledQty: 3 }).quantity, 2);
  assert.equal(action({ bid: 106, remainingQty: 5, tp1FilledQty: 5 }).reason, null);
  assert.equal(action({
    bid: 106, initialQty: 0.3, remainingQty: 0.2, tp1FilledQty: 0.1, quantityStep: 0.01,
  }).quantity, 0.05);
  assert.equal(action({ bid: 106, remainingQty: 1, tp1FilledQty: 3 }).quantity, 1);
});

test("plus ten routes the full residual, including a gap across both profit targets", () => {
  assert.deepEqual(action({ bid: 110 }), { highBid: 110, reason: "TP2", quantity: 10 });
  assert.deepEqual(action({ bid: 113, remainingQty: 5, tp1FilledQty: 5 }), {
    highBid: 113, reason: "TP2", quantity: 5,
  });
});

test("the holding deadline closes the full residual and retains hard-stop priority", () => {
  const deadline = { holdUntilMs: 600000 };
  assert.equal(action({ ...deadline, bid: 101, nowMs: 599999 }).reason, null);
  assert.deepEqual(action({ ...deadline, bid: 105, remainingQty: 5, nowMs: 600000 }), {
    highBid: 105, reason: "TIME_LIMIT", quantity: 5,
  });
  assert.equal(action({ ...deadline, bid: 90, nowMs: 600000 }).reason, "HARD_STOP");
  assert.equal(action({ bid: 101, nowMs: 600000 }).reason, null);
});

test("tolerates binary arithmetic only at decimal step and threshold boundaries", () => {
  assert.equal(floorToStep(0.3 - 0.2, 0.01), 0.1);
  assert.equal(floorToStep(0.029, 0.01), 0.02);
  assert.equal(floorToStep(0.00000015999, 1e-8), 1.5e-7);
  assert.equal(action({ entryPrice: 0.12, bid: 0.126 }).reason, "TP1");
  assert.equal(action({ entryPrice: 0.12, highBid: 0.126, bid: 0.12 }).reason, null);
  assert.equal(action({ entryPrice: 0.12, highBid: 0.126001, bid: 0.12 }).reason, "BREAKEVEN");
});
