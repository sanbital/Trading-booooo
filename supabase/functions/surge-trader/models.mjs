import { entryBookRejection } from "./risk.mjs";
import { classifyPriceStructure } from "./structure.mjs";

const BINANCE = "https://fapi.binance.com";
const UPBIT = "https://api.upbit.com";
const MINUTE_MS = 60_000;
export const FIVE_MINUTES_MS = 5 * MINUTE_MS;
export const SIGNAL_EXPIRY_MS = 80_000;
const UPBIT_HISTORY = 13;
const FUTURES_HISTORY = 66;
const STRUCTURE_HISTORY = 12 * 12 + 1;
const MAX_BOOKS = 6;
const BOOK_AGE_MS = 15_000;
const PRESSURE_WINDOW_MS = 3 * MINUTE_MS;
const BUY_SHARE_MINIMUM = 0.50;
const TRADE_PAGE_SIZE = 500;
const BOOK_FETCH_RESERVE_MS = 6_000;
const UTC_DAY_MS = 86_400_000;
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
  let breakoutLevel = 0;
  let turnover3m = 0;
  let buyerQuote3m = 0;
  let buyShare1m = null;
  for (const [index, row] of raw.entries()) {
    const open = start + index * MINUTE_MS;
    if (!Array.isArray(row) || row[0] !== open || row[6] !== open + MINUTE_MS - 1) return null;
    const close = positive(row[4]);
    const candleHigh = positive(row[2]);
    const amount = finite(row[7]);
    const bought = finite(row[10]);
    if (!(close > 0 && candleHigh >= close && amount >= 0 && bought >= 0 &&
          bought <= amount + Math.max(1e-7, amount * 1e-10))) return null;
    if (index >= FUTURES_HISTORY - 5) {
      quote += amount;
      high = Math.max(high, candleHigh);
    } else if (index > 0) {
      baseline += amount;
      breakoutLevel = Math.max(breakoutLevel, candleHigh);
    }
    if (index >= FUTURES_HISTORY - 3) {
      turnover3m += amount;
      buyerQuote3m += Math.min(bought, amount);
    }
    if (index === FUTURES_HISTORY - 6) previous = close;
    if (index === FUTURES_HISTORY - 1) {
      ending = close;
      buyShare1m = amount > 0 ? Math.min(bought, amount) / amount : null;
    }
  }
  if (!(quote > 0 && baseline > 0 && Number.isFinite(quote + baseline))) return null;
  return { return5: ending / previous - 1, quote, multiple: 12 * quote / baseline,
    close: ending, high, breakoutLevel, retreat: 1 - ending / high,
    buyShare3m: turnover3m > 0 ? buyerQuote3m / turnover3m : null, buyShare1m };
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
  let breakoutLevel = 0;
  for (let clock = start; clock < closeMs - FIVE_MINUTES_MS; clock += FIVE_MINUTES_MS) {
    const bar = bars.get(clock);
    if (!bar) continue;
    baseline += bar.quote;
    breakoutLevel = Math.max(breakoutLevel, bar.high);
  }
  if (!(baseline > 0 && Number.isFinite(last.quote + baseline))) return null;
  return {
    return5: last.close / prior.close - 1,
    quote: last.quote,
    multiple: 12 * last.quote / baseline,
    retreat: 1 - last.close / last.high,
    close: last.close,
    high: last.high,
    breakoutLevel,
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
  if (!book || entryBookRejection("upbit", book, flow)) return null;
  return book;
}

function futuresBook(raw, symbol, flow, nowMs) {
  if (raw?.symbol !== symbol) return null;
  const book = freshBook({
    observed: finite(raw.time),
    bid: positive(raw.bidPrice), ask: positive(raw.askPrice),
    bidSize: positive(raw.bidQty), askSize: positive(raw.askQty),
  }, nowMs);
  if (!book || entryBookRejection("binance_futures", book, flow)) return null;
  return book;
}

