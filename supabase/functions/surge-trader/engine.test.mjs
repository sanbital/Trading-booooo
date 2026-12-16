import assert from "node:assert/strict";
import test from "node:test";
import { runLocked } from "./engine.mjs";

const now = 10_000_000;
const mkCandidate = (asset, more = {}) => {
  const venue = more.venue ?? "upbit";
  return {
    asset, venue, symbol: venue === "upbit" ? "KRW-" + asset : asset + "USDT",
    closeMs: now - 5000, expiresAtMs: now + 80_000, referenceAsk: 100, score: 3,
    details: { flow: { high: 100.5, close: 100, breakoutLevel: 99.5 } }, ...more,
  };
};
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
      return { ask: 100, bid: 99.9, askSize: 100, quantityStep: 0.01, observedAtMs: now };
    },
    async entryBuyShare() {
      return 0.60;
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

test("fills up to two slots per venue and writes intent before submit", async () => {
  const h = rig({ order: (request) => {
    assert.equal(h.snapshots.at(-1).positions.at(-1).pending.clientId, request.clientId);
    assert.match(request.clientId, /^tb-surge-[a-f0-9]{27}$/);
    return fill(request.quantity);
  } });
  const outcome = await runLocked({
    ...h.env,
    candidates: [
      mkCandidate("AAA"), mkCandidate("BBB", { venue: "binance_futures", score: 6 }),
      mkCandidate("CCC", { score: 2 }), mkCandidate("DDD", { score: 1 }),
      mkCandidate("EEE", { venue: "binance_futures", score: 5 }),
      mkCandidate("FFF", { venue: "binance_futures", score: 4 }),
    ],
  });
  assert.deepEqual(h.requests.map((req) => [req.venue, req.symbol, req.quantity]), [
    ["binance_futures", "BBBUSDT", 12], ["binance_futures", "EEEUSDT", 12],
    ["upbit", "KRW-AAA", 4], ["upbit", "KRW-CCC", 4],
  ]);
  assert.deepEqual(outcome.skipped, [
    { asset: "FFF", venue: "binance_futures", reason: "VENUE_SLOTS_FULL" },
    { asset: "DDD", venue: "upbit", reason: "VENUE_SLOTS_FULL" },
  ]);
  assert.equal(new Set(h.requests.map((req) => req.clientId)).size, 4);
  assert.equal(h.state.positions.length, 4);
  assert.equal(h.state.positions[0].entryPrice, 100);
  assert.equal(h.state.positions[0].initialQty, 12);
  assert.ok(h.state.positions.every(({ holdUntilMs }) => holdUntilMs === now + 1_800_000));
  assert.equal(h.state.receipts[0].reason, "INDEPENDENT_SURGE");
});

test("sub-won spot fills keep receipts without holding a tradable slot", async () => {
  const h = rig({ order: () => fill(0.00000929, 71.7, "PARTIALLY_FILLED_CANCELED") });
  h.state.positions.push(holding({ asset: "DDD", symbol: "KRW-DDD", initialQty: 0.0001, remainingQty: 0.0001 }));
  h.state.positions.push(holding({ asset: "BBB", symbol: "KRW-BBB" }));
  const outcome = await runLocked({ ...h.env, candidates: [mkCandidate("AAA")] });
  assert.equal(outcome.skipped[0].reason, "SUB_WON_RESIDUAL");
  assert.equal(h.requests[0].symbol, "KRW-AAA");
  assert.deepEqual(h.state.positions.map(({ symbol }) => symbol), ["KRW-BBB"]);
  assert.equal(h.state.receipts[0].dust, true);
  assert.equal(h.state.receipts[0].filledQty, 0.00000929);
});

test("an aged sub-won sell missing on the exchange frees its slot without recording a fill", async () => {
  const h = rig();
  const position = (asset, plannedAtMs) => holding({
    asset, symbol: "KRW-" + asset, entryPrice: 71.7, initialQty: 0.00000929, remainingQty: 0.00000929,
    pending: { side: "SELL", venue: "upbit", symbol: "KRW-" + asset, plannedAtMs,
      quantity: 0.00000929, referencePrice: 64.4, clientId: asset },
  });
  h.state.positions.push(position("AAA", now - 120000), position("BBB", now - 119999));
  const outcome = await runLocked({ ...h.env, candidates: null });
  assert.equal(h.lookupRequests.length, 2);
  assert.equal(h.requests.length, 0);
  assert.equal(h.state.receipts.length, 0);
  assert.deepEqual(h.state.positions.map(({ asset }) => asset), ["BBB"]);
  assert.equal(outcome.skipped[0].reason, "SUB_WON_ORDER_NOT_FOUND");
});

test("two independent native reads release a missing futures position without submitting a sell", async () => {
  for (const confirmedMissing of [true, false]) {
    let reads = 0;
    const h = rig({ venue: {
      async market() {
        return { bid: 98, ask: 98.05, quantityStep: 0.01, observedAtMs: now };
      },
      async portfolio() {
        reads++;
        return { positions: [], observation: {
          id: "snapshot-" + (confirmedMissing ? reads : 1),
          received_at_ms: now,
          source: "BINANCE_ACCOUNT_REST",
        } };
      },
    } });
    h.state.positions.push(holding({ venue: "binance_futures", symbol: "AAAUSDT", highBid: 106 }));
    const outcome = await runLocked({ ...h.env, candidates: null });
    assert.equal(reads, 2);
    assert.equal(h.requests.length, 0);
    assert.equal(h.state.receipts.length, 0);
    assert.equal(h.state.positions.length, confirmedMissing ? 0 : 1);
    assert.equal(outcome.skipped[0].reason,
      confirmedMissing ? "NO_NATIVE_POSITION_RECONCILED" : "EXIT_EXPOSURE_OR_QUOTE_UNVERIFIED");
  }
});

test("the venue tick exits an expired trade while leaving a legacy position on its own rules", async () => {
  const h = rig();
  h.state.positions.push(holding({ holdUntilMs: now, openedAtMs: now - 1_800_000 }));
  h.state.positions.push(holding({ asset: "BBB", symbol: "KRW-BBB", openedAtMs: now - 10_800_000 }));
  await runLocked({ ...h.env, candidates: null });
  assert.deepEqual(h.requests.map(({ reason, quantity, symbol }) => ({ reason, quantity, symbol })),
    [{ reason: "TIME_LIMIT", quantity: 10, symbol: "KRW-AAA" }]);
  assert.deepEqual(h.state.positions.map(({ symbol }) => symbol), ["KRW-BBB"]);
});

test("pending buys occupy only their own venue slots", async () => {
  const h = rig({ order: (request) => request.venue === "upbit"
    ? { status: "NEW", terminal: false } : fill(request.quantity) });
  await runLocked({ ...h.env, candidates: [mkCandidate("AAA"), mkCandidate("BBB")] });
  const outcome = await runLocked({
    ...h.env,
    candidates: [mkCandidate("CCC"), mkCandidate("DDD", { venue: "binance_futures", score: 2 })],
  });
  assert.deepEqual(h.requests.map(({ symbol }) => symbol), ["KRW-AAA", "KRW-BBB", "DDDUSDT"]);
  assert.deepEqual(outcome.skipped, [{ asset: "CCC", venue: "upbit", reason: "VENUE_SLOTS_FULL" }]);
  assert.equal(outcome.pending, 2);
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

test("a fresh cheaper ask cannot bypass the spread or retreat limits before order intent", async () => {
  const h = rig({ venue: {
    async market({ venue }) {
      const book = venue === "binance_futures" ? { bid: 0.1350, ask: 0.1351 } : { bid: 99.7, ask: 100 };
      return { ...book, quantityStep: 0.01, observedAtMs: now };
    },
  } });
  const outcome = await runLocked({
    ...h.env,
    candidates: [
      mkCandidate("ARK", { venue: "binance_futures", referenceAsk: 0.1355,
        details: { flow: { high: 0.1375, close: 0.1357, breakoutLevel: 0.1349 } } }),
      mkCandidate("AAA"),
    ],
  });
  assert.deepEqual(Object.fromEntries(outcome.skipped.map(({ asset, reason }) => [asset, reason])), {
    ARK: "ENTRY_PULLED_BACK_FROM_HIGH", AAA: "ENTRY_SPREAD_TOO_WIDE",
  });
  assert.equal(h.requests.length, 0);
  assert.equal(h.snapshots.length, 0);
});

test("the entry book must still hold the breakout level", async () => {
  const h = rig({ venue: {
    async market() {
      return { ask: 99.79, bid: 99.70, quantityStep: 0.01, observedAtMs: now };
    },
  } });
  const candidate = mkCandidate("AAA", { details: { flow: { high: 100.5, close: 100, breakoutLevel: 99.8 } } });
  const outcome = await runLocked({ ...h.env, candidates: [candidate] });
  assert.equal(outcome.skipped[0].reason, "ENTRY_BREAKOUT_NOT_HELD");
  assert.equal(h.requests.length, 0);
});

test("an IOC buy uses only the displayed quantity at its limit to verify minimum executable size", async () => {
  let askSize = null;
  const h = rig({
    order: () => fill(0.5, 100, "PARTIALLY_FILLED_CANCELED"),
    venue: {
      async market() {
        return { ask: 100, bid: 99.9, askSize, quantityStep: 0.01, minQuantity: 0.1, minNotional: 50,
          observedAtMs: now };
      },
    },
  });
  const env = { ...h.env, candidates: [mkCandidate("AAA")] };
  const unknown = await runLocked(env);
  assert.equal(unknown.skipped[0].reason, "ENTRY_ASK_SIZE_UNVERIFIED");
  askSize = 0.499;
  const tooSmall = await runLocked(env);
  assert.equal(tooSmall.skipped[0].reason, "ENTRY_EXECUTABLE_SIZE_BELOW_MINIMUM");
  assert.equal(h.snapshots.length, 0);
  askSize = 0.5;
  await runLocked(env);
  assert.equal(h.requests[0].quantity, 4);
  assert.equal(h.state.positions[0].remainingQty, 0.5);
});

test("an entry cannot use a breakout level beyond its hard-stop price", async () => {
  const h = rig({ venue: {
    async market({ symbol }) {
      const book = symbol === "PORTALUSDT"
        ? { ask: 0.01534, bid: 0.01533 } : { ask: 4.554, bid: 4.55 };
      return { ...book, askSize: 1_000_000, quantityStep: 0.1, observedAtMs: now };
    },
  } });
  const outcome = await runLocked({
    ...h.env,
    candidates: [
      mkCandidate("PORTAL", { venue: "binance_futures", referenceAsk: 0.01534,
        details: { flow: { high: 0.01556, close: 0.01536, breakoutLevel: 0.01312 } } }),
      mkCandidate("PIEVERSE", { venue: "binance_futures", referenceAsk: 4.554,
        details: { flow: { high: 4.5818, close: 4.5693, breakoutLevel: 4.4728 } } }),
    ],
  });
  assert.deepEqual(outcome.skipped, [{ asset: "PORTAL", reason: "ENTRY_BREAKOUT_BEYOND_HARD_STOP" }]);
  assert.deepEqual(h.requests.map(({ symbol }) => symbol), ["PIEVERSEUSDT"]);
});

test("a meaningful dip below the signal close requires current flow and rejects aggressive selling", async () => {
  let buyShare = null;
  const requestedWindows = [];
  const h = rig({ venue: {
    async market() {
      return { ask: 4.554, bid: 4.55, askSize: 1000, quantityStep: 1, observedAtMs: now };
    },
    async entryBuyShare(window) {
      requestedWindows.push(window);
      return buyShare;
    },
  } });
  const candidate = mkCandidate("PIEVERSE", {
    venue: "binance_futures", referenceAsk: 4.554,
    details: { flow: { high: 4.5818, close: 4.5693, breakoutLevel: 4.4728 } },
  });
  const env = { ...h.env, candidates: [candidate] };
  assert.equal((await runLocked(env)).skipped[0].reason, "ENTRY_POST_SIGNAL_FLOW_UNVERIFIED");
  buyShare = 0.1755;
  const rejected = await runLocked(env);
  assert.deepEqual(rejected.skipped[0], {
    asset: "PIEVERSE", reason: "ENTRY_POST_SIGNAL_SELL_PRESSURE", buyShare: 0.1755,
  });
  assert.deepEqual(requestedWindows[0], {
    venue: "binance_futures", symbol: "PIEVERSEUSDT", fromMs: candidate.closeMs, toMs: now - 1500,
  });
  assert.equal(h.requests.length, 0);
  buyShare = 0.45;
  await runLocked(env);
  assert.equal(h.requests.length, 1);
});

test("only a completed full bar below the frozen breakout level can trigger an early exit", async () => {
  let clock = 303000;
  let price = 98;
  const checks = [];
  const h = rig({ venue: {
    async market() {
      return { ask: 98.1, bid: 98, quantityStep: 0.01, observedAtMs: clock };
    },
    async closedFiveMinutePrice(request) {
      checks.push(request);
      return price;
    },
  } });
  h.state.positions.push(holding({ openedAtMs: 1000, breakoutLevel: 99 }));
  const env = { ...h.env, candidates: null, clock: () => clock };
  await runLocked(env);
  assert.equal(checks.length, 0);
  clock = 603000;
  price = 99.01;
  await runLocked(env);
  assert.equal(checks[0].closeMs, 600000);
  assert.equal(h.requests.length, 0);
  price = 98.95;
  await runLocked(env);
  assert.equal(h.requests[0].reason, "BREAKOUT_INVALIDATED");
  assert.equal(h.requests[0].quantity, 10);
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
  const candidates = [
    mkCandidate("AAA"), mkCandidate("BBB", { futuresSymbol: "BBBUSDT" }),
    mkCandidate("CCC", { closeMs: now - 85_001 }),
  ];
  await runLocked({ ...h.env, candidates });
  await runLocked({ ...h.env, candidates });
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.positions.length, 0);
  assert.equal(h.state.cooldown.AAA, now + 45 * 60_000);
});

test("a Binance futures signal uses 3x sizing and hands dispatch authority to the scoped adapter", async () => {
  const h = rig();
  const candidates = [mkCandidate("AAA", { venue: "binance_futures" })];
  await runLocked({ ...h.env, candidates });
  assert.equal(h.requests[0].quantity, 12);
  assert.equal(h.requests[0].venue, "binance_futures");
  assert.equal(h.requests[0].writer, undefined);
  assert.equal(h.requests[0].confirmCurrent(), true);
});

test("an independent unlisted signal reads only its native venue", async () => {
  for (const route of ["upbit", "binance_futures"]) {
    const portfolioReads = [];
    const quoteReads = [];
    const h = rig({
      venue: {
        async portfolio(venue) {
          portfolioReads.push(venue);
          assert.equal(venue, route);
          return { equity: 1000, available: 250 };
        },
        async market(request) {
          quoteReads.push(request);
          assert.equal(request.venue, route);
          return { ask: 100, bid: 99.9, askSize: 100, quantityStep: 0.01, observedAtMs: now };
        },
      },
    });
    const candidate = mkCandidate("AAA", { venue: route });
    await runLocked({ ...h.env, candidates: [candidate] });
    assert.deepEqual(portfolioReads, [route]);
    assert.deepEqual(quoteReads, [{ venue: route, symbol: candidate.symbol }]);
    assert.equal(h.requests[0].quantity, route === "upbit" ? 2.5 : 7.5);
  }
});

test("both venues can score one canonical asset but the stronger signal alone takes a slot", async () => {
  const h = rig();
  const upbit = mkCandidate("DATA", { venue: "upbit", score: 3, futuresSymbol: "DATAIPUSDT" });
  const futures = mkCandidate("DATA", { venue: "binance_futures", symbol: "DATAIPUSDT", score: 4,
    upbitMarket: "KRW-DATA" });
  await runLocked({ ...h.env, candidates: [upbit, futures] });
  assert.deepEqual(h.requests.map(({ symbol }) => symbol), ["DATAIPUSDT"]);
  assert.deepEqual(h.state.positions.map(({ asset }) => asset), ["DATA"]);
});

test("an alternate market is used only to exclude a proven exposure, never to size or compare signals", async () => {
  const h = rig({
    venue: {
      async portfolio(venue) {
        return venue === "upbit"
          ? { equity: 1000, available: 1000 }
          : { equity: 0, available: 0, activeSymbols: ["DATAIPUSDT"] };
      },
    },
  });
  const blocked = mkCandidate("DATA", { futuresSymbol: "DATAIPUSDT", score: 4 });
  const allowed = mkCandidate("AAA", { futuresSymbol: "AAAUSDT" });
  const outcome = await runLocked({ ...h.env, candidates: [blocked, allowed] });
  assert.deepEqual(outcome.skipped, [{ asset: "DATA", reason: "EXISTING_ASSET_EXPOSURE" }]);
  assert.deepEqual(h.requests.map(({ symbol, quantity }) => [symbol, quantity]), [["KRW-AAA", 4]]);
});

test("unavailable or unresolved opposite portfolios cannot veto a native signal", async () => {
  for (const neverSettles of [false, true]) {
    const h = rig({
      venue: {
        async portfolio(venue) {
          if (venue === "upbit") return { equity: 1000, available: 1000 };
          if (neverSettles) return new Promise(() => {});
          throw new Error("opposite account API unavailable");
        },
      },
    });
    const outcome = await runLocked({ ...h.env, candidates: [mkCandidate("AAA", { futuresSymbol: "AAAUSDT" })] });
    assert.equal(h.requests.length, 1);
    assert.deepEqual(outcome.errors, []);
  }
});

test("a verified opposite holding received before dispatch blocks a second entry", async () => {
  let completeOpposite;
  const opposite = new Promise((resolve) => { completeOpposite = resolve; });
  const h = rig({
    venue: {
      async portfolio(venue) {
        return venue === "upbit" ? { equity: 1000, available: 1000 } : opposite;
      },
    },
  });
  await runLocked({
    ...h.env,
    candidates: [mkCandidate("AAA", { futuresSymbol: "AAAUSDT" })],
    allowOrders: async () => {
      completeOpposite({ activeSymbols: ["AAAUSDT"] });
      await new Promise((resolve) => setImmediate(resolve));
      return true;
    },
  });
  assert.equal(h.requests.length, 0);
  assert.equal(h.state.positions.length, 0);
});

test("rejects stale or mismatched native signals and price extension on the selected venue", async () => {
  const h = rig();
  const outcome = await runLocked({
    ...h.env,
    candidates: [
      mkCandidate("AAA", { referenceAsk: 99 }),
      mkCandidate("BBB", { expiresAtMs: now }),
      mkCandidate("CCC", { venue: "binance_futures", symbol: "KRW-CCC" }),
      mkCandidate("DDD", { referenceAsk: undefined }),
    ],
  });
  assert.equal(h.requests.length, 0);
  assert.deepEqual(outcome.skipped, [{ asset: "AAA", reason: "ENTRY_ASK_MOVED_ABOVE_SIGNAL" }]);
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
