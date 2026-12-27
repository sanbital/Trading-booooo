// This is a closed set of market data sources. Never forward URLs, headers or
// arbitrary gateway commands from callers. The only signed command is a read.
const fixed: Record<string, string> = {
  wire: "https://cointelegraph.com/rss",
  notices:
    "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=20",
  events: "https://tokenunlocks.org/api/unlocks.json",
  vesting: "https://coinmarketcap.com/token-unlocks/",
  ff: "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
  nq2: "https://query2.finance.yahoo.com/v8/finance/chart/NQ%3DF?interval=1d&range=5d",
  dx2: "https://query2.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1d&range=5d",
  searchboard:
    "https://web3.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/market/token/pulse/unified/rank/list/ai",
};
export async function publicFeed(key: string, s: string) {
  let url = fixed[key];
  const init: RequestInit = {
    redirect: "error",
    signal: AbortSignal.timeout(10500),
    headers: { "user-agent": "Mozilla/5.0 (compatible; MarketResearch/1.0)" },
  };
  if (key === "searchboard" && ["56", "1", "8453", "CT_501"].includes(s)) {
    init.method = "POST";
    init.headers = { "user-agent": "binance-web3/3.0 (Skill)", "content-type": "application/json" };
    init.body = JSON.stringify({ rankType: 11, chainId: s, page: 1, size: 100 });
  } else if (key === "vesting" && /^[1-8]$/.test(s)) {
    if (s !== "1") url += "?page=" + s;
  } else if (key === "gatefills" && /^[A-Z0-9]{1,20}_[0-9]{10}$/.test(s)) {
    const [symbol, stamp] = s.split("_");
    const end = Number(stamp);
    if (Math.abs(Date.now() - end * 1000) > 25 * 3600000) throw Error("invalid time");
    url = "https://api.gateio.ws/api/v4/futures/usdt/liq_orders?contract=" + symbol +
      "_USDT&from=" + (end - 3600) + "&to=" + end + "&limit=100";
  } else if (key === "okliq" && /^[A-Z0-9]{1,20}$/.test(s)) {
    url =
      "https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&state=filled&instFamily=" +
      s + "-USDT&limit=100";
  } else if (key === "community_page" && /^[a-z0-9-]{1,70}$/.test(s)) {
    url = "https://coinmarketcap.com/currencies/" + s + "/";
  } else if (key === "coin" && /^[a-z0-9-]{1,70}$/.test(s)) {
    url = "https://api.coingecko.com/api/v3/coins/" + s +
      "?localization=false&tickers=false&market_data=false&community_data=true&developer_data=false";
  } else if (key === "ids" && /^[a-z0-9]{1,20}(,[a-z0-9]{1,20}){0,11}$/.test(s)) {
    url = "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&symbols=" + s +
      "&order=market_cap_desc";
  } else if (!Object.hasOwn(fixed, key) || s) throw Error("unsupported");
  const response = await fetch(url, init);
  if (!response.ok) {
    await response.body?.cancel();
    return { error: response.status };
  }
  return { body: await response.text() };
}
const hex = (a: ArrayBuffer) =>
  Array.from(new Uint8Array(a), (v) => v.toString(16).padStart(2, "0")).join("");
export async function risk(scenario: Record<string, unknown>) {
  const { venue, symbol, entry, stop, side, targets } = scenario;
  if (
    !["b", "u"].includes(String(venue)) || typeof symbol !== "string" ||
    !/^[A-Z0-9]{1,20}$/.test(symbol) ||
    !["SHORT", "LONG"].includes(String(side)) || !Array.isArray(targets) || targets.length !== 3 ||
    ![entry, stop, ...targets].every((v) => typeof v === "number" && v > 0 && Number.isFinite(v))
  ) return { error: "input" };
  const fut = venue === "b";
  const env = (key: string) => Deno.env.get(key)?.trim() || "";
  const secret = (fut &&
    (env("BINANCE_FUTURES_GATEWAY_SHARED_SECRET") || env("BINANCE_GATEWAY_SHARED_SECRET"))) ||
    env("GATEWAY_SHARED_SECRET");
  if (secret.length < 32) return { error: "gateway_configuration" };
  const origin = fut
    ? "https://trading-booooo.fly.dev"
    : "https://trading-booooo-sanbital-gateway.fly.dev";
  const body = JSON.stringify({
    action: "precision_risk",
    exchange: fut ? "binance_futures" : "upbit",
    symbol,
    entry,
    stop,
    side,
    targets,
  });
  const enc = new TextEncoder();
  const ts = String(Date.now()), nonce = crypto.randomUUID();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = hex(await crypto.subtle.sign("HMAC", key, enc.encode([ts, nonce, body].join("\n"))));
  const r = await fetch(origin + "/v1/command", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(14500),
    headers: {
      "content-type": "application/json",
      "x-gateway-ts": ts,
      "x-gateway-nonce": nonce,
      "x-gateway-signature": sig,
    },
    body,
  });
  if (!r.ok) {
    await r.body?.cancel();
    return { error: "gateway_" + r.status };
  }
  const d = (await r.json()).result;
  if (!d || Math.abs(Date.now() - Number(d.observed_at)) > 30000 || !d.portfolio_risk) {
    return { error: "outdated" };
  }
  const {
    leverage,
    margin_mode,
    basis,
    notional_per_equity,
    margin_fraction,
    stop_plus_existing_5pct_shock,
    estimated_buffer_fraction,
    budget_available,
    valid_lots,
    within_bracket,
    symbol_held,
    symbol_pending,
    feasible,
  } = d.portfolio_risk;
  return {
    account_permissions: d.account_permissions,
    duplicate_check: d.duplicate_check,
    exit_support: d.exit_support,
    liquidation_buffer: d.liquidation_buffer,
    observed_at: d.observed_at,
    portfolio_risk: {
      leverage,
      margin_mode,
      basis,
      notional_per_equity,
      margin_fraction,
      stop_plus_existing_5pct_shock,
      estimated_buffer_fraction,
      budget_available,
      valid_lots,
      within_bracket,
      symbol_held,
      symbol_pending,
      feasible,
    },
  };
}
