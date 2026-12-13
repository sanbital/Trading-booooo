const BINANCE = "https://fapi.binance.com";
const UPBIT = "https://api.upbit.com";
const MINUTE_MS = 60_000;
export const FIVE_MINUTES_MS = 5 * MINUTE_MS;
export const SIGNAL_EXPIRY_MS = 80_000;
const UPBIT_HISTORY = 13;
const FUTURES_HISTORY = 66;
const MAX_BOOKS = 6;
const BOOK_AGE_MS = 15_000;

const ALIASES = new Map([
  ["KRW-DATA", ["Data Network", "DATAIP"]],
  ["KRW-AI", ["Gensyn", "AIGENSYN"]],
  ["KRW-RAY", ["Raydium", "RAYSOL"]],
  ["KRW-MET2", ["Meteora", "MET"]],
  ["KRW-PEPE", ["Pepe", "1000PEPE"]],
  ["KRW-SHIB", ["Shiba Inu", "1000SHIB"]],
  ["KRW-XEC", ["eCash", "1000XEC"]],
  ["KRW-BEAM", ["Beam", "BEAMX"]],
  ["KRW-MEME2", ["Memecoin", "MEME"]],
]);

function finite(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function positive(value) {
  const number = finite(value);
  return number > 0 ? number : NaN;
}

export function marketPairs(upbit, futures) {
  if (!Array.isArray(upbit) || !Array.isArray(futures?.symbols)) {
    throw new Error("Market pair roster unavailable");
  }
  const eligible = new Map();
  for (const row of futures.symbols) {
    if (row?.status === "TRADING" && row.contractType === "PERPETUAL" &&
        row.quoteAsset === "USDT" && row.marginAsset === "USDT" &&
        row.underlyingType === "COIN" && /^[A-Z0-9]{1,24}$/.test(row.baseAsset ?? "")) {
      eligible.set(row.symbol, row.baseAsset);
    }
  }
  const pairs = new Map();
  for (const row of upbit) {
    const market = row?.market;
    if (!/^KRW-[A-Z0-9]{1,24}$/.test(market ?? "") || market === "KRW-BTC" ||
        row.market_event?.warning || row.market_warning === "CAUTION") continue;
    const asset = market.slice(4);
    const alias = ALIASES.get(market);
    if (alias && String(row.english_name ?? "").trim().toLowerCase() !== alias[0].toLowerCase()) continue;
    const base = alias?.[1] ?? asset;
    const futuresSymbol = `${base}USDT`;
    if (eligible.get(futuresSymbol) === base) pairs.set(market, { asset, upbitMarket: market, futuresSymbol });
  }
  return [...pairs.values()];
}

export function futuresFlow(raw, closeMs) {
  if (!Array.isArray(raw) || raw.length !== FUTURES_HISTORY) return null;
  const start = closeMs - FUTURES_HISTORY * MINUTE_MS;
  let quote = 0;
  let baseline = 0;
  let previous = 0;
  let ending = 0;
  for (const [index, row] of raw.entries()) {
    const open = start + index * MINUTE_MS;
    if (!Array.isArray(row) || row[0] !== open || row[6] !== open + MINUTE_MS - 1) return null;
    const close = positive(row[4]);
    const amount = finite(row[7]);
    const bought = finite(row[10]);
    if (!(close > 0 && amount >= 0 && bought >= 0 &&
          bought <= amount + Math.max(1e-7, amount * 1e-10))) return null;
    if (index >= FUTURES_HISTORY - 5) quote += amount;
    else if (index > 0) baseline += amount;
    if (index === FUTURES_HISTORY - 6) previous = close;
    if (index === FUTURES_HISTORY - 1) ending = close;
  }
  if (!(quote > 0 && baseline > 0 && Number.isFinite(quote + baseline))) return null;
  return { return5: ending / previous - 1, quote, multiple: 12 * quote / baseline, close: ending };
}

export function upbitFlow(raw, market, closeMs, requirePreviousTrade = true) {
  if (!Array.isArray(raw)) return null;
  const bars = new Map();
  for (const row of raw) {
    if (row?.market !== market || row.unit !== 5 || typeof row.candle_date_time_utc !== "string") return null;
    const timestamp = row.candle_date_time_utc;
    const start = Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(timestamp) ? timestamp : `${timestamp}Z`);
    if (!Number.isSafeInteger(start) || start % FIVE_MINUTES_MS) return null;
    if (start >= closeMs) continue;
    const open = positive(row.opening_price);
    const high = positive(row.high_price);
    const low = positive(row.low_price);
    const close = positive(row.trade_price);
    const quote = positive(row.candle_acc_trade_price);
    if (!(low <= Math.min(open, close) && Math.max(open, close) <= high && quote > 0)) return null;
    const previous = bars.get(start);
    if (previous && (previous.close !== close || previous.high !== high ||
                     previous.low !== low || previous.quote !== quote)) return null;
    bars.set(start, { close, high, low, quote });
  }
  const start = closeMs - UPBIT_HISTORY * FIVE_MINUTES_MS;
  if (![...bars.keys()].some((time) => time <= start)) return null;
  const last = bars.get(closeMs - FIVE_MINUTES_MS);
  let prior = bars.get(closeMs - 2 * FIVE_MINUTES_MS);
  if (!prior && !requirePreviousTrade) {
    const lastEarlier = Math.max(...[...bars.keys()].filter((time) => time < closeMs - FIVE_MINUTES_MS));
    prior = bars.get(lastEarlier);
  }
  if (!last || !prior) return null;
  let baseline = 0;
  for (let clock = start; clock < closeMs - FIVE_MINUTES_MS; clock += FIVE_MINUTES_MS) {
    baseline += bars.get(clock)?.quote ?? 0;
  }
  if (!(baseline > 0 && Number.isFinite(last.quote + baseline))) return null;
  return {
    return5: last.close / prior.close - 1,
    quote: last.quote,
    multiple: 12 * last.quote / baseline,
    retreat: 1 - last.close / last.high,
    close: last.close,
    high: last.high,
  };
}

