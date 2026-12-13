alter table public.surge_trader_runtime
  add column upbit_last_scan_close_ms bigint not null default 0,
  add column futures_last_scan_close_ms bigint not null default 0;

update public.surge_trader_runtime
set upbit_last_scan_close_ms = last_scan_close_ms, futures_last_scan_close_ms = last_scan_close_ms
where singleton;

-- Stop old joint-signal entry claims during the rollout. Position management uses
-- the shared order lease and its existing schedule independently of this RPC.
create or replace function public.surge_trader_claim_scan(p_close_ms bigint)
returns boolean language sql security invoker set search_path = '' as $$ select false; $$;

create function public.surge_trader_claim_venue_scan(p_close_ms bigint, p_venue text)
returns boolean language sql security invoker set search_path = '' as $$
  with claimed as (
    update public.surge_trader_runtime
    set last_scan_close_ms = greatest(last_scan_close_ms, p_close_ms),
        upbit_last_scan_close_ms = case when p_venue = 'upbit' then p_close_ms else upbit_last_scan_close_ms end,
        futures_last_scan_close_ms = case when p_venue = 'binance_futures' then p_close_ms else futures_last_scan_close_ms end,
        updated_at = clock_timestamp()
    where singleton
      and ((p_venue = 'upbit' and upbit_last_scan_close_ms < p_close_ms)
        or (p_venue = 'binance_futures' and futures_last_scan_close_ms < p_close_ms))
      and mod(p_close_ms, 300000) = 0
      and extract(epoch from clock_timestamp()) * 1000 - p_close_ms between 2500 and 35000
      and public.surge_trader_can_run()
    returning singleton
  )
  select exists(select from claimed);
$$;

revoke all on function public.surge_trader_claim_venue_scan(bigint,text) from public, anon, authenticated, service_role;
grant execute on function public.surge_trader_claim_venue_scan(bigint,text) to service_role;

create or replace function public.surge_trader_schedule_request(p_mode text)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  endpoint text;
  token text;
  scan_venue text;
begin
  if p_mode not in ('scan', 'tick') or not public.surge_trader_can_run() then return; end if;
  select decrypted_secret into endpoint from vault.decrypted_secrets where name = 'surge_trader_endpoint';
  select decrypted_secret into token from vault.decrypted_secrets where name = 'surge_trader_token';
  if endpoint !~ '^https://[a-z0-9]+\.supabase\.co/functions/v1/surge-trader$'
    or endpoint is null or token is null or length(token) < 32 then return; end if;
  foreach scan_venue in array
    (case when p_mode = 'scan' then array['upbit','binance_futures'] else array[null::text] end)
  loop
    perform net.http_post(url := endpoint,
      body := jsonb_strip_nulls(jsonb_build_object('mode', p_mode, 'venue', scan_venue)),
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-surge-token', token),
      timeout_milliseconds := 90000);
  end loop;
end;
$$;