function parseUpbitTradePage(body) {
  // Upbit sequential IDs are int64, and recent IDs exceed Number.MAX_SAFE_INTEGER.
  const lossless = body.replace(/("sequential_id"\s*:\s*)([0-9]+)(?=\s*[,}])/g, '$1"$2"');
  return JSON.parse(lossless);
}

function structureHistory(raw, venue, symbol, signalOpenMs) {
  if (!Array.isArray(raw)) return null;
  const from = signalOpenMs - STRUCTURE_HISTORY * FIVE_MINUTES_MS;
  const bars = new Map();
  for (const row of raw) {
    const spot = venue === "upbit";
    const timestamp = row?.candle_date_time_utc;
    if (spot && (row?.market !== symbol || row.unit !== 5 || typeof timestamp !== "string")) return null;
    const openMs = spot
      ? Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(timestamp) ? timestamp : timestamp + "Z")
      : row?.[0];
    if (!Number.isSafeInteger(openMs) || openMs % FIVE_MINUTES_MS ||
      (!spot && row?.[6] !== openMs + FIVE_MINUTES_MS - 1)) return null;
    if (openMs >= signalOpenMs) continue;
    const high = positive(spot ? row.high_price : row[2]);
    const low = positive(spot ? row.low_price : row[3]);
    const close = positive(spot ? row.trade_price : row[4]);
    if (!(low <= close && close <= high) || bars.has(openMs)) return null;
    bars.set(openMs, { openMs, high, low, close });
  }
  if (!bars.has(signalOpenMs - FIVE_MINUTES_MS) || ![...bars.keys()].some((openMs) => openMs <= from)) return null;
  const history = [...bars.values()].filter(({ openMs }) => openMs >= from).sort((a, b) => a.openMs - b.openMs);
  return history.length >= 12 && (venue === "upbit" || history.length === STRUCTURE_HISTORY) ? history : null;
}

