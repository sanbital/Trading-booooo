import { FIVE_MINUTES_MS } from "./models.mjs";

const encoder = new TextEncoder();
export const STRATEGY = "JOINT_SURGE_V1";
export const GATEWAY_BUILD = "2026-12-13-joint-surge-v1";
export const GATEWAY_ENGINE = "8.0.3-P10-REGIME-ROUTER-V3-SAFE-EXIT";
const terminalStatuses = new Set(["FILLED", "CANCELED", "PARTIALLY_FILLED_CANCELED"]);
const gatewayStatuses = new Set([...terminalStatuses, "OPEN", "PARTIALLY_FILLED", "UNKNOWN"]);
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function fail(code) {
  return Object.assign(new Error(code), { code });
}

function valueOrThrow(raw, label, allowZero = false) {
  const number = Number(raw);
  if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean"
    || !Number.isFinite(number) || (allowZero ? number < 0 : number <= 0)) {
    throw fail(label);
  }
  return number;
}

function marketCode(venue, symbol) {
  const rule = venue === "upbit" ? /^KRW-[A-Z0-9]{1,24}$/ : /^[\p{L}\p{N}]{1,24}USDT$/u;
  if (!["upbit", "binance_futures"].includes(venue) || typeof symbol !== "string" || !rule.test(symbol)) {
    throw fail("INVALID_SURGE_MARKET");
  }
  return symbol;
}

function validTradeTime(timestamp) {
  return Number.isSafeInteger(timestamp) && timestamp >= 0;
}

function nativeTradeQuote(rawPrice, rawQuantity) {
  if (!["number", "string"].includes(typeof rawPrice) || !["number", "string"].includes(typeof rawQuantity)) return null;
  const price = Number(rawPrice);
  const quantity = Number(rawQuantity);
  const quote = price * quantity;
  return price > 0 && quantity > 0 && quote > 0 && Number.isFinite(quote) ? quote : null;
}

function validUpbitTradeId(id) {
  return typeof id === "string" && /^[1-9][0-9]{0,18}$/.test(id) &&
    (id.length < 19 || id <= "9223372036854775807");
}

function orderIdentifier(clientId) {
  // Use the shared bot-order prefix while separating this strategy's identifiers.
  if (typeof clientId !== "string" || !/^tb-surge-[A-Za-z0-9_-]{1,27}$/.test(clientId)) {
    throw fail("INVALID_SURGE_ORDER_IDENTIFIER");
  }
  return clientId;
}

function safePreSend(code) {
  return Object.assign(fail(code), { exchangeSubmissionAttempted: false, submissionPhase: "PRE_SEND" });
}

function normalizedOrder(result, symbol, clientId, outer = null) {
  if (!gatewayStatuses.has(result?.status) || result.market !== symbol
    || (result.client_order_id != null && result.client_order_id !== clientId)) {
    throw fail("INVALID_GATEWAY_ORDER_RESPONSE");
  }
  const filledQty = valueOrThrow(result.executed_volume, "INVALID_GATEWAY_FILL_QUANTITY", true);
  const averagePrice = Number(result.average_price);
  const orderId = result.exchange_order_id == null ? null : String(result.exchange_order_id);
  const needsReview = result.reconciliation_pending === true || outer?.reconciliation_pending === true;
  return {
    status: result.status,
    filledQty,
    averagePrice: filledQty > 0 && Number.isFinite(averagePrice) && averagePrice > 0 ? averagePrice : null,
    orderId,
    terminal: !needsReview && terminalStatuses.has(result.status),
    ...(needsReview ? { reconciliationPending: true } : {}),
  };
}

