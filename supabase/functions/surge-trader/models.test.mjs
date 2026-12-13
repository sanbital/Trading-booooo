import assert from "node:assert/strict";
import test from "node:test";
import { futuresFlow, futuresMarkets, scanSurges, upbitFlow, upbitMarkets } from "./models.mjs";

const CLOSE = Date.parse("2026-12-13T02:50:00Z");
const NOW = CLOSE + 10_000;
const MINUTE = 60_000;

function upbitMarket(asset, name = asset, warning = false) {
  return { market: `KRW-${asset}`, english_name: name, market_event: { warning } };
}

function futureMarket(baseAsset, override = {}) {
  return { symbol: `${baseAsset}USDT`, status: "TRADING", contractType: "PERPETUAL",
    quoteAsset: "USDT", marginAsset: "USDT", underlyingType: "COIN", baseAsset, ...override };
}

function upbitBars(market, move, latestQuote = 2_841_000_000) {
  return Array.from({ length: 17 }, (_, offset) => {
    const latest = offset === 0;
    const price = latest ? 100 * (1 + move) : 100;
    return { market, unit: 5, candle_date_time_utc: new Date(CLOSE - (offset + 1) * 5 * MINUTE).toISOString().slice(0, 19),
      opening_price: latest ? price - 1 : price, high_price: price * 1.001, low_price: price - 1,
      trade_price: price, candle_acc_trade_price: latest ? latestQuote : 100_000_000 };
  });
}

function futuresBars(move, pulledBack = false) {
  return Array.from({ length: 66 }, (_, offset) => {
    const open = CLOSE - (66 - offset) * MINUTE;
    const recent = offset >= 61;
    const close = recent ? 100 * (1 + move) : 100;
    const quote = recent ? 60_000 : 10_000;
    const high = recent && pulledBack ? close * 1.02 : close * 1.001;
    return [open, null, String(high), null, String(close), null, open + MINUTE - 1, String(quote),
      null, null, String(0.6 * quote)];
  });
}

const spotMoves = { "KRW-DATA": 0.0909, "KRW-CFX": 1.1489, "KRW-ONLYSPOT": 0.08, "KRW-BTC": 0 };
const futuresMoves = { DATAIPUSDT: 0.0995, DATAUSDT: 0, CFXUSDT: 0.0198, ONLYFUTUSDT: 0.08, BADUSDT: 0.12 };
function mock({ inaccessible = null, bookTimestamp = NOW, futuresAskOffset = 0, futuresSpread = 0.0008 } = {}) {
  const calls = [];
  const ok = (data) => Response.json(data);
  async function fetcher(href) {
    const url = new URL(href);
    const { pathname, searchParams } = url;
    const market = searchParams.get("market");
    const symbol = searchParams.get("symbol");
    calls.push({ pathname, market, symbol, params: searchParams, host: url.hostname });
    if (url.hostname === inaccessible) return Response.json({}, { status: 503 });
    switch (pathname) {
      case "/v1/market/all":
        return ok([upbitMarket("BTC"), upbitMarket("DATA", "Data Network"),
          upbitMarket("CFX"), upbitMarket("ONLYSPOT"), upbitMarket("WARN", "Warning", true)]);
      case "/v1/ticker/all":
        return ok(Object.keys(spotMoves).map((code) => ({ market: code, acc_trade_price_24h: 100_000_000 })));
      case "/fapi/v1/exchangeInfo":
        return ok({ symbols: Object.keys(futuresMoves).map((code) => futureMarket(code.slice(0, -4))) });
      case "/fapi/v1/klines":
        return ok(futuresBars(futuresMoves[symbol], symbol === "BADUSDT"));
      case "/v1/candles/minutes/5":
        return ok(upbitBars(market, spotMoves[market]));
      case "/v1/trades/ticks":
        return ok([
          { market, sequential_id: 3, timestamp: CLOSE + 10, trade_price: 110, trade_volume: 1, ask_bid: "ASK" },
          { market, sequential_id: 2, timestamp: CLOSE - 100, trade_price: 110, trade_volume: 1, ask_bid: "BID" },
          { market, sequential_id: 1, timestamp: CLOSE - MINUTE - 100, trade_price: 110, trade_volume: 1, ask_bid: "ASK" },
        ]);
      case "/v1/orderbook":
        return ok(searchParams.get("markets").split(",").map((code) => {
          const close = 100 * (1 + spotMoves[code]);
          return { market: code, timestamp: bookTimestamp,
            orderbook_units: [{ bid_price: close - 0.04, ask_price: close + 0.04, bid_size: 10, ask_size: 11 }] };
        }));
      case "/fapi/v1/ticker/bookTicker": {
        const close = 100 * (1 + futuresMoves[symbol]);
        const ask = close * (1 + futuresAskOffset + futuresSpread / 2);
        const bid = close * (1 + futuresAskOffset - futuresSpread / 2);
        return ok({ symbol, time: bookTimestamp, bidPrice: bid, askPrice: ask, bidQty: "20", askQty: "30" });
      }
      default:
        assert.fail(`Unexpected market endpoint: ${pathname}`);
    }
  }
  return { fetcher, calls };
}

test("normalizes common aliases without requiring a counterpart and respects gateway symbol support", () => {
  const upbit = [upbitMarket("DATA", "data network"), upbitMarket("CFX"), upbitMarket("XEC", "eCash"),
    upbitMarket("SUS", "Suspended", true), upbitMarket("BTC"), upbitMarket("Z")];
  const symbols = [futureMarket("DATA"), futureMarket("DATAIP"), futureMarket("CFX"),
    futureMarket("1000XEC", { status: "BREAK" }), futureMarket("BTC"), futureMarket("ABC", { underlyingType: "STOCK" }),
    futureMarket("币币")];
  assert.deepEqual(upbitMarkets(upbit).map((row) => row.asset), ["DATA", "CFX", "XEC", "BTC"]);
  assert.deepEqual(futuresMarkets({ symbols }).map((row) => row.asset), ["FUTURES_DATA", "DATA", "CFX", "BTC"]);
  assert.equal(upbitMarkets([upbitMarket("DATA", "Streamr")])[0].asset, "UPBIT_DATA");
});

