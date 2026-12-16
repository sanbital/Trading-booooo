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

function futuresBars(move, pulledBack = false, shares = [0.6, 0.6, 0.6]) {
  return Array.from({ length: 66 }, (_, offset) => {
    const open = CLOSE - (66 - offset) * MINUTE;
    const recent = offset >= 61;
    const close = recent ? 100 * (1 + move) : 100;
    const quote = recent ? 60_000 : 10_000;
    const high = recent && pulledBack ? close * 1.02 : close * 1.001;
    return [open, null, String(high), null, String(close), null, open + MINUTE - 1, String(quote),
      null, null, String((shares[offset - 63] ?? 0.6) * quote)];
  });
}

function historyBars(venue, market, closeMs = CLOSE, pulse = false) {
  return Array.from({ length: 145 }, (_, index) => {
    const openMs = closeMs - (146 - index) * 5 * MINUTE;
    const price = pulse && index === 121 ? 103 : 100;
    return venue === "upbit"
      ? { market, unit: 5, candle_date_time_utc: new Date(openMs).toISOString().slice(0, 19),
        high_price: price + 0.1, low_price: price - 0.1, trade_price: price }
      : [openMs, price, price + 0.1, price - 0.1, price, 1, openMs + 5 * MINUTE - 1];
  });
}

const spotMoves = { "KRW-DATA": 0.0909, "KRW-CFX": 1.1489, "KRW-ONLYSPOT": 0.08, "KRW-BTC": 0 };
const futuresMoves = { DATAIPUSDT: 0.0995, DATAUSDT: 0, CFXUSDT: 0.0198, ONLYFUTUSDT: 0.08, BADUSDT: 0.12 };
function spotTrade(market, id, timestamp, side, volume = 1) {
  return { market, sequential_id: id, timestamp, trade_price: 110, trade_volume: volume, ask_bid: side };
}

function defaultTape(market) {
  return [
    spotTrade(market, 4, CLOSE, "ASK", 1_000),
    spotTrade(market, 3, CLOSE - 100, "BID"),
    spotTrade(market, 2, CLOSE - 3 * MINUTE, "ASK"),
    spotTrade(market, 1, CLOSE - 3 * MINUTE - 1, "ASK", 1_000),
  ];
}

function mock({
  inaccessible = null, bookTimestamp = NOW, futuresAskOffset = 0, futuresSpread = 0.0008,
  futuresPressure = {}, upbitTape = defaultTape, earlierSurges = [],
} = {}) {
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
        if (searchParams.get("interval") === "5m") return ok(historyBars("binance_futures", symbol, CLOSE, earlierSurges.includes(symbol)));
        return ok(futuresBars(futuresMoves[symbol], symbol === "BADUSDT", futuresPressure[symbol]));
      case "/v1/candles/minutes/5":
        if (searchParams.get("count") === "149") return ok(historyBars("upbit", market));
        return ok(upbitBars(market, spotMoves[market]));
      case "/v1/trades/ticks": {
        const trades = upbitTape(market, searchParams.get("cursor"), searchParams);
        if (trades instanceof Response) return trades;
        return new Response(JSON.stringify(trades).replace(/("sequential_id":)"([0-9]+)"/g, "$1$2"));
      }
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
  assert.deepEqual(upbitMarkets(upbit).map((row) => row.asset), ["DATA", "CFX", "XEC"]);
  assert.deepEqual(futuresMarkets({ symbols }).map((row) => row.asset), ["FUTURES_DATA", "DATA", "CFX"]);
  assert.equal(upbitMarkets([upbitMarket("DATA", "Streamr")])[0].asset, "UPBIT_DATA");
});