/** @param {{leaseToken?: string, bindOrder?: (command: Record<string, unknown>) => Promise<boolean>}} options */
export function createVenue(env, fetcher = fetch, { leaseToken, bindOrder } = {}) {
  const secrets = new Map();
  const read = (name) => String((typeof env === "function" ? env(name) : env?.get?.(name) ?? env?.[name]) ?? "").trim();
  const connection = (venue) => {
    if (venue === "upbit") return [read("ORDER_GATEWAY_URL"), read("GATEWAY_SHARED_SECRET")];
    if (venue === "binance_futures") {
      return [
        read("BINANCE_FUTURES_ORDER_GATEWAY_URL") || read("BINANCE_ORDER_GATEWAY_URL") || read("ORDER_GATEWAY_URL"),
        read("BINANCE_FUTURES_GATEWAY_SHARED_SECRET") || read("BINANCE_GATEWAY_SHARED_SECRET") || read("GATEWAY_SHARED_SECRET"),
      ];
    }
    throw fail("INVALID_SURGE_VENUE");
  };

  function gatewayAddress(venue) {
    const [base, secret] = connection(venue);
    if (!base || secret.length < 32) throw fail("SURGE_GATEWAY_UNAVAILABLE");
    const url = new URL(base);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
      || (url.pathname !== "" && url.pathname !== "/")) throw fail("INVALID_SURGE_GATEWAY_URL");
    return { url, secret };
  }

  async function sendGatewayCommand(command) {
    const { action, exchange: venue } = command;
    const { url, secret } = gatewayAddress(venue);
    const body = JSON.stringify(command);
    const timestamp = String(Date.now());
    const nonce = crypto.randomUUID();
    if (!secrets.has(venue)) {
      secrets.set(venue, crypto.subtle.importKey("raw", encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" }, false, ["sign"]));
    }
    const signature = [...new Uint8Array(await crypto.subtle.sign(
      "HMAC", await secrets.get(venue), encoder.encode(`${timestamp}\n${nonce}\n${body}`),
    ))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const response = await fetcher(new URL("/v1/command", url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gateway-ts": timestamp,
        "x-gateway-nonce": nonce,
        "x-gateway-signature": signature,
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(action === "create_order" ? 20_000 : 12_000),
    });
    let payloadResult;
    try {
      payloadResult = await response.json();
    } catch {
      throw fail("SURGE_GATEWAY_INVALID_RESPONSE");
    }
    if (!response.ok || payloadResult?.ok !== true || !("result" in payloadResult)) {
      throw Object.assign(fail(String(payloadResult?.code ?? "SURGE_GATEWAY_COMMAND_FAILED")), {
        status: response.status,
        submissionPhase: payloadResult?.submissionPhase ?? null,
        exchangeSubmissionAttempted: payloadResult?.exchangeSubmissionAttempted ?? null,
      });
    }
    return payloadResult.result;
  }

  function gateway(venue, action, payload = {}) {
    return sendGatewayCommand({ ...payload, action, exchange: venue });
  }

  async function gatewayHealth(venue) {
    const { url } = gatewayAddress(venue);
    const response = await fetcher(new URL("/health", url), {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(5000),
    });
    const value = await response.json();
    if (!response.ok || value?.ok !== true || value?.build !== GATEWAY_BUILD ||
        value.surge_order_gateway?.strategy !== STRATEGY ||
        !Array.isArray(value.accepted_engine_versions) || !value.accepted_engine_versions.includes(GATEWAY_ENGINE) ||
        value.keys_configured?.[venue] !== true) throw fail("SURGE_GATEWAY_BUILD_OR_KEY_UNVERIFIED");
    return { writesEnabled: value.surge_order_gateway.enabled === true };
  }

  async function openOrderCounts(venue, now = Date.now) {
    const futures = venue === "binance_futures";
    const result = await gateway(venue, futures ? "v18_open_orders" : "open_orders", futures ? { force_rest: true } : {});
    if (!futures) {
      if (!Array.isArray(result)) throw fail("SURGE_UPBIT_ORDERS_UNVERIFIED");
      return { ordinary: result.length, conditional: 0 };
    }
    const age = now() - Number(result?.observed_at_ms);
    if (result?.complete !== true || !Array.isArray(result.orders) || !Array.isArray(result.algos) ||
        !Number.isFinite(age) || age < -1000 || age > 15_000) throw fail("SURGE_FUTURES_ORDERS_UNVERIFIED");
    return { ordinary: result.orders.length, conditional: result.algos.length };
  }

  async function testOrderContract(venue) {
    const result = await gateway(venue, "surge_order_test", { strategy: STRATEGY });
    const symbol = venue === "upbit" ? "KRW-BTC" : "BTCUSDT";
    if (result?.venue !== venue || result.market !== symbol || result.tested !== true || result.submitted !== false) {
      throw fail("SURGE_ORDER_TEST_UNVERIFIED");
    }
  }

  return {
    gatewayHealth,
    openOrderCounts,
    testOrderContract,
    async portfolio(venue) {
      const futures = venue === "binance_futures";
      const result = await gateway(venue, futures ? "p10_portfolio" : "portfolio", futures ? { force_rest: true } : {});
      const expectedQuote = venue === "upbit" ? "KRW" : "USDT";
      if (result?.exchange !== venue || result?.quote_currency !== expectedQuote
        || !Array.isArray(result.accounts)
        || (futures && (!Array.isArray(result.positions) || result.positions_complete !== true))) {
        throw fail("SURGE_PORTFOLIO_UNVERIFIED");
      }
      const assets = result.accounts.map((row) => ({
        currency: row.currency,
        available: valueOrThrow(row.balance, "INVALID_SURGE_ASSET_BALANCE", true),
        locked: valueOrThrow(row.locked, "INVALID_SURGE_ASSET_LOCK", true),
      }));
      const positions = venue === "upbit"
        ? assets.filter(({ currency, available, locked }) => currency !== "KRW" && available + locked > 0)
          .map(({ currency, available, locked }) => ({
            symbol: `KRW-${currency}`, side: "LONG", quantity: available + locked, available,
          }))
        : result.positions.map((row) => ({
          symbol: marketCode(venue, row.market), side: row.side,
          quantity: valueOrThrow(row.quantity, "INVALID_SURGE_POSITION_QUANTITY"),
        }));
      return {
        equity: valueOrThrow(result.total_equity_quote, "INVALID_SURGE_EQUITY", true),
        available: valueOrThrow(result.available_quote, "INVALID_SURGE_AVAILABLE", true),
        assets, positions, activeSymbols: [...new Set(positions.map((row) => row.symbol))],
        observation: result.observation ?? null,
      };
    },

    async market({ venue, symbol }) {
      const market = marketCode(venue, symbol);
      const [quote, info] = await Promise.all([
        gateway(venue, "quote", { market }),
        venue === "binance_futures" ? gateway(venue, "symbol_info", { market }) : null,
      ]);
      if (quote?.exchange !== venue || quote?.market !== market || !quote.asks?.length || !quote.bids?.length
        || (venue === "binance_futures" && (info?.symbol !== market || info.quote_asset !== "USDT"))) {
        throw fail("SURGE_ORDERBOOK_UNVERIFIED");
      }
      const ask = valueOrThrow(quote.best_ask, "INVALID_SURGE_ASK");
      const bid = valueOrThrow(quote.best_bid, "INVALID_SURGE_BID");
      if (bid >= ask) throw fail("INVALID_SURGE_SPREAD");
      const bestOffer = quote.asks[0];
      const offerSize = Number(bestOffer?.price) === ask && bestOffer?.size != null ? Number(bestOffer.size) : NaN;
      const askSize = Number.isFinite(offerSize) && offerSize >= 0 ? offerSize : null;
      const timestamp = valueOrThrow(quote.timing?.book_captured_at_ms ?? quote.timing?.received_at_ms,
        "SURGE_QUOTE_TIMESTAMP_UNVERIFIED");
      return {
        ask, bid, askSize, price: valueOrThrow(quote.current, "INVALID_SURGE_QUOTE"), timestamp, observedAtMs: timestamp,
        timestampSource: quote.timing.book_captured_at_ms == null ? "GATEWAY_RECEIPT" : "VENUE_BOOK",
        quantityStep: info ? valueOrThrow(info.quantity_step, "INVALID_SURGE_LOT_STEP") : 1e-8,
        minQuantity: info ? valueOrThrow(info.min_quantity, "INVALID_SURGE_MIN_QUANTITY") : 1e-8,
        minNotional: info ? valueOrThrow(info.min_notional, "INVALID_SURGE_MIN_NOTIONAL") : 5_000,
      };
    },

    async entryBuyShare({ venue, symbol, fromMs, toMs }) {
      const market = marketCode(venue, symbol);
      if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 ||
          toMs <= fromMs || toMs - fromMs > 10_000) return null;

      const spot = venue === "upbit";
      const url = new URL(spot ? "https://api.upbit.com/v1/trades/ticks" : "https://fapi.binance.com/fapi/v1/aggTrades");
      const signal = AbortSignal.timeout(2500);
      async function readPage() {
        const response = await fetcher(url, { redirect: "error", signal });
        if (!response.ok) throw fail("ENTRY_TRADE_TAPE_UNAVAILABLE");
        const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
        if (type !== "application/json") throw fail("ENTRY_TRADE_TAPE_INVALID");
        try {
          const body = await response.text();
          // Keep Upbit's int64 cursor exact before JSON converts unquoted integers.
          return JSON.parse(spot ? body.replace(/("sequential_id"\s*:\s*)([0-9]+)(?=\s*[,}])/g, '$1"$2"') : body);
        } catch {
          throw fail("ENTRY_TRADE_TAPE_INVALID");
        }
      }

      let earlierTrade = false;
      let laterTrade = false;
      let turnover = 0;
      let bought = 0;
      function addTrade(timestamp, quote, buy) {
        if (timestamp < fromMs) {
          earlierTrade = true;
        } else if (timestamp >= toMs) {
          laterTrade = true;
        } else {
          turnover += quote;
          if (buy) bought += quote;
        }
      }

      if (spot) {
        const limit = 500;
        const seen = new Map();
        let cursor;
        let lastTimestamp = Infinity;
        url.searchParams.set("market", market);
        url.searchParams.set("count", String(limit));
        for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
          if (cursor !== undefined) url.searchParams.set("cursor", cursor);
          const page = await readPage();
          if (!Array.isArray(page) || page.length === 0 || page.length > limit) return null;
          for (const row of page) {
            const { sequential_id: id, timestamp, trade_price: price, trade_volume: quantity, ask_bid: side } = row ?? {};
            const quote = nativeTradeQuote(price, quantity);
            if (row?.market !== market || !validUpbitTradeId(id) || !validTradeTime(timestamp) ||
                timestamp > lastTimestamp || !["BID", "ASK"].includes(side) || quote === null) return null;
            lastTimestamp = timestamp;
            const previous = seen.get(id);
            if (previous) {
              if (previous.timestamp !== timestamp || previous.price !== price ||
                  previous.quantity !== quantity || previous.side !== side) return null;
              continue;
            }
            seen.set(id, { timestamp, price, quantity, side });
            addTrade(timestamp, quote, side === "BID");
          }
          if (earlierTrade) break;
          const next = page.at(-1).sequential_id;
          if (!laterTrade || page.length < limit || cursor === next) return null;
          cursor = next;
        }
      } else {
        const limit = 1000;
        url.searchParams.set("symbol", market);
        url.searchParams.set("limit", String(limit));
        const page = await readPage();
        if (!Array.isArray(page) || page.length === 0 || page.length > limit) return null;
        let lastId = -1;
        for (const row of page) {
          const { a: id, T: timestamp, p: price, q: quantity, m: buyerMaker } = row ?? {};
          const quote = nativeTradeQuote(price, quantity);
          if (!Number.isSafeInteger(id) || id <= lastId || !validTradeTime(timestamp) ||
              typeof buyerMaker !== "boolean" || quote === null) return null;
          lastId = id;
          addTrade(timestamp, quote, !buyerMaker);
        }
      }

      // Both sides of the fixed cutoff must be present to rule out a truncated or delayed tape.
      return !signal.aborted && earlierTrade && laterTrade && turnover > 0 && Number.isFinite(turnover)
        ? bought / turnover : null;
    },

    async closedFiveMinutePrice({ venue, symbol, closeMs }) {
      const market = marketCode(venue, symbol);
      const spot = venue === "upbit";
      const url = new URL(spot ? "https://api.upbit.com/v1/candles/minutes/5" : "https://fapi.binance.com/fapi/v1/klines");
      url.search = new URLSearchParams(spot
        ? { market, count: "1", to: new Date(closeMs).toISOString() }
        : { symbol: market, interval: "5m", limit: "1", endTime: String(closeMs - 1) });
      const response = await fetcher(url, { signal: AbortSignal.timeout(2500) });
      if (!response.ok) throw fail("EXIT_CANDLE_UNAVAILABLE");
      const rows = await response.json();
      const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
      const start = closeMs - FIVE_MINUTES_MS;
      if (spot) {
        const timestamp = row?.candle_date_time_utc;
        if (row?.market !== market || row?.unit !== 5 || typeof timestamp !== "string") return null;
        const opened = Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(timestamp) ? timestamp : timestamp + "Z");
        if (opened !== start) return null;
        return valueOrThrow(row.trade_price, "INVALID_EXIT_CANDLE_CLOSE");
      }
      if (!Array.isArray(row) || row[0] !== start || row[6] !== closeMs - 1) return null;
      return valueOrThrow(row[4], "INVALID_EXIT_CANDLE_CLOSE");
    },

    async order({ venue, symbol, side, quantity, clientId, referencePrice, confirmCurrent }) {
      if (typeof leaseToken !== "string" || !UUID.test(leaseToken) || typeof bindOrder !== "function") {
        throw safePreSend("SURGE_ORDER_LEASE_REQUIRED");
      }
      const market = marketCode(venue, symbol);
      const identifier = orderIdentifier(clientId);
      if (!["BUY", "SELL"].includes(side)) throw safePreSend("INVALID_SURGE_ORDER_SIDE");
      const size = valueOrThrow(quantity, "INVALID_SURGE_ORDER_QUANTITY");
      const buy = side === "BUY";
      const futures = venue === "binance_futures";
      const order = {
        market, identifier, side, quantity: size, type: buy ? "LIMIT" : "MARKET",
        ...(buy ? { price: valueOrThrow(referencePrice, "INVALID_SURGE_ENTRY_LIMIT"), time_in_force: "IOC" } : {}),
        ...(futures ? { position_side: "LONG", position_effect: buy ? "OPEN" : "CLOSE" } : {}),
      };
      const command = {
        action: "create_order", exchange: venue, strategy: STRATEGY, engine_version: GATEWAY_ENGINE,
        lease_token: leaseToken, order, ...(futures && buy ? { leverage: 3 } : {}),
      };
      try {
        if (await bindOrder(command) !== true) throw safePreSend("SURGE_ORDER_BIND_REJECTED");
      } catch (error) {
        if (error?.code === "SURGE_ORDER_BIND_REJECTED") throw error;
        // No gateway HTTP was issued even if the RPC response itself is ambiguous.
        throw safePreSend("SURGE_ORDER_BIND_UNCONFIRMED");
      }
      if (typeof confirmCurrent !== "function" || confirmCurrent() !== true) {
        throw safePreSend("SURGE_ORDER_STALE_AFTER_BIND");
      }
      const result = await sendGatewayCommand(command);
      return normalizedOrder(result?.order, market, identifier, result);
    },

    async lookup({ venue, symbol, clientId }) {
      const market = marketCode(venue, symbol);
      const identifier = orderIdentifier(clientId);
      try {
        return normalizedOrder(await gateway(venue, "get_order", { market, identifier }), market, identifier);
      } catch (error) {
        if ((venue === "binance_futures" && error.code === "-2013")
          || (venue === "upbit" && error.code === "order_not_found")) {
          // A recent missing receipt is a lookup result, never permission to resubmit.
          return { status: "NOT_FOUND", filledQty: 0, averagePrice: null, orderId: null, terminal: false };
        }
        throw error;
      }
    },
  };
}
