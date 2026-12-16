import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createVenue, GATEWAY_BUILD, GATEWAY_ENGINE, STRATEGY } from "./venue.mjs";

const env = Object.freeze({
  ORDER_GATEWAY_URL: "https://spot.example.test",
  GATEWAY_SHARED_SECRET: "a".repeat(32),
  BINANCE_FUTURES_ORDER_GATEWAY_URL: "https://futures.example.test",
  BINANCE_FUTURES_GATEWAY_SHARED_SECRET: "b".repeat(32),
});
const clientId = "tb-surge-fixture";
const leaseToken = "72fd24a6-00b3-4ee9-a712-e2d598deb534";

function signedGateway({ upbit = false, handle }) {
  const origin = upbit ? env.ORDER_GATEWAY_URL : env.BINANCE_FUTURES_ORDER_GATEWAY_URL;
  const secret = upbit ? env.GATEWAY_SHARED_SECRET : env.BINANCE_FUTURES_GATEWAY_SHARED_SECRET;
  return (url, request) => {
    assert.equal(String(url), `${origin}/v1/command`);
    const headers = new Headers(request.headers);
    const input = [headers.get("x-gateway-ts"), headers.get("x-gateway-nonce"), request.body].join("\n");
    assert.equal(headers.get("x-gateway-signature"), createHmac("sha256", secret).update(input).digest("hex"));
    assert.equal(request.redirect, "error");
    return handle(JSON.parse(request.body));
  };
}

test("breakout exits use only the exact closed five-minute bar on each venue", async () => {
  const closeMs = Date.parse("2026-12-15T08:00:00Z");
  const startMs = closeMs - 300000;
  let upbitStart = new Date(startMs).toISOString().slice(0, 19);
  let futuresEnd = closeMs - 1;
  const venue = createVenue(env, async (url) => {
    if (url.hostname === "api.upbit.com") {
      assert.equal(url.searchParams.get("to"), new Date(closeMs).toISOString());
      return Response.json([{ market: "KRW-RITUAL", unit: 5, candle_date_time_utc: upbitStart, trade_price: 55.1 }]);
    }
    assert.equal(url.hostname, "fapi.binance.com");
    assert.equal(url.searchParams.get("endTime"), String(closeMs - 1));
    return Response.json([[startMs, "4.95", "4.96", "4.93", "4.939", "", futuresEnd]]);
  });
  const spot = { venue: "upbit", symbol: "KRW-RITUAL", closeMs };
  const futures = { venue: "binance_futures", symbol: "ETCUSDT", closeMs };
  assert.equal(await venue.closedFiveMinutePrice(spot), 55.1);
  assert.equal(await venue.closedFiveMinutePrice(futures), 4.939);
  upbitStart = new Date(startMs - 300000).toISOString().slice(0, 19);
  futuresEnd += 300000;
  assert.equal(await venue.closedFiveMinutePrice(spot), null);
  assert.equal(await venue.closedFiveMinutePrice(futures), null);
});

const tapeEndMs = Date.parse("2026-12-15T08:00:10Z");
const tapeStartMs = tapeEndMs - 10_000;

function upbitTrade(id, timestamp, quantity = 1, side = "BID") {
  return {
    market: "KRW-TAIKO", sequential_id: String(1797321610000000000n + BigInt(id)),
    timestamp, trade_price: 2, trade_volume: quantity, ask_bid: side,
  };
}

function upbitTradeResponse(rows) {
  const body = JSON.stringify(rows).replace(/("sequential_id":)"([0-9]+)"/g, "$1$2");
  return new Response(body, { headers: { "content-type": "application/json; charset=utf-8" } });
}

test("entry confirms Binance quote-weighted aggressive buys only inside the fixed interval", async () => {
  const rows = [
    { a: 11, T: tapeStartMs - 1, p: "8", q: "900", m: false },
    { a: 12, T: tapeStartMs, p: "2", q: "3", m: false },
    { a: 13, T: tapeEndMs - 1, p: "6", q: "3", m: true },
    { a: 14, T: tapeEndMs, p: "8", q: "900", m: false },
  ];
  const params = { venue: "binance_futures", symbol: "HEMIUSDT", fromMs: tapeStartMs, toMs: tapeEndMs };
  const venue = createVenue(env, (url, request) => {
    assert.equal(String(url), "https://fapi.binance.com/fapi/v1/aggTrades?symbol=HEMIUSDT&limit=1000");
    assert.equal(request.redirect, "error");
    assert.ok(request.signal instanceof AbortSignal);
    return Response.json(rows);
  });
  assert.equal(await venue.entryBuyShare(params), 0.25);
  const newerSpill = rows.pop();
  assert.equal(await venue.entryBuyShare(params), null);
  rows.push(newerSpill);
  rows.shift();
  assert.equal(await venue.entryBuyShare(params), null);
});

