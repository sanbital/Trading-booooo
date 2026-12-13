import assert from "node:assert/strict";
import test from "node:test";
import { runLocked } from "./engine.mjs";

const now = 10_000_000;
const mkCandidate = (asset, more = {}) => ({
  asset, upbitMarket: "KRW-" + asset, futuresSymbol: asset + "USDT",
  closeMs: now - 5000, upbitReturn: 0.04, futuresReturn: 0.04, upbitAsk: 100, score: 3, ...more,
});
const fill = (filledQty, averagePrice = 100, status = "FILLED") => ({
  status, filledQty, averagePrice, orderId: "exchange-id", terminal: true,
});
const holding = (more = {}) => ({
  asset: "AAA", venue: "upbit", symbol: "KRW-AAA", entryPrice: 100, highBid: 100,
  initialQty: 10, remainingQty: 10, tp1FilledQty: 0, pending: null, ...more,
});

function rig(more = {}) {
  const state = { positions: [], cooldown: {}, receipts: [] };
  const snapshots = [];
  const requests = [];
  const lookupRequests = [];
  const venue = {
    async portfolio() {
      return { equity: 1000, available: 1000 };
    },
    async market() {
      return { ask: 100, bid: 99, quantityStep: 0.01, observedAtMs: now };
    },
    async order(request) {
      requests.push(request);
      return (more.order ?? (() => fill(request.quantity)))(request);
    },
    async lookup(request) {
      lookupRequests.push(request);
      return (more.lookup ?? (() => ({ status: "NOT_FOUND", terminal: false })))(request);
    },
    ...more.venue,
  };
  const env = {
    state, persist: async (value) => snapshots.push(structuredClone(value)),
    venue, allowOrders: async () => true, clock: () => now, candidates: [],
  };
  return { env, state, snapshots, requests, lookupRequests };
}

test("chooses Upbit on ties, reserves at most two shared slots, and writes intent before submit", async () => {
  const h = rig({ order: (request) => {
    assert.equal(h.snapshots.at(-1).positions.at(-1).pending.clientId, request.clientId);
    assert.match(request.clientId, /^tb-surge-[a-f0-9]{27}$/);
    return fill(request.quantity);
  } });
  await runLocked({
    ...h.env,
    candidates: [mkCandidate("AAA"), mkCandidate("BBB", { score: 4 }), mkCandidate("CCC", { score: 2 })],
  });
  assert.deepEqual(h.requests.map((req) => [req.venue, req.symbol, req.quantity]), [
    ["upbit", "KRW-BBB", 4], ["upbit", "KRW-AAA", 4],
  ]);
  assert.equal(new Set(h.requests.map((req) => req.clientId)).size, 2);
  assert.equal(h.state.positions.length, 2);
  assert.equal(h.state.positions[0].entryPrice, 100);
  assert.equal(h.state.positions[0].initialQty, 4);
});

test("does not call order if paused after intent was saved and leaves no unsent reservation", async () => {
  const h = rig();
  await assert.rejects(runLocked({ ...h.env, candidates: [mkCandidate("AAA")], allowOrders: async () => false }),
    /SURGE_ORDERS_DISABLED/);
  assert.equal(h.requests.length, 0);
  assert.equal(h.snapshots.length, 2);
  assert.ok(h.snapshots[0].positions[0].pending.clientId);
  assert.equal(h.state.positions.length, 0);
});

test("never resubmits timed-out or not-found orders and later applies one terminal cumulative fill", async () => {
  const h = rig({
    order: () => { throw new Error("network timeout"); },
  });
  const candidates = [mkCandidate("AAA")];
  await runLocked({ ...h.env, candidates });
  const id = h.state.positions[0].pending.clientId;
  await runLocked({ ...h.env, candidates });
  assert.equal(h.requests.length, 1);
  assert.equal(h.lookupRequests[0].clientId, id);
  assert.equal(h.state.positions[0].pending.clientId, id);
  h.env.venue.lookup = async () => fill(2, 98, "PARTIALLY_FILLED_CANCELED");
  await runLocked({ ...h.env, candidates });
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.positions[0].pending, null);
  assert.equal(h.state.positions[0].remainingQty, 2);
  assert.equal(h.state.positions[0].entryPrice, 98);
  assert.equal(h.state.receipts.length, 1);
});

