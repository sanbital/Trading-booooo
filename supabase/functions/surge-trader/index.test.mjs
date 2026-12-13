import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { GATEWAY_BUILD, GATEWAY_ENGINE, STRATEGY } from "./venue.mjs";

const TOKEN = "a".repeat(64);
const settings = new Map([
  ["SUPABASE_URL", "https://database.test"], ["SUPABASE_SERVICE_ROLE_KEY", "fake-service-role"],
  ["ORDER_GATEWAY_URL", "https://spot.test"], ["GATEWAY_SHARED_SECRET", "b".repeat(64)],
  ["BINANCE_FUTURES_ORDER_GATEWAY_URL", "https://futures.test"],
  ["BINANCE_FUTURES_GATEWAY_SHARED_SECRET", "c".repeat(64)],
]);

function exchangeFixtures({ protocol = true, futuresConditional = false, feedStatus = 200, live = false } = {}) {
  const calls = [];
  const now = Date.now();
  const close = Math.floor((now - 2500) / 300_000) * 300_000;
  const futuresBars = Array.from({ length: 66 }, (_, index) => {
    const opened = close - (66 - index) * 60_000;
    return [opened, "100", "101", "99", "100", "1", opened + 59_999, "100", 1, "1", "100", "0"];
  });
  const upbitBars = Array.from({ length: 17 }, (_, index) => ({
    market: "KRW-BTC", unit: 5,
    candle_date_time_utc: new Date(close - (index + 1) * 300_000).toISOString().slice(0, 19),
    opening_price: 100, high_price: 101, low_price: 99, trade_price: 100, candle_acc_trade_price: 100,
  }));
  const ok = (result) => Response.json({ ok: true, result });
  return {
    calls,
    fetch: async (target, request) => {
      const url = new URL(target);
      const payload = JSON.parse(request?.body ?? "null");
      calls.push({ url, payload });
      if (url.hostname === "database.test") {
        const rpc = url.pathname.split("/").at(-1);
        switch (rpc) {
          case "surge_trader_auth":
            assert.deepEqual(Object.keys(payload), ["p_hash"]);
            return Response.json(payload.p_hash === createHash("sha256").update(TOKEN).digest("hex"));
          case "surge_trader_can_run":
            return Response.json(live);
          case "surge_trader_claim_venue_scan":
            return Response.json(false);
          case "surge_trader_record_preflight":
            assert.deepEqual(payload.p_report, { strategy: STRATEGY, gateway_build: GATEWAY_BUILD,
              upbit_ok: true, binance_ok: true, empty_open_orders: true, binance_flat: true });
            return Response.json(true);
          default:
            assert.fail(`Unexpected RPC ${rpc}`);
        }
      }
      if (url.hostname === "api.upbit.com") return Response.json(upbitBars);
      if (url.hostname === "fapi.binance.com") return Response.json(futuresBars, { status: feedStatus });
      const futures = url.hostname === "futures.test";
      const venue = futures ? "binance_futures" : "upbit";
      const market = futures ? "BTCUSDT" : "KRW-BTC";
      if (url.pathname === "/health") {
        return Response.json({ ok: true, build: GATEWAY_BUILD, keys_configured: { [venue]: true },
          accepted_engine_versions: [GATEWAY_ENGINE], surge_order_gateway: { strategy: STRATEGY, enabled: protocol },
        });
      }
      switch (payload.action) {
        case "portfolio":
        case "p10_portfolio":
          assert.equal(payload.force_rest, futures ? true : undefined);
          return ok({ exchange: venue, quote_currency: futures ? "USDT" : "KRW", total_equity_quote: 100,
            available_quote: 100, positions_complete: true, positions: [],
            accounts: [{ currency: "BTC", balance: "1", locked: "0" }],
            observation: { source: "BINANCE_ACCOUNT_REST", received_at_ms: now },
          });
        case "open_orders":
          return ok([]);
        case "v18_open_orders":
          return ok({ orders: [], algos: futuresConditional ? [{}] : [], complete: true, observed_at_ms: now });
        case "quote":
          return ok({ exchange: venue, market, current: 100, best_bid: 99, best_ask: 101,
            asks: [{}], bids: [{}], timing: { book_captured_at_ms: now } });
        case "symbol_info":
          return ok({ symbol: "BTCUSDT", quote_asset: "USDT", quantity_step: 0.001, min_quantity: 0.001, min_notional: 100 });
        case "surge_order_test":
          assert.deepEqual(payload, { action: "surge_order_test", exchange: venue, strategy: STRATEGY });
          return ok({ venue, market, submitted: false, tested: true });
        default:
          assert.fail(`Unexpected gateway command ${payload.action}`);
      }
    },
  };
}

test("Edge authorization and preflight exercise both native feeds while DB trading stays paused", async () => {
  let handler;
  globalThis.Deno = { env: { get: (name) => settings.get(name) }, serve: (serve) => { handler = serve; } };
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const post = (mode, token = TOKEN, venue) => handler(new Request("https://edge.test", {
    method: "POST", headers: { "x-surge-token": token }, body: JSON.stringify({ mode, venue }),
  }));
  try {
    let fixtures = exchangeFixtures();
    globalThis.fetch = fixtures.fetch;
    await import("./index.ts");
    assert.equal((await post("scan", "invalid")).status, 401);
    assert.equal(fixtures.calls.length, 0);
    assert.equal((await (await post("scan")).json()).outcome, "PAUSED");
    assert.ok(fixtures.calls.every(({ url }) => url.hostname === "database.test"));
    const ready = await post("preflight");
    assert.equal(ready.status, 200);
    assert.deepEqual((await ready.json()).blocked, { upbit: [], binance: [] });
    assert.ok(fixtures.calls.some(({ url }) => url.hostname === "api.upbit.com"));
    assert.ok(fixtures.calls.some(({ url }) => url.hostname === "fapi.binance.com"));
    assert.equal(fixtures.calls.filter(({ payload }) => payload?.action === "surge_order_test").length, 2);

    fixtures = exchangeFixtures({ protocol: false, futuresConditional: true, feedStatus: 451 });
    globalThis.fetch = fixtures.fetch;
    const denied = await post("preflight");
    assert.equal(denied.status, 409);
    const result = await denied.json();
    assert.equal(result.ok, false);
    assert.deepEqual(result.blocked, {
      upbit: ["health:PROTOCOL_DISABLED"],
      binance: ["candles:HTTP_451", "health:PROTOCOL_DISABLED", "orders:OPEN_ORDERS_PRESENT"],
    });
    assert.ok(!fixtures.calls.some(({ url }) => url.pathname.endsWith("record_preflight")));

    const close = 1_797_151_200_000;
    Date.now = () => close + 5000;
    fixtures = exchangeFixtures({ live: true });
    globalThis.fetch = fixtures.fetch;
    assert.equal((await post("scan")).status, 400);
    for (const venue of ["upbit", "binance_futures"]) {
      const response = await post("scan", TOKEN, venue);
      assert.equal((await response.json()).outcome, "SCAN_NOT_CLAIMED");
    }
    assert.deepEqual(fixtures.calls.filter(({ url }) => url.pathname.endsWith("claim_venue_scan"))
      .map(({ payload }) => payload), [
      { p_close_ms: close, p_venue: "upbit" },
      { p_close_ms: close, p_venue: "binance_futures" },
    ]);
    assert.ok(fixtures.calls.every(({ url }) => url.hostname === "database.test"));
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    delete globalThis.Deno;
  }
});