test("entry sums Upbit quote flow across pages using the exact native int64 cursor", async () => {
  const pageStart = Array.from({ length: 499 }, (_, index) => upbitTrade(520 - index, tapeEndMs + 499 - index));
  const remainingBuy = upbitTrade(11, tapeEndMs - 1, 3);
  const first = [...pageStart, remainingBuy];
  const second = [remainingBuy, upbitTrade(10, tapeStartMs, 1, "ASK"), upbitTrade(9, tapeStartMs - 1, 5)];
  const params = { venue: "upbit", symbol: "KRW-TAIKO", fromMs: tapeStartMs, toMs: tapeEndMs };
  const read = [];
  const venue = createVenue(env, (url, request) => {
    assert.equal(url.origin + url.pathname, "https://api.upbit.com/v1/trades/ticks");
    assert.equal(url.searchParams.get("market"), "KRW-TAIKO");
    assert.equal(url.searchParams.get("count"), "500");
    assert.equal(request.redirect, "error");
    read.push({ cursor: url.searchParams.get("cursor"), signal: request.signal });
    return upbitTradeResponse(read.length === 1 ? first : second);
  });
  assert.equal(await venue.entryBuyShare(params), 0.75);
  assert.deepEqual(read.map(({ cursor }) => cursor), [null, "1797321610000000011"]);
  assert.equal(read[0].signal, read[1].signal);
});

test("entry rejects an empty interval and an Upbit tape that cannot prove both bounds", async () => {
  const params = { venue: "upbit", symbol: "KRW-TAIKO", fromMs: tapeStartMs, toMs: tapeEndMs };
  const earlier = upbitTrade(1, tapeStartMs - 1);
  const later = upbitTrade(100, tapeEndMs);
  const inside = upbitTrade(3, tapeStartMs);
  for (const rows of [[later, earlier], [inside, earlier], [later, inside], []]) {
    const venue = createVenue(env, () => upbitTradeResponse(rows));
    assert.equal(await venue.entryBuyShare(params), null);
  }
  let pages = 0;
  const bounded = createVenue(env, () => {
    pages++;
    const rows = Array.from({ length: 500 }, (_, index) => upbitTrade(2000 - pages * 500 - index, tapeEndMs));
    return upbitTradeResponse(rows);
  });
  assert.equal(await bounded.entryBuyShare(params), null);
  assert.equal(pages, 3);
});

test("entry refuses invalid window inputs and HTML trade responses", async () => {
  const params = { venue: "binance_futures", symbol: "HEMIUSDT", fromMs: tapeStartMs, toMs: tapeEndMs };
  const offline = createVenue(env, () => assert.fail("invalid input must not reach the exchange"));
  assert.equal(await offline.entryBuyShare({ ...params, fromMs: tapeStartMs - 1 }), null);
  const html = createVenue(env, () => new Response("<html>Proxy error</html>", { headers: { "content-type": "text/html" } }));
  await assert.rejects(html.entryBuyShare(params), { code: "ENTRY_TRADE_TAPE_INVALID" });
});

test("signed read uses the futures host and validates native lot and timestamp", async () => {
  const market = "DATAIPUSDT";
  const timestamp = 1797133200050;
  const venue = createVenue(env, signedGateway({ handle(command) {
    assert.equal(command.market, market);
    assert.equal(command.exchange, "binance_futures");
    if (command.action === "symbol_info") return Response.json({ ok: true, result: {
      symbol: market, quote_asset: "USDT", quantity_step: 0.1, min_quantity: 1, min_notional: 5,
    }});
    assert.equal(command.action, "quote");
    return Response.json({ ok: true, result: {
      exchange: "binance_futures", market, current: 4.01, best_bid: 4, best_ask: 4.02,
      asks: [{ price: 4.02, size: 13 }, { price: 4.03, size: 500 }], bids: [{}],
      timing: { received_at_ms: timestamp },
    }});
  } }));
  assert.deepEqual(await venue.market({ venue: "binance_futures", symbol: market }), {
    ask: 4.02, bid: 4, askSize: 13, price: 4.01, timestamp, observedAtMs: timestamp,
    timestampSource: "GATEWAY_RECEIPT", quantityStep: 0.1, minQuantity: 1, minNotional: 5,
  });
});