async function upbitBuyPressure(market, cutoff, dayOffset, readPage) {
  const left = cutoff - PRESSURE_WINDOW_MS;
  const seen = new Map();
  let cursor;
  let previous = Infinity;
  let completeEnd = dayOffset === 1 && cutoff % UTC_DAY_MS === 0;
  let bought = 0;
  let turnover = 0;
  let lastMinuteBought = 0;
  let lastMinuteTurnover = 0;
  for (;;) {
    const page = await readPage(cursor);
    if (!Array.isArray(page) || page.length === 0 || page.length > TRADE_PAGE_SIZE) return null;
    for (const row of page) {
      const id = row?.sequential_id;
      const timestamp = finite(row?.timestamp);
      const price = positive(row?.trade_price);
      const volume = positive(row?.trade_volume);
      const quote = price * volume;
      if (row?.market !== market || !["BID", "ASK"].includes(row.ask_bid) ||
          typeof id !== "string" || !/^[0-9]{1,19}$/.test(id) ||
          !Number.isSafeInteger(timestamp) || timestamp > previous || !Number.isFinite(quote)) return null;
      previous = timestamp;
      const old = seen.get(id);
      if (old) {
        if (old.timestamp !== timestamp || old.price !== price || old.volume !== volume || old.side !== row.ask_bid) return null;
        continue;
      }
      seen.set(id, { timestamp, price, volume, side: row.ask_bid });
      if (timestamp >= cutoff) {
        completeEnd = true;
        continue;
      }
      if (timestamp < left) continue;
      turnover += quote;
      if (row.ask_bid === "BID") bought += quote;
      if (timestamp >= cutoff - MINUTE_MS) {
        lastMinuteTurnover += quote;
        if (row.ask_bid === "BID") lastMinuteBought += quote;
      }
    }
    if (!completeEnd) return null;
    if (previous < left) {
      return turnover > 0 && Number.isFinite(turnover)
        ? { buyShare3m: bought / turnover, buyShare1m: lastMinuteTurnover > 0 ? lastMinuteBought / lastMinuteTurnover : null }
        : null;
    }
    if (page.length < TRADE_PAGE_SIZE) return null;
    const next = page.at(-1).sequential_id;
    if (next === cursor) return null;
    cursor = next;
  }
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

  async function read(host, path, params = {}, gate = null, deadline = closeMs + SIGNAL_EXPIRY_MS) {
    if (gate) await gate();
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error("Signal expired while collecting market data");
    const url = new URL(path, host);
    url.search = new URLSearchParams(params);
    const response = await fetcher(url.toString(), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(Math.max(1, Math.min(remaining, 4500))),
    });
    if (!response.ok) throw new MarketHttpError(url.hostname, response.status);
    return path === "/v1/trades/ticks" ? parseUpbitTradePage(await response.text()) : await response.json();
  }

  const isSpot = venue === "upbit";
  const loadUpbit = () => read(UPBIT, "/v1/market/all", { is_details: "true" }).then(upbitMarkets);
  const loadFutures = () => read(BINANCE, "/fapi/v1/exchangeInfo").then(futuresMarkets);
  const roster = await (isSpot ? loadUpbit() : loadFutures());
  if (!roster.length) throw new Error("No orderable local surge markets");
  const coverage = { venue, closeMs, eligible: roster.length, known: 0,
    candleQualified: 0, buyPressureChecked: 0, buyPressureQualified: 0,
    buyPressureRejected: { belowMajority: 0, missingEvidence: 0 },
    breakoutRejected: 0, structureChecked: 0, structureSkips: [], bookChecked: 0, qualified: 0, linked: 0, expired: false };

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
  coverage.expired = now() - closeMs >= SIGNAL_EXPIRY_MS;
  if (!winnerRows.length || coverage.expired) return { candidates: [], coverage };
  winnerRows.sort(compareActivity);

  // Listing metadata is optional. No candles or books on the other venue are used.
  let alternateListing = new Map();
  void (isSpot ? loadFutures() : loadUpbit()).then((markets) => {
    alternateListing = new Map(markets.map((market) => [market.asset, market]));
  }).catch(() => {});

  function screenPressure(row, pressure) {
    coverage.buyPressureChecked++;
    if (!Number.isFinite(pressure?.buyShare3m)) {
      coverage.buyPressureRejected.missingEvidence++;
      return [];
    }
    if (pressure.buyShare3m < BUY_SHARE_MINIMUM) {
      coverage.buyPressureRejected.belowMajority++;
      return [];
    }
    coverage.buyPressureQualified++;
    if (row.flow.close <= row.flow.breakoutLevel) {
      coverage.breakoutRejected++;
      return [];
    }
    return [{ ...row, buyShare3m: pressure.buyShare3m, buyShare1m: pressure.buyShare1m }];
  }

  let pressureQualified = [];
  if (isSpot) {
    const tradeDeadline = closeMs + SIGNAL_EXPIRY_MS - BOOK_FETCH_RESERVE_MS;
    const dayOffset = Math.floor(now() / UTC_DAY_MS) - Math.floor((closeMs - 1) / UTC_DAY_MS);
    for (let offset = 0; offset < winnerRows.length && pressureQualified.length < MAX_BOOKS &&
      now() < tradeDeadline; offset += MAX_BOOKS) {
      const group = winnerRows.slice(offset, offset + MAX_BOOKS);
      const pressures = await pool(group, MAX_BOOKS, (row) => upbitBuyPressure(row.symbol, closeMs, dayOffset, (cursor) => read(
        UPBIT, "/v1/trades/ticks", {
          market: row.symbol, count: String(TRADE_PAGE_SIZE),
          ...(dayOffset === 1 ? { days_ago: "1" } : {}),
          ...(cursor == null ? {} : { cursor }),
        }, tradesSlot, tradeDeadline,
      )).catch(() => null));
      pressureQualified.push(...group.flatMap((row, index) => screenPressure(row, pressures[index])));
    }
  } else {
    pressureQualified = winnerRows.flatMap((row) => screenPressure(row, row.flow));
  }
  const potential = pressureQualified.slice(0, MAX_BOOKS);
  const signalOpenMs = closeMs - FIVE_MINUTES_MS;
  const structures = await pool(potential, MAX_BOOKS, async (row) => {
    const raw = isSpot
      ? await read(UPBIT, "/v1/candles/minutes/5", {
        market: row.symbol, count: String(STRUCTURE_HISTORY + 4), to: new Date(signalOpenMs).toISOString(),
      }, candlesSlot)
      : await read(BINANCE, "/fapi/v1/klines", {
        symbol: row.symbol, interval: "5m", limit: String(STRUCTURE_HISTORY), endTime: String(signalOpenMs - 1),
      });
    const history = structureHistory(raw, venue, row.symbol, signalOpenMs);
    if (!history) return null;
    const contextBars = history.filter(({ openMs }) => openMs >= signalOpenMs - (STRUCTURE_HISTORY - 1) * FIVE_MINUTES_MS);
    const context = classifyPriceStructure(contextBars, row.flow.close);
    const recent = history.filter(({ openMs }) => openMs >= signalOpenMs - 49 * FIVE_MINUTES_MS);
    const priorSurge = recent.findLast((bar, index) => index > 0 && bar.close / recent[index - 1].close >= 1.025);
    const peak = contextBars.reduce((highest, bar) => bar.high >= highest.high ? bar : highest);
    const lowSincePeak = contextBars.reduce((low, bar) => bar.openMs > peak.openMs ? Math.min(low, bar.low) : low, peak.high);
    return { ...context, priorSurgeAtMs: priorSurge ? priorSurge.openMs + FIVE_MINUTES_MS : null,
      high12h: peak.high, lowSincePeak };
  });
  const shortlisted = potential.flatMap((row, index) => {
    const structure = structures[index];
    if (!structure) {
      coverage.structureSkips.push({ symbol: row.symbol, reason: "STRUCTURE_UNVERIFIED" });
      return [];
    }
    coverage.structureChecked++;
    if (structure.pattern === "LOWER_HIGH_BOUNCE" || structure.pattern === "CONFIRMED_HEAD_AND_SHOULDERS") {
      coverage.structureSkips.push({ symbol: row.symbol, reason: structure.pattern });
      return [];
    }
    if (structure.priorSurgeAtMs !== null) {
      coverage.structureSkips.push({ symbol: row.symbol, reason: "PRIOR_FOUR_HOUR_SURGE", atMs: structure.priorSurgeAtMs });
      return [];
    }
    return [{ ...row, structure }];
  });
  coverage.expired = now() - closeMs >= SIGNAL_EXPIRY_MS;
  if (!shortlisted.length || coverage.expired) return { candidates: [], coverage };

  let books;
  if (isSpot) {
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
  const checked = shortlisted.flatMap((row) => {
    const data = books.get(row.symbol);
    const book = isSpot ? upbitBook(data, row.flow, observed) : futuresBook(data, row.symbol, row.flow, observed);
    return book ? [{ ...row, book }] : [];
  });
  checked.sort((a, b) => (isSpot ? Number((b.buyShare1m ?? 0) >= 0.60) -
    Number((a.buyShare1m ?? 0) >= 0.60) : 0) || compareActivity(a, b));
  const candidates = checked.map((row, rank) => {
    const alternative = alternateListing.get(row.asset);
    if (alternative) coverage.linked++;
    return {
      asset: row.asset, venue, symbol: row.symbol, kind: "INDEPENDENT_SURGE",
      upbitMarket: row.upbitMarket ?? alternative?.upbitMarket,
      futuresSymbol: row.futuresSymbol ?? alternative?.futuresSymbol,
      closeMs, qualifiedAtMs: observed, expiresAtMs: closeMs + SIGNAL_EXPIRY_MS,
      referenceAsk: row.book.ask, referenceBid: row.book.bid, score: MAX_BOOKS - rank,
      details: { flow: row.flow, book: row.book, structure: row.structure, buyShare3m: row.buyShare3m,
        buyShare1m: row.buyShare1m, upbitBuyShare1m: isSpot ? row.buyShare1m : null },
    };
  });
  coverage.qualified = candidates.length;
  return { candidates, coverage };
}
