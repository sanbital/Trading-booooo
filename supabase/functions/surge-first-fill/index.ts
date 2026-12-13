function json(data: unknown, status: number) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

Deno.serve(async (req) => {
  if (req.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
  const match = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get("authorization") ?? "");
  if (!match) return json({ error: "UNAUTHORIZED" }, 401);
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return json({ error: "UNAVAILABLE" }, 503);
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1]));
    const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const response = await fetch(`${url}/rest/v1/rpc/surge_trader_first_fill_report`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: key, authorization: `Bearer ${key}` },
      body: JSON.stringify({ p_hash: hash }),
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return json({ error: "UNAVAILABLE" }, 503);
    const result = await response.json();
    return result === null ? json({ error: "UNAUTHORIZED" }, 401) : json(result, 200);
  } catch {
    return json({ error: "UNAVAILABLE" }, 503);
  }
});