export function isJointSurge(upbit, futures) {
  return upbit.return5 >= 0.025 && futures.return5 >= 0.025 &&
    Math.abs(upbit.return5 - futures.return5) <= 0.03 &&
    upbit.quote >= 100_000_000 && upbit.multiple >= 3 &&
    futures.multiple >= 2.6 && upbit.retreat <= 0.015;
}

function freshBook({ observed, bid, ask, bidSize, askSize }, nowMs) {
  if (!(Number.isSafeInteger(observed) && nowMs - observed >= -1_000 &&
        nowMs - observed <= BOOK_AGE_MS && bid > 0 && ask > bid && bidSize > 0 && askSize > 0)) {
    return null;
  }
  return { observed, bid, ask, bidSize, askSize, spread: (ask - bid) / ((ask + bid) / 2) };
}

function upbitBook(raw, flow, nowMs) {
  const top = raw?.orderbook_units?.[0];
  const book = freshBook({
    observed: finite(raw?.timestamp),
    bid: positive(top?.bid_price), ask: positive(top?.ask_price),
    bidSize: positive(top?.bid_size), askSize: positive(top?.ask_size),
  }, nowMs);
  if (!book || book.spread > 0.0025 || (book.ask + book.bid) / 2 < flow.high * 0.99 ||
      book.ask > flow.close * 1.0075) return null;
  return book;
}

function futuresBook(raw, symbol, nowMs) {
  if (raw?.symbol !== symbol) return null;
  return freshBook({
    observed: finite(raw.time),
    bid: positive(raw.bidPrice), ask: positive(raw.askPrice),
    bidSize: positive(raw.bidQty), askSize: positive(raw.askQty),
  }, nowMs);
}

