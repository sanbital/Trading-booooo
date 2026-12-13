create table public.surge_trader_runtime (
  singleton boolean primary key default true check (singleton),
  strategy text not null default 'JOINT_SURGE_V1' check (strategy = 'JOINT_SURGE_V1'),
  live_enabled boolean not null default false,
  last_scan_close_ms bigint not null default 0,
  order_state jsonb not null default '{"positions":[],"cooldown":{},"receipts":[]}'::jsonb
    check (jsonb_typeof(order_state->'positions') = 'array'
      and jsonb_array_length(order_state->'positions') <= 2
      and jsonb_typeof(order_state->'cooldown') = 'object'
      and jsonb_typeof(order_state->'receipts') = 'array'),
  lease_token uuid,
  lease_until timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.surge_trader_runtime enable row level security;
revoke all on public.surge_trader_runtime from public, anon, authenticated;
grant select, update on public.surge_trader_runtime to service_role;
insert into public.surge_trader_runtime default values;

create function public.surge_trader_can_run()
returns boolean language sql stable security invoker set search_path = '' as $$
  select coalesce((
    select r.live_enabled and s.mode = 'LIVE' and s.pause_new_entries = false
      and s.emergency_liquidation = false and s.pause_lock_reason is null
    from public.surge_trader_runtime r
    cross join public.trading_settings s
    where r.singleton and s.id = 1
  ), false);
$$;

create function public.surge_trader_claim_scan(p_close_ms bigint)
returns boolean language sql security invoker set search_path = '' as $$
  with claimed as (
    update public.surge_trader_runtime
    set last_scan_close_ms = p_close_ms, updated_at = clock_timestamp()
    where singleton and last_scan_close_ms < p_close_ms
      and mod(p_close_ms, 300000) = 0
      and extract(epoch from clock_timestamp()) * 1000 - p_close_ms between 2500 and 35000
      and public.surge_trader_can_run()
    returning singleton
  )
  select exists(select from claimed);
$$;

create function public.surge_trader_take_lease(p_token uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  update public.surge_trader_runtime
  set lease_token = p_token, lease_until = clock_timestamp() + interval '45 seconds'
  where singleton and p_token is not null and (lease_until is null or lease_until <= clock_timestamp())
    and public.surge_trader_can_run()
  returning order_state;
$$;

create function public.surge_trader_save(p_token uuid, p_state jsonb)
returns boolean language sql security invoker set search_path = '' as $$
  with saved as (
    update public.surge_trader_runtime
    set order_state = p_state, updated_at = clock_timestamp(), lease_until = clock_timestamp() + interval '45 seconds'
    where singleton and lease_token = p_token and lease_until > clock_timestamp()
    returning singleton
  )
  select exists(select from saved);
$$;

create function public.surge_trader_order_allowed(p_token uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists(select from public.surge_trader_runtime
    where singleton and lease_token = p_token and lease_until > now() + interval '23 seconds')
    and public.surge_trader_can_run();
$$;

create function public.surge_trader_release(p_token uuid)
returns void language sql security invoker set search_path = '' as $$
  update public.surge_trader_runtime set lease_token = null, lease_until = null
  where singleton and lease_token = p_token;
$$;

revoke all on function public.surge_trader_can_run(), public.surge_trader_claim_scan(bigint),
  public.surge_trader_take_lease(uuid), public.surge_trader_save(uuid,jsonb),
  public.surge_trader_order_allowed(uuid), public.surge_trader_release(uuid)
  from public, anon, authenticated;
grant execute on function public.surge_trader_can_run(), public.surge_trader_claim_scan(bigint),
  public.surge_trader_take_lease(uuid), public.surge_trader_save(uuid,jsonb),
  public.surge_trader_order_allowed(uuid), public.surge_trader_release(uuid)
  to service_role;

create function public.surge_trader_schedule_request(p_mode text)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  endpoint text;
  token text;
begin
  if p_mode not in ('scan', 'tick') or not public.surge_trader_can_run() then return; end if;
  select decrypted_secret into endpoint from vault.decrypted_secrets where name = 'surge_trader_endpoint';
  select decrypted_secret into token from vault.decrypted_secrets where name = 'surge_trader_token';
  if endpoint !~ '^https://[a-z0-9]+\.supabase\.co/functions/v1/surge-trader$'
    or endpoint is null or token is null or length(token) < 32 then return; end if;
  perform net.http_post(url := endpoint,
    body := jsonb_build_object('mode', p_mode),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-surge-token', token),
    timeout_milliseconds := 90000);
end;
$$;
revoke all on function public.surge_trader_schedule_request(text) from public, anon, authenticated;

select cron.alter_job(cron.schedule('joint-surge-entry-scan', '*/5 * * * *',
  $$select public.surge_trader_schedule_request('scan')$$), active := false);
select cron.alter_job(cron.schedule('joint-surge-position-tick', '10 seconds',
  $$select public.surge_trader_schedule_request('tick')$$), active := false);
