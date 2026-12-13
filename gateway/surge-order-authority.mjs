import { AsyncLocalStorage } from "node:async_hooks";

export const SURGE_STRATEGY = "JOINT_SURGE_V1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENTIFIER = /^tb-surge-[a-f0-9]{27}$/;
const COMMAND_KEYS = new Set(["exchange", "action", "strategy", "lease_token", "engine_version", "order", "leverage"]);
const ORDER_KEYS = new Set(["market", "identifier", "side", "quantity", "type", "price", "time_in_force",
  "position_side", "position_effect"]);

function refusal(code, status = 403) {
  return Object.assign(new Error(code), { code, status });
}

function positive(value) {
  return Number.isFinite(value) && value > 0;
}

function bounded(value, limit) {
  const filled = Number(value);
  return positive(filled) && filled <= limit + 8 * Number.EPSILON * Math.max(filled, limit);
}

function onlyKnownKeys(body, allowed) {
  return body != null && typeof body === "object" && !Array.isArray(body) &&
    Object.keys(body).every((key) => allowed.has(key));
}

export function isSurgeOrder(command) {
  return command?.action === "create_order" && command.strategy === SURGE_STRATEGY;
}

function validCommand(command, protocol) {
  if (!isSurgeOrder(command) || !onlyKnownKeys(command, COMMAND_KEYS) ||
    command.engine_version !== protocol || !UUID.test(command.lease_token ?? "") ||
    !onlyKnownKeys(command.order, ORDER_KEYS)) return false;
  const futures = command.exchange === "binance_futures";
  if (!futures && command.exchange !== "upbit") return false;
  const market = futures ? /^[A-Z0-9]{1,24}USDT$/ : /^KRW-[A-Z0-9]{1,24}$/;
  const order = command.order;
  const buy = order.side === "BUY";
  if (!market.test(order.market ?? "") || !IDENTIFIER.test(order.identifier ?? "") ||
    !positive(order.quantity) || (!buy && order.side !== "SELL")) return false;
  if (buy) {
    if (order.type !== "LIMIT" || order.time_in_force !== "IOC" || !positive(order.price)) return false;
  } else if (order.type !== "MARKET" || "price" in order || "time_in_force" in order) return false;
  if (futures) {
    return order.position_side === "LONG" && order.position_effect === (buy ? "OPEN" : "CLOSE") &&
      (buy ? command.leverage === 3 : !("leverage" in command));
  }
  return !("leverage" in command) && !("position_side" in order) && !("position_effect" in order);
}

function validateUpbitMutation(command, request) {
  const { path, parameters: body } = request;
  const order = command.order;
  const buy = order.side === "BUY";
  return path === "/v1/orders" && body?.market === order.market && body.identifier === order.identifier &&
    body.side === (buy ? "bid" : "ask") && bounded(body.volume, order.quantity) &&
    (buy ? body.ord_type === "limit" && body.time_in_force === "ioc" && bounded(body.price, order.price)
      : body.ord_type === "market");
}

function validateFuturesMutation(command, request) {
  const { path, parameters: signed } = request;
  const order = command.order;
  const buy = order.side === "BUY";
  if (signed?.symbol !== order.market) return false;
  if (path === "/fapi/v1/leverage") return buy && Number(signed.leverage) === 3;
  if (path !== "/fapi/v1/order" || signed.newClientOrderId !== order.identifier ||
    signed.side !== order.side || signed.type !== order.type || !bounded(signed.quantity, order.quantity)) return false;
  if (buy) {
    return signed.timeInForce === "IOC" && bounded(signed.price, order.price) && signed.reduceOnly == null &&
      (signed.positionSide == null || signed.positionSide === "LONG");
  }
  return signed.positionSide === "LONG" || (signed.positionSide == null && signed.reduceOnly === "true");
}

export function createSurgeRpc({ url, key, fetcher = globalThis.fetch } = {}) {
  return async (operation, command) => {
    if (!url || !key) throw refusal("SURGE_AUTHORITY_UNAVAILABLE", 503);
    let response;
    try {
      response = await fetcher(url + "/rest/v1/rpc/surge_trader_gateway_" + operation, {
        method: "POST",
        headers: { "content-type": "application/json", apikey: key, authorization: "Bearer " + key },
        body: JSON.stringify({ p_token: command.lease_token, p_command: command }),
        redirect: "error",
        signal: AbortSignal.timeout(2500),
      });
      if (response.ok) return await response.json() === true;
    } catch {
      throw refusal("SURGE_AUTHORITY_UNAVAILABLE", 503);
    }
    throw refusal("SURGE_AUTHORITY_UNAVAILABLE", 503);
  };
}

export function createSurgeOrderAuthority({ enabled, protocol, rpc }) {
  const scope = new AsyncLocalStorage();

  return {
    inScope(command) {
      const context = scope.getStore();
      return context?.active === true && (command == null || context.command === command);
    },

    async run(command, execute) {
      const context = { command, active: false, orderAttempted: false };
      try {
        if (!enabled) throw refusal("AUTOMATED_TRADING_DISABLED");
        if (!validCommand(command, protocol)) throw refusal("SURGE_ORDER_CONTRACT_INVALID");
        if (await rpc("claim", command) !== true) throw refusal("SURGE_ORDER_CLAIM_DENIED");
        context.active = true;
        return await scope.run(context, execute);
      } catch (error) {
        const failure = error instanceof Error ? error : refusal("SURGE_ORDER_FAILED", 500);
        failure.exchangeSubmissionAttempted = context.orderAttempted;
        failure.submissionPhase = context.orderAttempted ? "EXCHANGE_REQUESTED" : "PRE_SEND";
        throw failure;
      } finally {
        context.active = false;
      }
    },

    async beforeMutation(request) {
      const context = scope.getStore();
      if (!context) return false;
      if (request.method === "GET" || request.method === "HEAD") return false;
      if (!context.active) throw refusal("SURGE_ORDER_SCOPE_EXPIRED");
      const { command } = context;
      if (request.venue !== command.exchange || request.method !== "POST" ||
        !(command.exchange === "upbit" ? validateUpbitMutation(command, request) :
          validateFuturesMutation(command, request))) throw refusal("SURGE_EXCHANGE_MUTATION_INVALID");
      if (await rpc("recheck", command) !== true) throw refusal("SURGE_ORDER_RECHECK_DENIED");
      return true;
    },

    markAttempt({ venue, method, path }) {
      const context = scope.getStore();
      if (context?.active && method === "POST" &&
        ((venue === "upbit" && path === "/v1/orders") ||
          (venue === "binance_futures" && path === "/fapi/v1/order"))) {
        context.orderAttempted = true;
      }
    },
  };
}