test("aligned candles reject missing critical rows and retain the local high", () => {
  const futures = futuresBars(0.0995);
  assert.equal(futuresFlow(futures, CLOSE).multiple, 6);
  assert.ok(futuresFlow(futuresBars(0.1, true), CLOSE).retreat > 0.015);
  assert.equal(futuresFlow(futures.slice(1), CLOSE), null);
  const wrongClock = structuredClone(futures);
  wrongClock[65][6] += MINUTE;
  assert.equal(futuresFlow(wrongClock, CLOSE), null);
  const spot = upbitBars("KRW-DATA", 0.0909);
  assert.equal(upbitFlow(spot, "KRW-DATA", CLOSE).quote, 2_841_000_000);
  assert.equal(upbitFlow(spot.slice(1), "KRW-DATA", CLOSE), null);
  assert.equal(upbitFlow([spot[0], ...spot.slice(2)], "KRW-DATA", CLOSE), null);
});

test("Upbit independently sends spot-only and divergent candidates even if Binance is down", async () => {
  const { fetcher, calls } = mock({ inaccessible: "fapi.binance.com" });
  const { candidates, coverage } = await scanSurges({ venue: "upbit", closeMs: CLOSE, nowMs: NOW, fetcher });
  assert.equal(coverage.eligible, 4);
  assert.equal(coverage.known, 4);
  assert.equal(coverage.qualified, 3);
  assert.deepEqual(candidates.map((row) => row.symbol).sort(), ["KRW-CFX", "KRW-DATA", "KRW-ONLYSPOT"]);
  assert.ok(candidates.every((row) => row.venue === "upbit" && row.kind === "INDEPENDENT_SURGE" &&
    row.upbitMarket === row.symbol && row.futuresSymbol === undefined && row.referenceAsk > 0));
  assert.ok(calls.filter((call) => call.host === "fapi.binance.com").every((call) => call.pathname === "/fapi/v1/exchangeInfo"));
});

test("Binance works while Upbit is down, with no local weak or retracing signals", async () => {
  const { fetcher, calls } = mock({ inaccessible: "api.upbit.com" });
  const { candidates, coverage } = await scanSurges({ venue: "binance_futures", closeMs: CLOSE, nowMs: NOW, fetcher });
  assert.equal(coverage.eligible, 5);
  assert.equal(coverage.known, 5);
  assert.equal(coverage.candleQualified, 2);
  assert.deepEqual(candidates.map((row) => row.symbol).sort(), ["DATAIPUSDT", "ONLYFUTUSDT"]);
  assert.equal(candidates.find((row) => row.symbol === "DATAIPUSDT").asset, "DATA");
  assert.ok(calls.filter((call) => call.host === "api.upbit.com").every((call) => call.pathname === "/v1/market/all"));
  assert.ok(calls.filter((call) => call.pathname === "/fapi/v1/klines")
    .every((call) => call.params.get("endTime") === String(CLOSE - 1) && call.params.get("interval") === "1m"));
});

test("optional verified listing metadata links DATA but still permits a single-market signal", async () => {
  const { fetcher } = mock();
  const [spot, futures] = await Promise.all(["upbit", "binance_futures"].map((venue) =>
    scanSurges({ venue, closeMs: CLOSE, nowMs: NOW, fetcher })));
  const pairedSpot = spot.candidates.find((row) => row.symbol === "KRW-DATA");
  const pairedFutures = futures.candidates.find((row) => row.symbol === "DATAIPUSDT");
  assert.equal(pairedSpot.futuresSymbol, "DATAIPUSDT");
  assert.equal(pairedFutures.upbitMarket, "KRW-DATA");
  assert.equal(pairedSpot.asset, pairedFutures.asset);
  assert.equal(futures.candidates.find((row) => row.asset === "ONLYFUT").upbitMarket, undefined);
});

test("both venue scans refuse expired bars and stale local books", async () => {
  const stale = mock({ bookTimestamp: NOW - 16_000 });
  await assert.rejects(scanSurges({ venue: "upbit", closeMs: CLOSE, nowMs: CLOSE + 80_000, fetcher: stale.fetcher }),
    /confirmed 5-minute close/);
  assert.equal(stale.calls.length, 0);
  for (const venue of ["upbit", "binance_futures"]) {
    const { coverage, candidates } = await scanSurges({ venue, closeMs: CLOSE, nowMs: NOW, fetcher: stale.fetcher });
    assert.ok(coverage.candleQualified > 0);
    assert.deepEqual(candidates, []);
  }
});

test("Binance transfers the 0.25 percent spread and 0.75 percent ask caps", async () => {
  const scan = async (options) => scanSurges({
    venue: "binance_futures", closeMs: CLOSE, nowMs: NOW, fetcher: mock(options).fetcher,
  });
  const [passed, wide, extended] = await Promise.all([
    scan({ futuresSpread: 0.0022 }),
    scan({ futuresSpread: 0.0026 }),
    scan({ futuresAskOffset: 0.0072 }),
  ]);
  assert.equal(passed.candidates.length, 2);
  assert.equal(wide.coverage.candleQualified, 2);
  assert.deepEqual(wide.candidates, []);
  assert.equal(extended.coverage.candleQualified, 2);
  assert.deepEqual(extended.candidates, []);
});
