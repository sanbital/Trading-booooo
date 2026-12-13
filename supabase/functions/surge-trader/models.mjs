const BINANCE = "https://fapi.binance.com";
const UPBIT = "https://api.upbit.com";
const MINUTE_MS = 60_000;
export const FIVE_MINUTES_MS = 5 * MINUTE_MS;
export const SIGNAL_EXPIRY_MS = 80_000;
const UPBIT_HISTORY = 13;
const FUTURES_HISTORY = 66;
const MAX_BOOKS = 6;
const BOOK_AGE_MS = 15_000;
const VENUES = ["upbit", "binance_futures"];
const UPBIT_SYMBOL = /^KRW-[A-Z0-9]{2,20}$/;
const FUTURES_BASE = /^[A-Z0-9]{1,24}$/;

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
const FUTURES_ALIASES = new Map([...ALIASES].map(([market, [, base]]) => [base, market.slice(4)]));

function finite(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function positive(value) {
  const number = finite(value);
  return number > 0 ? number : NaN;
}

export function upbitMarkets(raw) {
  if (!Array.isArray(raw)) throw new Error("Upbit KRW roster unavailable");
  const markets = new Map();
  for (const row of raw) {
    const symbol = row?.market;
    if (!UPBIT_SYMBOL.test(symbol ?? "") || symbol === "KRW-BTC" ||
        row.market_event?.warning || row.market_warning === "CAUTION") continue;
    const ticker = symbol.slice(4);
    const alias = ALIASES.get(symbol);
    const verified = !alias || String(row.english_name ?? "").trim().toLowerCase() === alias[0].toLowerCase();
    const asset = verified ? ticker : "UPBIT_" + ticker;
    markets.set(symbol, { asset, symbol, upbitMarket: symbol });
  }
  return [...markets.values()];
}

export function futuresMarkets(raw) {
  if (!Array.isArray(raw?.symbols)) throw new Error("Binance futures roster unavailable");
  const markets = new Map();
  for (const row of raw.symbols) {
    const base = row?.baseAsset;
    const symbol = row?.symbol;
    if (row?.status !== "TRADING" || row.contractType !== "PERPETUAL" || row.quoteAsset !== "USDT" ||
        row.marginAsset !== "USDT" || row.underlyingType !== "COIN" || !FUTURES_BASE.test(base ?? "") ||
        symbol !== base + "USDT" || base === "BTC") continue;
    const asset = FUTURES_ALIASES.get(base) ?? (ALIASES.has("KRW-" + base) ? "FUTURES_" + base : base);
    markets.set(symbol, { asset, symbol, futuresSymbol: symbol });
  }
  return [...markets.values()];
}

export function futuresFlow(raw, closeMs) {
  if (!Array.isArray(raw) || raw.length !== FUTURES_HISTORY) return null;
  const start = closeMs - FUTURES_HISTORY * MINUTE_MS;
  let quote = 0;
  let baseline = 0;
  let previous = 0;
  let ending = 0;
  let high = 0;
  for (const [index, row] of raw.entries()) {
    const open = start + index * MINUTE_MS;
    if (!Array.isArray(row) || row[0] !== open || row[6] !== open + MINUTE_MS - 1) return null;
    const close = positive(row[4]);
    const amount = finite(row[7]);
    const bought = finite(row[10]);
    if (!(close > 0 && amount >= 0 && bought >= 0 &&
          bought <= amount + Math.max(1e-7, amount * 1e-10))) return null;
    if (index >= FUTURES_HISTORY - 5) {
      const candleHigh = positive(row[2]);
      if (!(candleHigh >= close)) return null;
      quote += amount;
      high = Math.max(high, candleHigh);
    }
    else if (index > 0) baseline += amount;
    if (index === FUTURES_HISTORY - 6) previous = close;
    if (index === FUTURES_HISTORY - 1) ending = close;
  }
  if (!(quote > 0 && baseline > 0 && Number.isFinite(quote + baseline))) return null;
  return { return5: ending / previous - 1, quote, multiple: 12 * quote / baseline,
    close: ending, high, retreat: 1 - ending / high };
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

function isUpbitSurge(flow) {
  return flow.return5 >= 0.025 && flow.quote >= 100_000_000 && flow.multiple >= 3 && flow.retreat <= 0.015;
}

function isFuturesSurge(flow) {
  return flow.return5 >= 0.025 && flow.multiple >= 2.6 && flow.retreat <= 0.015;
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

function futuresBook(raw, symbol, flow, nowMs) {
  if (raw?.symbol !== symbol) return null;
  const book = freshBook({
    observed: finite(raw.time),
    bid: positive(raw.bidPrice), ask: positive(raw.askPrice),
    bidSize: positive(raw.bidQty), askSize: positive(raw.askQty),
  }, nowMs);
  if (!book || book.spread > 0.0025 || (book.ask + book.bid) / 2 < flow.high * 0.985 ||
      book.ask > flow.close * 1.0075) return null;
  return book;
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

/** @param {{venue: "upbit" | "binance_futures", closeMs: number, nowMs?: number, fetcher?: typeof globalThis.fetch}} options */
export async function scanSurges({ venue, closeMs, nowMs = Date.now(), fetcher = globalThis.fetch }) {
  if (!VENUES.includes(venue)) throw new Error("Unsupported surge market");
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

  const isSpot = venue === "upbit";
  const loadUpbit = () => read(UPBIT, "/v1/market/all", { is_details: "true" }).then(upbitMarkets);
  const loadFutures = () => read(BINANCE, "/fapi/v1/exchangeInfo").then(futuresMarkets);
  const roster = await (isSpot ? loadUpbit() : loadFutures());
  if (!roster.length) throw new Error("No orderable local surge markets");
  const coverage = { venue, closeMs, eligible: roster.length, known: 0,
    candleQualified: 0, bookChecked: 0, qualified: 0, linked: 0, expired: false };

  const sampleUpbit = (market, requirePreviousTrade) => read(
    UPBIT, "/v1/candles/minutes/5",
    { market, count: String(UPBIT_HISTORY + 4), to: new Date(closeMs).toISOString().slice(0, 19) + "Z" },
    candlesSlot,
  ).then((raw) => upbitFlow(raw, market, closeMs, requirePreviousTrade));

  if (isSpot) {
    const tickers = await read(UPBIT, "/v1/ticker/all", { quote_currencies: "KRW" }).catch(() => []);
    const totals = new Map((Array.isArray(tickers) ? tickers : [])
      .map((row) => [row?.market, positive(row?.acc_trade_price_24h)]));
    roster.sort((a, b) => (totals.get(b.symbol) || 0) - (totals.get(a.symbol) || 0)
      || a.symbol.localeCompare(b.symbol, "en-US"));
  }
  const rows = await pool(roster, isSpot ? 8 : 20, async (market) => {
    const flow = isSpot ? await sampleUpbit(market.symbol, true)
      : futuresFlow(await read(BINANCE, "/fapi/v1/klines", {
        symbol: market.symbol, interval: "1m", limit: String(FUTURES_HISTORY), endTime: String(closeMs - 1),
      }), closeMs);
    return flow ? { ...market, flow } : null;
  });
  coverage.known = rows.filter(Boolean).length;
  if (!coverage.known) throw new Error("Confirmed local surge candles unavailable");
  const predicate = isSpot ? isUpbitSurge : isFuturesSurge;
  const winnerRows = rows.filter((row) => row && predicate(row.flow));
  coverage.candleQualified = winnerRows.length;
  const compareActivity = (a, b) => b.flow.multiple - a.flow.multiple ||
    b.flow.quote - a.flow.quote || a.symbol.localeCompare(b.symbol, "en-US");
  const shortlisted = winnerRows.sort(compareActivity).slice(0, MAX_BOOKS);
  coverage.expired = now() - closeMs >= SIGNAL_EXPIRY_MS;
  if (!shortlisted.length || coverage.expired) return { candidates: [], coverage };

  // Listing metadata is optional. No candles or books on the other venue are used.
  let alternateListing = new Map();
  void (isSpot ? loadFutures() : loadUpbit()).then((markets) => {
    alternateListing = new Map(markets.map((market) => [market.asset, market]));
  }).catch(() => {});
  let books;
  let traded = [];
  if (isSpot) {
    traded = await pool(shortlisted, 6, async (row) => {
      const raw = await read(UPBIT, "/v1/trades/ticks", { market: row.symbol, count: "500" }, tradesSlot)
        .catch(() => null);
      return previousMinuteShare(raw, row.symbol, closeMs);
    });
    const names = shortlisted.map((row) => row.symbol).sort().join(",");
    const upbitBooks = await read(UPBIT, "/v1/orderbook", { markets: names, count: "1" });
    if (!Array.isArray(upbitBooks)) throw new Error("Upbit order book unavailable");
    books = new Map(upbitBooks.map((item) => [item?.market, item]));
  } else {
    const futuresBooks = await pool(shortlisted, 6,
      (row) => read(BINANCE, "/fapi/v1/ticker/bookTicker", { symbol: row.symbol }));
    books = new Map(futuresBooks.filter(Boolean).map((item) => [item.symbol, item]));
  }
  coverage.bookChecked = books.size;
  const observed = now();
  coverage.expired = observed - closeMs >= SIGNAL_EXPIRY_MS;
  if (coverage.expired) return { candidates: [], coverage };
  const checked = shortlisted.flatMap((row, index) => {
    const data = books.get(row.symbol);
    const book = isSpot ? upbitBook(data, row.flow, observed) : futuresBook(data, row.symbol, row.flow, observed);
    return book ? [{ ...row, book, upbitBuyShare1m: traded[index] ?? null }] : [];
  });
  checked.sort((a, b) => Number((b.upbitBuyShare1m ?? 0) >= 0.60) -
    Number((a.upbitBuyShare1m ?? 0) >= 0.60) || compareActivity(a, b));
  const candidates = checked.map((row, rank) => {
    const alternative = alternateListing.get(row.asset);
    if (alternative) coverage.linked++;
    return {
      asset: row.asset, venue, symbol: row.symbol, kind: "INDEPENDENT_SURGE",
      upbitMarket: row.upbitMarket ?? alternative?.upbitMarket,
      futuresSymbol: row.futuresSymbol ?? alternative?.futuresSymbol,
      closeMs, qualifiedAtMs: observed, expiresAtMs: closeMs + SIGNAL_EXPIRY_MS,
      referenceAsk: row.book.ask, referenceBid: row.book.bid, score: MAX_BOOKS - rank,
      details: { flow: row.flow, book: row.book, upbitBuyShare1m: row.upbitBuyShare1m },
    };
  });
  coverage.qualified = candidates.length;
  return { candidates, coverage };
}