test("the ARK 17:50 KST surge is screened out before loading the book", async () => {
  const closeMs = Date.parse("2026-12-13T17:50:00+09:00");
  // Last six official Binance candles, with the preceding hour's turnover total.
  const recent = [
    [0.1294, 0.1280, 173432.1321, 78105.4428],
    [0.1318, 0.1315, 253132.8452, 161180.3974],
    [0.1349, 0.1322, 390521.1708, 205225.2123],
    [0.1363, 0.1354, 372203.2197, 181566.4179],
    [0.1375, 0.1360, 361396.6005, 171961.2607],
    [0.1372, 0.1357, 291123.5138, 139190.1131],
  ];
  const averageTurnover = 4011399.0866 / 60;
  const bars = Array.from({ length: 66 }, (_, i) => {
    const open = closeMs - (66 - i) * MINUTE;
    const [high, close, quote, bought] = recent[i - 60] ?? [0.129, 0.128, averageTurnover, averageTurnover / 2];
    return [open, null, high, null, close, null, open + MINUTE - 1, quote, null, null, bought];
  });
  const calls = [];
  const { candidates, coverage } = await scanSurges({
    venue: "binance_futures", closeMs, nowMs: closeMs + 10_000,
    fetcher: async (href) => {
      const path = new URL(href).pathname;
      calls.push(path);
      if (path === "/fapi/v1/exchangeInfo") return Response.json({ symbols: [futureMarket("ARK")] });
      if (path === "/fapi/v1/klines") return Response.json(bars);
      if (path === "/v1/market/all") return Response.json([]);
      assert.fail(`Unexpected ARK replay endpoint: ${path}`);
    },
  });
  assert.equal(coverage.candleQualified, 1);
  assert.equal(coverage.buyPressureRejected.belowMajority, 1);
  assert.ok(!calls.includes("/fapi/v1/ticker/bookTicker"));
  assert.deepEqual(candidates, []);
});

test("aligned candles reject missing critical rows and retain the local high", () => {
  const futures = futuresBars(0.0995);
  assert.equal(futuresFlow(futures, CLOSE).multiple, 6);
  assert.equal(futuresFlow(futures, CLOSE).breakoutLevel, 100 * 1.001);
  assert.ok(futuresFlow(futuresBars(0.1, true), CLOSE).retreat > 0.015);
  assert.equal(futuresFlow(futures.slice(1), CLOSE), null);
  const wrongClock = structuredClone(futures);
  wrongClock[65][6] += MINUTE;
  assert.equal(futuresFlow(wrongClock, CLOSE), null);
  const spot = upbitBars("KRW-DATA", 0.0909);
  assert.equal(upbitFlow(spot, "KRW-DATA", CLOSE).quote, 2_841_000_000);
  assert.equal(upbitFlow(spot, "KRW-DATA", CLOSE).breakoutLevel, 100 * 1.001);
  assert.equal(upbitFlow(spot.slice(1), "KRW-DATA", CLOSE), null);
  assert.equal(upbitFlow([spot[0], ...spot.slice(2)], "KRW-DATA", CLOSE), null);
});

test("Upbit independently sends spot-only and divergent candidates even if Binance is down", async () => {
  const { fetcher, calls } = mock({ inaccessible: "fapi.binance.com" });
  const { candidates, coverage } = await scanSurges({ venue: "upbit", closeMs: CLOSE, nowMs: NOW, fetcher });
  assert.equal(coverage.eligible, 3);
  assert.equal(coverage.known, 3);
  assert.equal(coverage.qualified, 3);
  assert.equal(coverage.buyPressureQualified, 3);
  assert.deepEqual(coverage.buyPressureRejected, { belowMajority: 0, missingEvidence: 0 });
  assert.ok(candidates.every((row) => row.details.buyShare3m === 0.5 && row.details.buyShare1m === 1));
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
    .every((call) => call.params.get("endTime") === String(
      CLOSE - (call.params.get("interval") === "1m" ? 1 : 5 * MINUTE + 1),
    )));
});

test("a confirmed surge already in the past four hours stays out of the order-book shortlist", async () => {
  const { fetcher, calls } = mock({ earlierSurges: ["DATAIPUSDT"] });
  const { candidates, coverage } = await scanSurges({ venue: "binance_futures", closeMs: CLOSE, nowMs: NOW, fetcher });
  assert.deepEqual(candidates.map(({ symbol }) => symbol), ["ONLYFUTUSDT"]);
  assert.deepEqual(coverage.structureSkips, [{ symbol: "DATAIPUSDT", reason: "PRIOR_FOUR_HOUR_SURGE",
    atMs: CLOSE - 24 * 5 * MINUTE }]);
  assert.ok(!calls.some(({ pathname, symbol }) => pathname === "/fapi/v1/ticker/bookTicker" && symbol === "DATAIPUSDT"));
});

