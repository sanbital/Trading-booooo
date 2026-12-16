import { runLocked } from "./engine.mjs";
import { futuresFlow, scanSurges, upbitFlow } from "./models.mjs";
import { POLICY } from "./risk.mjs";
import { createVenue, GATEWAY_BUILD, STRATEGY } from "./venue.mjs";

const FIVE_MINUTES = 300_000;
const ENTRY_MODEL = "INDEPENDENT_SURGE_STRUCTURE_V4";
const env = (name: string) => Deno.env.get(name);

function json(body: Record<string, unknown>, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

async function authorized(req: Request) {
  const supplied = req.headers.get("x-surge-token");
  if (!supplied || supplied.length < 32 || supplied.length > 512) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(supplied));
  const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return await rpc("auth", { p_hash: hash }) === true;
}

async function rpc(name: string, args: Record<string, unknown> = {}) {
  const url = env("SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("SUPABASE_SERVICE_UNAVAILABLE");
  const response = await fetch(`${url}/rest/v1/rpc/surge_trader_${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: key, authorization: `Bearer ${key}` },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`SURGE_RPC_${name.toUpperCase()}_${response.status}`);
  return response.status === 204 ? null : response.json();
}

function isFresh(value: number) {
  const age = Date.now() - value;
  return Number.isFinite(age) && age >= -1000 && age <= 15_000;
}

async function verifyPublicCandles(exchange: "upbit" | "binance_futures") {
  const closeMs = Math.floor((Date.now() - 2500) / FIVE_MINUTES) * FIVE_MINUTES;
  const upbit = exchange === "upbit";
  const url = upbit
    ? new URL("https://api.upbit.com/v1/candles/minutes/5")
    : new URL("https://fapi.binance.com/fapi/v1/klines");
  url.search = new URLSearchParams(upbit
    ? { market: "KRW-BTC", count: "17", to: new Date(closeMs).toISOString().slice(0, 19) + "Z" }
    : { symbol: "BTCUSDT", interval: "1m", limit: "66", endTime: String(closeMs - 1) }).toString();
  const response = await fetch(url, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw Object.assign(new Error("PUBLIC_CANDLES_UNAVAILABLE"), { status: response.status });
  const bars = await response.json();
  const flow = upbit ? upbitFlow(bars, "KRW-BTC", closeMs, false) : futuresFlow(bars, closeMs);
  if (!flow) throw new Error("PUBLIC_CANDLES_UNVERIFIED");
}

function blocked(kind: string, reason: unknown) {
  const details = reason as { code?: string; status?: number } | null;
  // Return fixed, sensitive-data-free codes. Gateway and upstream response bodies are private.
  const codes: Record<string, string> = {
    "-2015": "NATIVE_KEY_OR_PERMISSION",
    "-2019": "NATIVE_TEST_AVAILABLE_MARGIN",
    "insufficient_funds_bid": "NATIVE_TEST_AVAILABLE_MARGIN",
    "under_min_total_bid": "NATIVE_TEST_NOTIONAL",
    "out_of_scope": "NATIVE_KEY_OR_PERMISSION",
  };
  const native = codes[String(details?.code ?? "")];
  if (kind === "order_test" && native) return kind + ":" + native;
  const status = details?.status;
  return Number.isInteger(status) && status! >= 400 && status! <= 599
    ? kind + ":HTTP_" + status
    : kind + ":UNVERIFIED";
}

async function preflight() {
  const venue = createVenue(env);
  async function checks(exchange: "upbit" | "binance_futures", symbol: string) {
    const [health, portfolio, orders, market, candles, orderTest] = await Promise.allSettled([
      venue.gatewayHealth(exchange),
      venue.portfolio(exchange),
      venue.openOrderCounts(exchange),
      venue.market({ venue: exchange, symbol }),
      verifyPublicCandles(exchange),
      venue.testOrderContract(exchange),
    ]);
    const reasons = [];
    const named = { health, portfolio, orders, market, candles, order_test: orderTest };
    for (const [name, result] of Object.entries(named)) {
      if (result.status === "rejected") reasons.push(blocked(name, result.reason));
    }
    const gatewayWritesEnabled = health.status === "fulfilled" && health.value.writesEnabled;
    if (health.status === "fulfilled" && !gatewayWritesEnabled) reasons.push("health:PROTOCOL_DISABLED");
    if (market.status === "fulfilled" && !isFresh(market.value.observedAtMs)) reasons.push("market:STALE");
    if (exchange === "binance_futures" && portfolio.status === "fulfilled" &&
        (portfolio.value.observation?.source !== "BINANCE_ACCOUNT_REST" ||
         !isFresh(Number(portfolio.value.observation?.received_at_ms)))) reasons.push("portfolio:STALE_OR_NOT_NATIVE");
    const orderCounts = orders.status === "fulfilled" ? orders.value : null;
    const empty = orderCounts !== null && orderCounts.ordinary + orderCounts.conditional === 0;
    if (orders.status === "fulfilled" && !empty) reasons.push("orders:OPEN_ORDERS_PRESENT");
    const positions = portfolio.status === "fulfilled" ? portfolio.value.positions : null;
    const flat = positions !== null && positions.length === 0;
    if (exchange === "binance_futures" && portfolio.status === "fulfilled" && !flat) reasons.push("portfolio:EXPOSURE_PRESENT");
    return { ok: reasons.length === 0, reasons, empty, flat, gatewayWritesEnabled, orderCounts,
      upbitAvailableKrw: exchange === "upbit" && portfolio.status === "fulfilled" ? portfolio.value.available : null,
      futuresPositions: exchange === "binance_futures" && positions !== null ?
        positions.map(({ symbol, side }: { symbol: string; side: string }) => ({ symbol, side })) : null,
    };
  }
  const [upbit, binance] = await Promise.all([checks("upbit", "KRW-BTC"), checks("binance_futures", "BTCUSDT")]);
  const report = {
    strategy: STRATEGY,
    gateway_build: GATEWAY_BUILD,
    upbit_ok: upbit.ok,
    binance_ok: binance.ok,
    empty_open_orders: upbit.empty && binance.empty,
    binance_flat: binance.flat,
  };
  const ready = report.upbit_ok && report.binance_ok && report.empty_open_orders && report.binance_flat;
  const recorded = ready && await rpc("record_preflight", { p_report: report }) === true;
  return json({
    ok: recorded, ...report,
    gateway_writes_enabled: {
      upbit: upbit.gatewayWritesEnabled,
      binance: binance.gatewayWritesEnabled,
    },
    blocked: { upbit: upbit.reasons, binance: binance.reasons },
    account_checks: { upbit_available_krw: upbit.upbitAvailableKrw, upbit_orders: upbit.orderCounts,
      binance_positions: binance.futuresPositions, binance_orders: binance.orderCounts },
  }, recorded ? 200 : ready ? 503 : 409);
}

async function withLease(candidates: unknown[] | null, signalExpiresAt = 0) {
  const token = crypto.randomUUID();
  const tokenArg = { p_token: token };
  const waitUntil = Math.min(signalExpiresAt, Date.now() + 8000);
  let state = await rpc("take_lease", tokenArg);
  while (!state && Date.now() + 500 < waitUntil) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    state = await rpc("take_lease", tokenArg);
  }
  if (!state) return json({ ok: true, strategy: STRATEGY, outcome: "PAUSED_OR_BUSY" });
  try {
    const result = await runLocked({
      state,
      candidates,
      venue: createVenue(env, fetch, {
        leaseToken: token,
        bindOrder: async (command: Record<string, unknown>) =>
          await rpc("bind_order", { ...tokenArg, p_command: command }) === true,
      }),
      persist: async (next: unknown) => {
        if (!await rpc("save", { ...tokenArg, p_state: next })) throw new Error("SURGE_LEASE_LOST");
      },
      allowOrders: async () => await rpc("order_allowed", tokenArg) === true,
    });
    return json({ ok: true, strategy: STRATEGY, result });
  } finally {
    await rpc("release", tokenArg).catch(() => null);
  }
}

Deno.serve(async (req) => {
  if (req.method === "GET") {
    try {
      const running = await rpc("can_run") === true;
      return json({ ok: true, strategy: STRATEGY, entry_model: ENTRY_MODEL, paused: !running, policy: POLICY });
    } catch {
      return json({ ok: false, strategy: STRATEGY, paused: true }, 503);
    }
  }
  if (req.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
  try {
    if (!await authorized(req)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);
    const body = await req.json().catch(() => null);
    if (body?.mode === "preflight") return await preflight();
    if (body?.mode !== "scan" && body?.mode !== "tick") {
      return json({ ok: false, error: "UNKNOWN_MODE" }, 400);
    }
    if (await rpc("can_run") !== true) {
      return json({ ok: true, strategy: STRATEGY, outcome: "PAUSED" });
    }
    if (body.mode === "tick") return await withLease(null);
    const venue = body.venue;
    if (venue !== "upbit" && venue !== "binance_futures") return json({ ok: false, error: "UNKNOWN_VENUE" }, 400);
    const closeMs = Math.floor(Date.now() / FIVE_MINUTES) * FIVE_MINUTES;
    const delay = closeMs + 2800 - Date.now();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (await rpc("claim_venue_scan", { p_close_ms: closeMs, p_venue: venue }) !== true) {
      return json({ ok: true, strategy: STRATEGY, outcome: "SCAN_NOT_CLAIMED" });
    }
    const { candidates, coverage } = await scanSurges({ venue, closeMs });
    const summary = { ok: true, strategy: STRATEGY, entry_model: ENTRY_MODEL, venue, coverage, qualified: candidates.length };
    console.info(JSON.stringify({
      ...summary, candidate_symbols: candidates.map(({ symbol }) => symbol),
      structures: candidates.map(({ symbol, details }) => ({ symbol, ...details.structure })),
    }));
    if (!candidates.length) return json(summary);
    const outcome = await withLease(candidates, Math.min(...candidates.map((candidate) => candidate.expiresAtMs)));
    const execution = await outcome.json();
    const result = execution.result as Awaited<ReturnType<typeof runLocked>> | undefined;
    const symbols = new Map(candidates.map(({ asset, symbol }) => [asset, symbol]));
    console.info(JSON.stringify({
      event: "entry_dispatch", strategy: STRATEGY, entry_model: ENTRY_MODEL, venue, closeMs,
      outcome: execution.outcome ?? "COMPLETED", status: outcome.status, pending: result?.pending ?? 0,
      entries: result?.entries.map(({ symbol, venue, status }) => ({ symbol, venue, status })) ?? [],
      skipped: result?.skipped.map((skip) => ({
        asset: skip.asset, symbol: symbols.get(skip.asset), reason: skip.reason,
        ...("buyShare" in skip ? { buyShare: skip.buyShare } : {}),
      })) ?? [],
      errors: result?.errors.map(({ asset, stage, code }) => ({
        asset, symbol: symbols.get(asset), stage,
        code: /^[a-z_]{1,48}$|^[A-Z][A-Z_0-9]{0,47}$|^-[0-9]{1,5}$/.test(String(code)) ? code : "ENGINE_ERROR",
      })) ?? [],
    }));
    return json({ ...summary, ...execution }, outcome.status);
  } catch (error) {
    console.error(error instanceof Error ? error.name : "SURGE_RUNTIME_ERROR");
    return json({ ok: false, strategy: STRATEGY, error: "SURGE_RUNTIME_ERROR" }, 503);
  }
});
