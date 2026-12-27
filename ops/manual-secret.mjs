// Read the dedicated operator key from the existing service-only token store.
// Callers must capture stdout without logging it and mask the value before any
// Fly operation. No key is committed to GitHub or exposed to Supabase clients.
const access = process.env.SUPABASE_ACCESS_TOKEN;
if (!access) throw Error('SUPABASE_ACCESS_TOKEN_MISSING');
const response = await fetch('https://api.supabase.com/v1/projects/etaajwpernzrcdrifdnw/database/query', {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
  headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
  body: JSON.stringify({ query: "select token from public.edge_internal_tokens where name='manual-order-gateway'" }),
});
if (!response.ok) throw Error(`MANUAL_SECRET_READ_HTTP_${response.status}`);
const rows = await response.json();
const token = Array.isArray(rows) && rows.length === 1 ? rows[0]?.token : null;
if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw Error('MANUAL_SECRET_MISSING');
process.stdout.write(token);
