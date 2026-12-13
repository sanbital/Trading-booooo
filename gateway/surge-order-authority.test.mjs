import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createSurgeOrderAuthority, createSurgeRpc, isSurgeOrder } from "./surge-order-authority.mjs";

const protocol = "8.0.3-P10-REGIME-ROUTER-V3-SAFE-EXIT";
const lease = "06c9fa42-ca0e-422e-9df7-64526ced2b39";
const identifier = "tb-surge-abcdef0123456789abcdef01234";
const strategy = "JOINT_SURGE_V1";
const futuresOrder = {
  action: "create_order", exchange: "binance_futures", engine_version: protocol, strategy, lease_token: lease,
  leverage: 3,
  order: { market: "BTCUSDT", identifier, side: "BUY", type: "LIMIT", quantity: 0.01, price: 50000,
    time_in_force: "IOC", position_side: "LONG", position_effect: "OPEN" },
};
const spotOrder = {
  action: "create_order", exchange: "upbit", engine_version: protocol, strategy, lease_token: lease,
  order: { market: "KRW-BTC", identifier, side: "SELL", type: "MARKET", quantity: 0.01 },
};
const leverageRequest = { venue: "binance_futures", method: "POST", path: "/fapi/v1/leverage",
  parameters: { symbol: "BTCUSDT", leverage: 3 } };
const finalOrderRequest = { venue: "binance_futures", method: "POST", path: "/fapi/v1/order",
  parameters: { symbol: "BTCUSDT", newClientOrderId: identifier, side: "BUY", type: "LIMIT",
    timeInForce: "IOC", quantity: "0.010", price: "50000.0" } };
const spotOrderRequest = { venue: "upbit", method: "POST", path: "/v1/orders",
  parameters: { market: "KRW-BTC", identifier, side: "ask", ord_type: "market", volume: "0.010" } };

function authority({ enabled = true, rpc = async () => true } = {}) {
  return createSurgeOrderAuthority({ enabled, protocol, rpc });
}

function failedBeforeSend(code) {
  return (error) => error.code === code && error.submissionPhase === "PRE_SEND" &&
    error.exchangeSubmissionAttempted === false;
}

test("a disabled or malformed command reaches neither DB claim nor exchange execution", async () => {
  const unreachable = async () => { throw new Error("unexpected call"); };
  await assert.rejects(authority({ enabled: false, rpc: unreachable }).run(futuresOrder, unreachable),
    failedBeforeSend("AUTOMATED_TRADING_DISABLED"));
  const mutations = [
    { ...futuresOrder, strategy: "LEGACY" }, { ...futuresOrder, engine_version: "old" },
    { ...futuresOrder, lease_token: "invalid" }, { ...futuresOrder, leverage: 4 }, { ...futuresOrder, writer: {} },
    { ...futuresOrder, order: { ...futuresOrder.order, position_side: "SHORT" } },
    { ...spotOrder, order: { ...spotOrder.order, withdraw: true } },
  ];
  for (const tampered of mutations) {
    await assert.rejects(authority({ rpc: unreachable }).run(tampered, unreachable),
      failedBeforeSend("SURGE_ORDER_CONTRACT_INVALID"));
  }
});

test("gateway claims once and rechecks exact persisted command before signed 3x leverage and BUY", async () => {
  const operations = [];
  const auth = authority({ rpc: async (operation, command) => {
    assert.equal(command, futuresOrder);
    operations.push(operation);
    return true;
  } });
  assert.equal(auth.inScope(), false);
  await auth.run(futuresOrder, async () => {
    assert.equal(auth.inScope(futuresOrder), true);
    assert.equal(auth.inScope(spotOrder), false);
    assert.equal(await auth.beforeMutation({ ...finalOrderRequest, method: "GET" }), false);
    assert.equal(await auth.beforeMutation(leverageRequest), true);
    auth.markAttempt(leverageRequest);
    assert.equal(await auth.beforeMutation(finalOrderRequest), true);
    auth.markAttempt(finalOrderRequest);
  });
  assert.equal(auth.inScope(), false);
  assert.deepEqual(operations, ["claim", "recheck", "recheck"]);
});

