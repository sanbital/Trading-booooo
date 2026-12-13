import assert from "node:assert/strict";
import test from "node:test";
import { futuresFlow, marketPairs, scanJointSurges, upbitFlow } from "./models.mjs";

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

function futuresBars(move) {
  return Array.from({ length: 66 }, (_, offset) => {
    const open = CLOSE - (66 - offset) * MINUTE;
    const recent = offset >= 61;
    const close = recent ? 100 * (1 + move) : 100;
    const quote = recent ? 60_000 : 10_000;
    return [open, null, null, null, String(close), null, open + MINUTE - 1, String(quote),
      null, null, String(0.6 * quote)];
  });
}

function mockedExchange({ spotBookTimestamp = NOW, futureBookTimestamp = NOW } = {}) {
  const calls = [];
  const ok = (data) => Response.json(data);
  async function fetcher(href) {
    const url = new URL(href);
    const { pathname, searchParams } = url;
    const market = searchParams.get("market");
    const symbol = searchParams.get("symbol");
    calls.push({ pathname, market, symbol, params: searchParams });
    switch (pathname) {
      case "/v1/market/all":
        return ok([upbitMarket("BTC"), upbitMarket("DATA", "Data Network"), upbitMarket("CFX")]);
      case "/fapi/v1/exchangeInfo":
        return ok({ symbols: [futureMarket("BTC"), futureMarket("DATA"), futureMarket("DATAIP"), futureMarket("CFX")] });
      case "/fapi/v1/klines":
        return ok(futuresBars(symbol === "DATAIPUSDT" ? 0.0995 : 0.0198));
      case "/v1/candles/minutes/5":
        return ok(upbitBars(market, market === "KRW-DATA" ? 0.0909 : 0));
      case "/v1/trades/ticks":
        return ok([
          { market, sequential_id: 3, timestamp: CLOSE + 10, trade_price: 110, trade_volume: 1, ask_bid: "ASK" },
          { market, sequential_id: 2, timestamp: CLOSE - 100, trade_price: 110, trade_volume: 1, ask_bid: "BID" },
          { market, sequential_id: 1, timestamp: CLOSE - MINUTE - 100, trade_price: 110, trade_volume: 1, ask_bid: "ASK" },
        ]);
      case "/v1/orderbook":
        return ok([{ market: "KRW-DATA", timestamp: spotBookTimestamp,
          orderbook_units: [{ bid_price: 109.05, ask_price: 109.15, bid_size: 10, ask_size: 11 }] }]);
      case "/fapi/v1/ticker/bookTicker":
        return ok({ symbol, time: futureBookTimestamp, bidPrice: "109.94", askPrice: "109.95", bidQty: "20", askQty: "30" });
      default:
        assert.fail(`Unexpected market endpoint: ${pathname}`);
    }
  }
  return { fetcher, calls };
}

test("resolves DATAIP exactly and requires a live coin-margined-underlying USD-M contract", () => {
  const upbit = [upbitMarket("DATA", "data network"), upbitMarket("CFX"), upbitMarket("XEC", "eCash"),
    upbitMarket("SUS", "Suspended", true), upbitMarket("BTC"), upbitMarket("ABC")];
  const symbols = [futureMarket("DATA"), futureMarket("DATAIP"), futureMarket("CFX"),
    futureMarket("1000XEC", { status: "BREAK" }), futureMarket("SUS"), futureMarket("BTC"),
    futureMarket("ABC", { underlyingType: "STOCK" })];
  assert.deepEqual(marketPairs(upbit, { symbols }).map((row) => row.futuresSymbol), ["DATAIPUSDT", "CFXUSDT"]);
  assert.deepEqual(marketPairs([upbitMarket("DATA", "Streamr")], { symbols }), []);
});

test("futures expiry window and Upbit close reject missing critical data", () => {
  const futures = futuresBars(0.0995);
  assert.equal(futuresFlow(futures, CLOSE).multiple, 6);
  assert.equal(futuresFlow(futures.slice(1), CLOSE), null);
  const wrongClock = structuredClone(futures);
  wrongClock[65][6] += MINUTE;
  assert.equal(futuresFlow(wrongClock, CLOSE), null);
  const spot = upbitBars("KRW-DATA", 0.0909);
  assert.equal(upbitFlow(spot, "KRW-DATA", CLOSE).quote, 2_841_000_000);
  assert.equal(upbitFlow(spot.slice(1), "KRW-DATA", CLOSE), null);
  assert.equal(upbitFlow([spot[0], ...spot.slice(2)], "KRW-DATA", CLOSE), null);
  assert.ok(upbitFlow([spot[0], ...spot.slice(2)], "KRW-DATA", CLOSE, false));
});

test("selects DATA using aligned candles, prefetched futures and both fresh order books", async () => {
  const { fetcher, calls } = mockedExchange();
  const { candidates, coverage } = await scanJointSurges({ closeMs: CLOSE, nowMs: NOW, fetcher });
  assert.equal(coverage.pairs, 2);
  assert.equal(coverage.futuresKnown, 2);
  assert.equal(coverage.futuresPrefilter, 1);
  assert.equal(coverage.candleQualified, 1);
  assert.equal(coverage.qualified, 1);
  assert.equal(candidates[0].futuresSymbol, "DATAIPUSDT");
  assert.equal(candidates[0].upbitMarket, "KRW-DATA");
  assert.equal(candidates[0].details.upbitBuyShare1m, 1);
  assert.ok(Math.abs(candidates[0].upbitReturn - 0.0909) < 1e-12);
  assert.ok(Math.abs(candidates[0].futuresReturn - 0.0995) < 1e-12);
  assert.deepEqual(calls.filter((call) => call.pathname === "/v1/candles/minutes/5").map((call) => call.market),
    ["KRW-BTC", "KRW-DATA"]);
  assert.ok(calls.filter((call) => call.pathname === "/fapi/v1/klines")
    .every((call) => call.params.get("endTime") === String(CLOSE - 1) && call.params.get("interval") === "1m"));
});

test("blocks an expired signal and either stale venue book", async () => {
  const staleUpbit = mockedExchange({ spotBookTimestamp: NOW - 16_000 });
  const staleBinance = mockedExchange({ futureBookTimestamp: NOW - 16_000 });
  await assert.rejects(scanJointSurges({ closeMs: CLOSE, nowMs: CLOSE + 80_000, fetcher: staleUpbit.fetcher }),
    /confirmed 5-minute close/);
  assert.equal(staleUpbit.calls.length, 0);
  const [spot, futures] = await Promise.all([
    scanJointSurges({ closeMs: CLOSE, nowMs: NOW, fetcher: staleUpbit.fetcher }),
    scanJointSurges({ closeMs: CLOSE, nowMs: NOW, fetcher: staleBinance.fetcher }),
  ]);
  assert.equal(spot.coverage.candleQualified, 1);
  assert.equal(spot.coverage.upbitBookQualified, 0);
  assert.equal(futures.coverage.upbitBookQualified, 1);
  assert.deepEqual(spot.candidates, []);
  assert.deepEqual(futures.candidates, []);
});