test("partial TP1 requests only its remaining half target; breakeven sells the residual", async () => {
  let bid = 106;
  let round = 0;
  const h = rig({
    venue: { async market() { return { bid, ask: bid + 1, quantityStep: 0.01, timestamp: now }; } },
    order: (request) => {
      round++;
      assert.equal(h.snapshots.at(-1).positions[0].highBid, 106);
      return round === 1 ? fill(2, 106, "PARTIALLY_FILLED_CANCELED") : fill(request.quantity, bid);
    },
  });
  h.state.positions.push(holding());
  await runLocked({ ...h.env, candidates: null });
  assert.equal(h.state.positions[0].remainingQty, 8);
  assert.equal(h.state.positions[0].tp1FilledQty, 2);
  await runLocked({ ...h.env, candidates: null });
  assert.equal(h.state.positions[0].remainingQty, 5);
  bid = 100;
  await runLocked({ ...h.env, candidates: null });
  assert.deepEqual(h.requests.map((req) => [req.reason, req.quantity]), [["TP1", 5], ["TP1", 3], ["BREAKEVEN", 5]]);
  assert.equal(h.state.positions.length, 0);
});

test("does not consume a partial order update until it reaches an authoritative terminal result", async () => {
  const h = rig({
    venue: { async market() { return { ask: 107, bid: 106, quantityStep: 0.01, timestamp: now }; } },
    order: () => ({ status: "PARTIALLY_FILLED", filledQty: 2, averagePrice: 106, terminal: false }),
    lookup: () => fill(3, 106, "PARTIALLY_FILLED_CANCELED"),
  });
  h.state.positions.push(holding());
  await runLocked({ ...h.env, candidates: null });
  assert.equal(h.state.positions[0].remainingQty, 10);
  assert.equal(h.state.positions[0].tp1FilledQty, 0);
  await runLocked({ ...h.env, candidates: null });
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.positions[0].remainingQty, 7);
  assert.equal(h.state.positions[0].tp1FilledQty, 3);
});

test("terminal zero-fill cooldown blocks repeat entries; stale and existing asset exposure block both venues", async () => {
  const h = rig({
    order: () => fill(0, null, "CANCELED"),
    venue: {
      async portfolio(venue) {
        return { equity: 1000, available: 1000, activeSymbols: venue === "binance_futures" ? ["BBBUSDT"] : [] };
      },
    },
  });
  const candidates = [mkCandidate("AAA"), mkCandidate("BBB"), mkCandidate("CCC", { closeMs: now - 85_001 })];
  await runLocked({ ...h.env, candidates });
  await runLocked({ ...h.env, candidates });
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.positions.length, 0);
  assert.equal(h.state.cooldown.AAA, now + 45 * 60_000);
});

test("futures preference uses 3x sizing and hands dispatch authority to the scoped adapter", async () => {
  const h = rig();
  const candidates = [mkCandidate("AAA", { futuresReturn: 0.05 })];
  await runLocked({ ...h.env, candidates });
  assert.equal(h.requests[0].quantity, 12);
  assert.equal(h.requests[0].venue, "binance_futures");
  assert.equal(h.requests[0].writer, undefined);
  assert.equal(h.requests[0].confirmCurrent(), true);
});

test("expires an entry between order authorization and dispatch", async () => {
  let time = now;
  const h = rig();
  const outcome = await runLocked({
    ...h.env,
    candidates: [mkCandidate("AAA")],
    clock: () => time,
    allowOrders: async () => { time += 90_000; return true; },
  });
  assert.equal(h.requests.length, 0);
  assert.equal(h.state.positions.length, 0);
  assert.deepEqual(outcome.skipped, [{ asset: "AAA", reason: "STALE_AT_DISPATCH" }]);
});