test("claim refusal, pause between writes, and mismatched native commands fail before order send", async () => {
  await assert.rejects(authority({ rpc: async () => false }).run(futuresOrder, () => assert.fail("executed")),
    failedBeforeSend("SURGE_ORDER_CLAIM_DENIED"));
  let calls = 0;
  const pause = authority({ rpc: async () => ++calls <= 2 });
  await assert.rejects(pause.run(futuresOrder, async () => {
    await pause.beforeMutation(leverageRequest);
    pause.markAttempt(leverageRequest);
    await pause.beforeMutation(finalOrderRequest);
  }), failedBeforeSend("SURGE_ORDER_RECHECK_DENIED"));
  const mismatches = [
    { ...finalOrderRequest, path: "/fapi/v1/batchOrders" },
    { ...finalOrderRequest, venue: "binance" },
    { ...finalOrderRequest, parameters: { ...finalOrderRequest.parameters, quantity: 0.02 } },
    { ...finalOrderRequest, parameters: { ...finalOrderRequest.parameters, price: 51000 } },
  ];
  for (const request of mismatches) {
    const auth = authority();
    await assert.rejects(auth.run(futuresOrder, () => auth.beforeMutation(request)),
      failedBeforeSend("SURGE_EXCHANGE_MUTATION_INVALID"));
  }
});

test("Upbit market close matches durable volume and post-send failures stay ambiguous", async () => {
  const auth = authority();
  await assert.rejects(auth.run(spotOrder, async () => {
    assert.equal(await auth.beforeMutation(spotOrderRequest), true);
    auth.markAttempt(spotOrderRequest);
    throw new Error("network timeout");
  }), (error) => error.message === "network timeout" && error.exchangeSubmissionAttempted === true &&
    error.submissionPhase === "EXCHANGE_REQUESTED");
  await assert.rejects(auth.run(spotOrder, () => auth.beforeMutation({
    ...spotOrderRequest, path: "/v1/withdraws",
  })), failedBeforeSend("SURGE_EXCHANGE_MUTATION_INVALID"));
});

test("DB RPC requires a literal boolean and never narrows the command hash scope", async () => {
  const inputs = [];
  const rpc = createSurgeRpc({ url: "https://supabase.example", key: "test-service-key",
    fetcher: async (url, request) => {
      inputs.push({ url, request });
      return Response.json(inputs.length === 1 ? true : { allowed: true });
    } });
  assert.equal(await rpc("claim", spotOrder), true);
  assert.equal(await rpc("recheck", spotOrder), false);
  assert.equal(inputs[0].url, "https://supabase.example/rest/v1/rpc/surge_trader_gateway_claim");
  assert.deepEqual(JSON.parse(inputs[0].request.body), { p_token: lease, p_command: spotOrder });
  assert.equal(inputs[0].request.redirect, "error");
  assert.equal(isSurgeOrder(spotOrder), true);
  assert.equal(isSurgeOrder({ ...spotOrder, action: "surge_order_test" }), false);
});

test("the actual gateway health and HTTP route keep old writes and paused surge writes blocked", async (t) => {
  const secret = "mock-test-secret-not-for-real-use-1234567890";
  process.env.GATEWAY_SHARED_SECRET = secret;
  process.env.SURGE_GATEWAY_WRITE_ENABLED = "false";
  const { createServer } = await import("./server.mjs");
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  async function send(command, nonce) {
    const raw = JSON.stringify(command);
    const ts = String(Date.now());
    const signature = createHmac("sha256", secret).update([ts, nonce, raw].join("\n")).digest("hex");
    return fetch(base + "/v1/command", { method: "POST", body: raw,
      headers: { "content-type": "application/json", "x-gateway-ts": ts, "x-gateway-nonce": nonce,
        "x-gateway-signature": signature } });
  }
  const health = await (await fetch(base + "/health")).json();
  assert.equal(health.surge_order_gateway.strategy, strategy);
  assert.equal(health.surge_order_gateway.enabled, false);
  assert.equal(health.surge_order_gateway.native_order_test, true);
  const old = await send({ ...spotOrder, strategy: "LEGACY" }, "test-http-legacy");
  assert.equal(old.status, 403);
  const paused = await send(spotOrder, "test-http-surge");
  assert.equal(paused.status, 403);
  const blocked = await paused.json();
  assert.equal(blocked.submissionPhase, "PRE_SEND");
  assert.equal(blocked.exchangeSubmissionAttempted, false);
  const injected = await send({ action: "surge_order_test", exchange: "upbit", strategy, order: {} },
    "test-http-native-injected");
  assert.equal(injected.status, 400);
  assert.equal((await injected.json()).code, "SURGE_ORDER_TEST_CONTRACT_INVALID");
});