function previousMinuteShare(raw, market, cutoff) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seen = new Set();
  const left = cutoff - MINUTE_MS;
  let oldest = Infinity;
  let newest = -Infinity;
  let bought = 0;
  let turnover = 0;
  for (const row of raw) {
    if (row?.market !== market || !["BID", "ASK"].includes(row.ask_bid) ||
        row.sequential_id == null || seen.has(row.sequential_id)) return null;
    seen.add(row.sequential_id);
    const timestamp = finite(row.timestamp);
    const quote = positive(row.trade_price) * positive(row.trade_volume);
    if (!(Number.isSafeInteger(timestamp) && quote > 0 && Number.isFinite(quote))) return null;
    oldest = Math.min(oldest, timestamp);
    newest = Math.max(newest, timestamp);
    if (timestamp < left || timestamp >= cutoff) continue;
    turnover += quote;
    if (row.ask_bid === "BID") bought += quote;
  }
  return oldest < left && newest >= cutoff && turnover > 0 ? bought / turnover : null;
}

class MarketHttpError extends Error {
  constructor(host, status) {
    super(`${host} market data HTTP ${status}`);
    this.status = status;
  }
}

function pace(intervalMs) {
  let next = 0;
  return async () => {
    const now = Date.now();
    const wait = Math.max(0, next - now);
    next = now + wait + intervalMs;
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  };
}

async function pool(items, concurrency, read) {
  const output = new Array(items.length);
  let cursor = 0;
  let abort = false;
  const workers = Array.from({ length: Math.min(items.length, concurrency) }, async () => {
    while (!abort && cursor < items.length) {
      const index = cursor++;
      try {
        output[index] = await read(items[index]);
      } catch (error) {
        if (error instanceof MarketHttpError && [418, 429, 451].includes(error.status)) {
          abort = true;
          throw error;
        }
        output[index] = null;
      }
    }
  });
  await Promise.all(workers);
  return output;
}