test("Upbit assets use the spot gateway and contribute occupied symbols", async () => {
  const venue = createVenue(env, signedGateway({ upbit: true, handle(command) {
    assert.equal(command.action, "portfolio");
    assert.equal(command.exchange, "upbit");
    return Response.json({ ok: true, result: {
      exchange: "upbit", quote_currency: "KRW", total_equity_quote: 15000, available_quote: 10000,
      accounts: [{ currency: "KRW", balance: "10000", locked: "0" }, { currency: "DATA", balance: "2", locked: "1" }],
    }});
  } }));
  const result = await venue.portfolio("upbit");
  assert.equal(result.equity, 15000);
  assert.equal(result.available, 10000);
  assert.deepEqual(result.activeSymbols, ["KRW-DATA"]);
  assert.deepEqual(result.positions, [{ symbol: "KRW-DATA", side: "LONG", quantity: 3, available: 2 }]);
});

test("writes are blocked before fetch when the lease is missing, bind fails, or evidence expires", async () => {
  const offline = () => assert.fail("must refuse before transport");
  const args = {
    venue: "binance_futures", symbol: "DATAIPUSDT", side: "BUY", quantity: 2,
    clientId, referencePrice: 4, confirmCurrent: () => true,
  };
  await assert.rejects(createVenue(env, offline).order(args), { code: "SURGE_ORDER_LEASE_REQUIRED" });
  const rejected = createVenue(env, offline, { leaseToken, bindOrder: async () => false });
  await assert.rejects(rejected.order(args), { code: "SURGE_ORDER_BIND_REJECTED", submissionPhase: "PRE_SEND",
    exchangeSubmissionAttempted: false });
  const expired = createVenue(env, offline, { leaseToken, bindOrder: async () => true });
  await assert.rejects(expired.order({ ...args, confirmCurrent: () => false }),
    { code: "SURGE_ORDER_STALE_AFTER_BIND", submissionPhase: "PRE_SEND", exchangeSubmissionAttempted: false });
});

test("binds the exact wire command and decodes a nested gateway acknowledgement", async () => {
  const symbol = "DATAIPUSDT";
  const wire = [];
  const bindings = [];
  const venue = createVenue(env, signedGateway({ handle(command) {
    assert.deepEqual(command, bindings[wire.length]);
    wire.push(command);
    return Response.json({ ok: true, result: { order: {
      market: symbol, client_order_id: clientId, exchange_order_id: 900, executed_volume: 2,
      average_price: 4, status: "FILLED",
    }, reconciliation_pending: command.order.side === "SELL" } });
  } }), { leaseToken, bindOrder: async (command) => { bindings.push(structuredClone(command)); return true; } });
  const common = { venue: "binance_futures", symbol, quantity: 2, clientId, confirmCurrent: () => true };
  assert.deepEqual(await venue.order({ ...common, side: "BUY", referencePrice: 4 }), {
    status: "FILLED", filledQty: 2, averagePrice: 4, orderId: "900", terminal: true,
  });
  const review = await venue.order({ ...common, side: "SELL" });
  assert.equal(review.terminal, false);
  assert.equal(review.reconciliationPending, true);
  assert.equal(wire[0].engine_version, GATEWAY_ENGINE);
  assert.equal(wire[0].strategy, STRATEGY);
  assert.equal(wire[0].lease_token, leaseToken);
  assert.equal(wire[0].leverage, 3);
  assert.equal(wire[0].order.type, "LIMIT");
  assert.equal(wire[0].order.time_in_force, "IOC");
  assert.equal(wire[0].order.position_effect, "OPEN");
  assert.equal(wire[0].writer, undefined);
  assert.equal(wire[1].order.type, "MARKET");
  assert.equal(wire[1].order.position_effect, "CLOSE");
  assert.equal(wire[1].order.position_side, "LONG");
  assert.equal(wire[1].leverage, undefined);
});