test("Binance screens native taker buy quote on exactly the latest three complete minutes", async () => {
  const { fetcher, calls } = mock({
    futuresPressure: { DATAIPUSDT: [0.4363, 0.4363, 0.4363], ONLYFUTUSDT: [0.4, 0.5, 0.6] },
  });
  const { coverage, candidates } = await scanSurges({ venue: "binance_futures", closeMs: CLOSE, nowMs: NOW, fetcher });
  assert.equal(coverage.candleQualified, 2);
  assert.equal(coverage.buyPressureChecked, 2);
  assert.equal(coverage.buyPressureQualified, 1);
  assert.deepEqual(coverage.buyPressureRejected, { belowMajority: 1, missingEvidence: 0 });
  assert.deepEqual(candidates.map((row) => row.symbol), ["ONLYFUTUSDT"]);
  assert.equal(candidates[0].details.buyShare3m, 0.5);
  assert.equal(candidates[0].details.buyShare1m, 0.6);
  assert.ok(!calls.some(({ pathname, symbol }) => pathname === "/fapi/v1/ticker/bookTicker" && symbol === "DATAIPUSDT"));

  const weighted = futuresBars(0.1, false, [0.1, 0.9, 0.9]);
  weighted[63][7] = "180000";
  weighted[63][10] = "18000";
  assert.equal(futuresFlow(weighted, CLOSE).buyShare3m, 0.42);
});

test("Upbit counts only the half-open three-minute tape and excludes missing and seller-led evidence", async () => {
  const { fetcher, calls } = mock({
    upbitTape(market) {
      if (market === "KRW-CFX") return defaultTape(market).slice(0, -1);
      if (market === "KRW-DATA") {
        const tape = defaultTape(market);
        tape[2].trade_volume = 2;
        return tape;
      }
      return defaultTape(market);
    },
  });
  const { coverage, candidates } = await scanSurges({ venue: "upbit", closeMs: CLOSE, nowMs: NOW, fetcher });
  assert.equal(coverage.candleQualified, 3);
  assert.equal(coverage.buyPressureChecked, 3);
  assert.equal(coverage.buyPressureQualified, 1);
  assert.deepEqual(coverage.buyPressureRejected, { belowMajority: 1, missingEvidence: 1 });
  assert.deepEqual(candidates.map((row) => row.symbol), ["KRW-ONLYSPOT"]);
  const books = calls.find(({ pathname }) => pathname === "/v1/orderbook");
  assert.equal(books.params.get("markets"), "KRW-ONLYSPOT");
});

test("Upbit pages exact int64 cursor IDs and deduplicates a repeated boundary trade", async () => {
  const idStart = 17971518000004000n;
  const market = "KRW-DATA";
  const page = Array.from({ length: 500 }, (_, i) => spotTrade(
    market, String(idStart - BigInt(i)), i === 0 ? CLOSE : CLOSE - i,
    i % 2 === 1 ? "BID" : "ASK", i === 0 ? 1_000 : 1,
  ));
  const cursor = page.at(-1).sequential_id;
  const { fetcher, calls } = mock({
    upbitTape(code, sentCursor) {
      if (code !== market) return defaultTape(code);
      if (sentCursor == null) return page;
      assert.equal(sentCursor, cursor);
      return [page.at(-1),
        spotTrade(code, String(idStart - 500n), CLOSE - 3 * MINUTE, "ASK"),
        spotTrade(code, String(idStart - 501n), CLOSE - 3 * MINUTE - 1, "BID", 1_000)];
    },
  });
  const { candidates } = await scanSurges({ venue: "upbit", closeMs: CLOSE, nowMs: NOW, fetcher });
  const result = candidates.find((row) => row.symbol === market);
  assert.equal(result.details.buyShare3m, 0.5);
  assert.equal(calls.filter((call) => call.pathname === "/v1/trades/ticks" && call.market === market).length, 2);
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