/** @param {{closeMs: number, nowMs?: number, fetcher?: typeof globalThis.fetch}} options */
export async function scanJointSurges({ closeMs, nowMs = Date.now(), fetcher = globalThis.fetch }) {
  if (!Number.isSafeInteger(closeMs) || closeMs <= 0 || closeMs % FIVE_MINUTES_MS ||
      !Number.isSafeInteger(nowMs) || nowMs - closeMs < 2500 || nowMs - closeMs >= SIGNAL_EXPIRY_MS) {
    throw new Error("A fresh confirmed 5-minute close is required");
  }
  const started = performance.now();
  const now = () => nowMs + Math.trunc(performance.now() - started);
  const candlesSlot = pace(150);
  const tradesSlot = pace(150);

  async function read(host, path, params = {}, gate = null) {
    if (gate) await gate();
    const remaining = SIGNAL_EXPIRY_MS - (now() - closeMs);
    if (remaining <= 0) throw new Error("Signal expired while collecting market data");
    const url = new URL(path, host);
    url.search = new URLSearchParams(params);
    const response = await fetcher(url.toString(), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(Math.max(1, Math.min(remaining, 4500))),
    });
    if (!response.ok) throw new MarketHttpError(url.hostname, response.status);
    return await response.json();
  }

  const [upbitRoster, futuresRoster] = await Promise.all([
    read(UPBIT, "/v1/market/all", { is_details: "true" }),
    read(BINANCE, "/fapi/v1/exchangeInfo"),
  ]);
  const pairs = marketPairs(upbitRoster, futuresRoster);
  if (!pairs.length) throw new Error("No verified Upbit and Binance market pairs");
  const coverage = { closeMs, pairs: pairs.length, futuresKnown: 0, futuresPrefilter: 0,
    upbitKnown: 0, candleQualified: 0, upbitBookQualified: 0, qualified: 0 };
  const sampleUpbit = (market, requirePreviousTrade) => read(
    UPBIT, "/v1/candles/minutes/5",
    { market, count: String(UPBIT_HISTORY + 4), to: new Date(closeMs).toISOString().slice(0, 19) + "Z" },
    candlesSlot,
  ).then((raw) => upbitFlow(raw, market, closeMs, requirePreviousTrade));

  // Every joint winner must already meet both Binance momentum thresholds.
  // Reuse the PC watcher's exact 66-minute window before querying Upbit candles.
  const futures = await pool(pairs, 20, async (pair) => {
    const raw = await read(BINANCE, "/fapi/v1/klines", {
      symbol: pair.futuresSymbol, interval: "1m", limit: String(FUTURES_HISTORY), endTime: String(closeMs - 1),
    });
    const flow = futuresFlow(raw, closeMs);
    return flow ? { ...pair, futures: flow } : null;
  });
  coverage.futuresKnown = futures.filter(Boolean).length;
  if (!coverage.futuresKnown) throw new Error("Binance confirmed candle coverage is unavailable");
  const possible = futures.filter((row) => row?.futures.return5 >= 0.025 && row.futures.multiple >= 2.6);
  coverage.futuresPrefilter = possible.length;
  if (!possible.length) return { candidates: [], coverage };

  const btc = await sampleUpbit("KRW-BTC", false);
  if (!btc) throw new Error("Upbit BTC confirmed candle coverage is unavailable");
  const rows = await pool(possible, 8, async (pair) => {
    const upbit = await sampleUpbit(pair.upbitMarket, true);
    return upbit ? { ...pair, upbit } : null;
  });
  coverage.upbitKnown = rows.filter(Boolean).length;
  const winnerRows = rows.filter((row) => row && isJointSurge(row.upbit, row.futures));
  coverage.candleQualified = winnerRows.length;
  const compareActivity = (a, b) => b.upbit.multiple - a.upbit.multiple ||
    b.upbit.quote - a.upbit.quote || a.upbitMarket.localeCompare(b.upbitMarket, "en-US");
  const shortlisted = winnerRows.sort(compareActivity).slice(0, MAX_BOOKS);
  if (!shortlisted.length) return { candidates: [], coverage };

  const traded = await pool(shortlisted, 6, async (row) => {
    const raw = await read(UPBIT, "/v1/trades/ticks", { market: row.upbitMarket, count: "500" }, tradesSlot);
    return previousMinuteShare(raw, row.upbitMarket, closeMs);
  });
  const names = shortlisted.map((row) => row.upbitMarket).sort().join(",");
  const [upbitBooks, futuresBooks] = await Promise.all([
    read(UPBIT, "/v1/orderbook", { markets: names, count: "1" }),
    pool(shortlisted, 6, (row) => read(BINANCE, "/fapi/v1/ticker/bookTicker", { symbol: row.futuresSymbol })),
  ]);
  if (!Array.isArray(upbitBooks)) throw new Error("Upbit order book unavailable");
  const observed = now();
  if (observed - closeMs >= SIGNAL_EXPIRY_MS) return { candidates: [], coverage };
  const byMarket = new Map(upbitBooks.map((item) => [item?.market, item]));
  const checked = shortlisted.flatMap((row, index) => {
    const upBook = upbitBook(byMarket.get(row.upbitMarket), row.upbit, observed);
    if (!upBook) return [];
    coverage.upbitBookQualified++;
    const futureBook = futuresBook(futuresBooks[index], row.futuresSymbol, observed);
    if (!futureBook) return [];
    return [{ ...row, upBook, futureBook, upbitBuyShare1m: traded[index] }];
  });
  checked.sort((a, b) => Number((b.upbitBuyShare1m ?? 0) >= 0.60) -
    Number((a.upbitBuyShare1m ?? 0) >= 0.60) || compareActivity(a, b));
  const candidates = checked.map((row, rank) => ({
    asset: row.asset, upbitMarket: row.upbitMarket, futuresSymbol: row.futuresSymbol,
    closeMs, qualifiedAtMs: observed, expiresAtMs: closeMs + SIGNAL_EXPIRY_MS,
    upbitReturn: row.upbit.return5, futuresReturn: row.futures.return5,
    upbitAsk: row.upBook.ask, futuresAsk: row.futureBook.ask, futuresBid: row.futureBook.bid,
    futuresBookMs: row.futureBook.observed, futuresClose: row.futures.close,
    score: MAX_BOOKS - rank,
    details: {
      upbit: row.upbit, futures: row.futures,
      upbitBook: row.upBook, futuresBook: row.futureBook,
      upbitBtcExcess5: row.upbit.return5 - btc.return5, upbitBuyShare1m: row.upbitBuyShare1m,
    },
  }));
  coverage.qualified = candidates.length;
  return { candidates, coverage };
}