test("uses Upbit limit IOC and market quantity without futures order fields", async () => {
  const wire = [];
  const venue = createVenue(env, signedGateway({ upbit: true, handle(command) {
    wire.push(command);
    return Response.json({ ok: true, result: { order: {
      market: "KRW-DATA", client_order_id: clientId, exchange_order_id: "upbit-id",
      executed_volume: 10, average_price: 1100, status: "FILLED",
    } } });
  } }), { leaseToken, bindOrder: async () => true });
  const common = { venue: "upbit", symbol: "KRW-DATA", quantity: 10, clientId, confirmCurrent: () => true };
  assert.equal((await venue.order({ ...common, side: "BUY", referencePrice: 1100 })).averagePrice, 1100);
  await venue.order({ ...common, side: "SELL" });
  assert.deepEqual(wire[0].order, { market: "KRW-DATA", identifier: clientId, side: "BUY", quantity: 10,
    type: "LIMIT", price: 1100, time_in_force: "IOC" });
  assert.deepEqual(wire[1].order, { market: "KRW-DATA", identifier: clientId, side: "SELL", quantity: 10, type: "MARKET" });
  assert.equal(wire[0].leverage, undefined);
});

test("preflight checks the gateway build, and counts futures conditional orders", async () => {
  const signed = signedGateway({ handle(command) {
    assert.deepEqual(command, { action: "v18_open_orders", exchange: "binance_futures", force_rest: true });
    return Response.json({ ok: true, result: {
      orders: [], algos: [{}], complete: true, observed_at_ms: 1_000_000,
    } });
  } });
  const venue = createVenue(env, (url, request) => {
    if (url.pathname !== "/health") return signed(url, request);
    assert.equal(request.method, "GET");
    return Response.json({ ok: true, build: GATEWAY_BUILD, keys_configured: { binance_futures: true },
      accepted_engine_versions: [GATEWAY_ENGINE], surge_order_gateway: { strategy: STRATEGY, enabled: false } });
  });
  assert.deepEqual(await venue.gatewayHealth("binance_futures"), { writesEnabled: false });
  assert.deepEqual(await venue.openOrderCounts("binance_futures", () => 1_000_001), { ordinary: 0, conditional: 1 });
  await assert.rejects(venue.openOrderCounts("binance_futures", () => 1_015_001),
    { code: "SURGE_FUTURES_ORDERS_UNVERIFIED" });
});

test("uses forced native futures account evidence and a venue-fixed unsubmitted order test", async () => {
  const venue = createVenue(env, signedGateway({ handle(command) {
    if (command.action === "p10_portfolio") {
      assert.equal(command.force_rest, true);
      return Response.json({ ok: true, result: { exchange: "binance_futures", quote_currency: "USDT",
        accounts: [{ currency: "USDT", balance: 100, locked: 0 }], available_quote: 100, total_equity_quote: 100,
        positions_complete: true, positions: [], observation: { source: "BINANCE_ACCOUNT_REST", received_at_ms: 1_000 },
      } });
    }
    assert.deepEqual(command, { action: "surge_order_test", exchange: "binance_futures", strategy: STRATEGY });
    return Response.json({ ok: true, result: { venue: "binance_futures", market: "BTCUSDT", tested: true, submitted: false } });
  } }));
  assert.equal((await venue.portfolio("binance_futures")).observation.source, "BINANCE_ACCOUNT_REST");
  await venue.testOrderContract("binance_futures");

  const spot = createVenue(env, signedGateway({ upbit: true, handle(command) {
    assert.deepEqual(command, { action: "surge_order_test", exchange: "upbit", strategy: STRATEGY });
    return Response.json({ ok: true, result: { venue: "upbit", market: "KRW-BTC", tested: true, submitted: true } });
  } }));
  await assert.rejects(spot.testOrderContract("upbit"), { code: "SURGE_ORDER_TEST_UNVERIFIED" });
});

test("typed missing lookup stays nonterminal and authentication errors propagate", async () => {
  const query = { venue: "upbit", symbol: "KRW-DATA", clientId };
  const missing = createVenue(env, signedGateway({ upbit: true, handle: () => Response.json(
    { ok: false, code: "order_not_found" }, { status: 404 },
  ) }));
  assert.deepEqual(await missing.lookup(query), {
    status: "NOT_FOUND", filledQty: 0, averagePrice: null, orderId: null, terminal: false,
  });
  const denied = createVenue(env, signedGateway({ upbit: true, handle: () => Response.json(
    { ok: false, error: "invalid gateway signature" }, { status: 401 },
  ) }));
  await assert.rejects(denied.lookup(query), { code: "SURGE_GATEWAY_COMMAND_FAILED", status: 401 });
});
