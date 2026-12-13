alter table public.surge_trader_runtime
  add column scheduler_token_sha256 text,
  add column preflight_at timestamptz,
  add column preflight_report jsonb;

do $$
declare token text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  if not exists(select from public.trading_settings where id = 1 and mode = 'PAUSED' and pause_new_entries)
    or exists(select from public.surge_trader_runtime where live_enabled)
    or exists(select from cron.job where active) then
    raise exception 'SURGE_STAGE_REQUIRES_PAUSED';
  end if;
  perform vault.create_secret(token, 'surge_trader_token', 'Joint surge worker scheduler authentication');
  perform vault.create_secret('https://etaajwpernzrcdrifdnw.supabase.co/functions/v1/surge-trader',
    'surge_trader_endpoint', 'Joint surge worker scheduler URL');
  update public.surge_trader_runtime set scheduler_token_sha256 = encode(extensions.digest(token, 'sha256'), 'hex')
  where singleton;
end;
$$;

create or replace function public.surge_trader_can_run()
returns boolean language sql stable security invoker set search_path = '' as $$
  select coalesce((
    select r.live_enabled and r.preflight_at is not null and s.configured and s.mode = 'LIVE_LIMITED'
      and not s.pause_new_entries and not s.emergency_liquidation and s.pause_lock_reason is null
      and not s.withdrawal_mode and not s.manual_intervention_required and not s.scalp_kill_switch
      and s.upbit_enabled and s.binance_futures_enabled and not s.binance_futures_short_enabled
      and s.binance_futures_leverage = 3
      and (select entry_enabled is false from public.v17_operator_control where singleton)
      and (select live_enabled is false from public.v11_long_regime_runtime where singleton)
    from public.surge_trader_runtime r cross join public.trading_settings s
    where r.singleton and s.id = 1
  ), false);
$$;

create function public.surge_trader_auth(p_hash text)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists(select from public.surge_trader_runtime where singleton and scheduler_token_sha256 = p_hash);
$$;

create function public.surge_trader_record_preflight(p_report jsonb)
returns boolean language sql security invoker set search_path = '' as $$
  with checked as (
    update public.surge_trader_runtime r
    set preflight_at = clock_timestamp(), preflight_report = p_report, updated_at = clock_timestamp()
    where r.singleton and not r.live_enabled and r.lease_token is null
      and p_report @> '{"strategy":"JOINT_SURGE_V1","gateway_build":"2026-12-13-joint-surge-v1","upbit_ok":true,"binance_ok":true,"empty_open_orders":true,"binance_flat":true}'::jsonb
      and exists(select from public.trading_settings s where s.id = 1 and s.mode = 'PAUSED' and s.pause_new_entries)
    returning r.singleton
  ) select exists(select from checked);
$$;

create function public.surge_trader_request_preflight()
returns bigint language plpgsql security invoker set search_path = '' as $$
declare request_url text; token text;
begin
  if not exists(select from public.trading_settings s where s.id = 1 and s.mode = 'PAUSED' and s.pause_new_entries)
    or exists(select from public.surge_trader_runtime where live_enabled) then raise exception 'SURGE_NOT_PAUSED'; end if;
  select decrypted_secret into strict request_url from vault.decrypted_secrets where name = 'surge_trader_endpoint';
  select decrypted_secret into strict token from vault.decrypted_secrets where name = 'surge_trader_token';
  if request_url <> 'https://etaajwpernzrcdrifdnw.supabase.co/functions/v1/surge-trader' then
    raise exception 'SURGE_PREFLIGHT_ENDPOINT_INVALID';
  end if;
  return net.http_post(url := request_url, body := '{"mode":"preflight"}'::jsonb,
    headers := jsonb_build_object('Content-Type','application/json','x-surge-token',token), timeout_milliseconds := 40000);
end;
$$;

create table public.surge_trader_dispatch (
  client_id text primary key check (client_id ~ '^tb-surge-[0-9a-f]{27}$'),
  lease_token uuid not null,
  command jsonb not null,
  bound_at timestamptz not null default now(),
  claimed_at timestamptz
);
alter table public.surge_trader_dispatch enable row level security;
revoke all on public.surge_trader_dispatch from public, anon, authenticated;
grant select, insert, update on public.surge_trader_dispatch to service_role;

create function public.surge_trader_bind_order(p_token uuid, p_command jsonb)
returns boolean language sql security invoker set search_path = '' as $$
  with planned as (
    select pos->'pending' pending from public.surge_trader_runtime r
    cross join lateral jsonb_array_elements(r.order_state->'positions') as items(pos)
    where r.singleton and r.lease_token = p_token
      and (pos->'pending'->>'clientId') = (p_command->'order'->>'identifier')
  ), authorized as (
    select pending, pending->>'venue' venue, pending->>'side' side,
      pending->>'clientId' client_id, pending->>'symbol' symbol
    from planned where public.surge_trader_order_allowed(p_token)
      and pending->>'venue' in ('upbit','binance_futures') and pending->>'side' in ('BUY','SELL')
      and pending->>'clientId' ~ '^tb-surge-[0-9a-f]{27}$'
      and jsonb_typeof(pending->'quantity') = 'number' and (pending->>'quantity')::numeric > 0
      and extract(epoch from clock_timestamp())*1000 - (pending->>'plannedAtMs')::numeric between 0 and 8000
  ), inserted as (
    insert into public.surge_trader_dispatch (client_id,lease_token,command)
    select client_id,p_token,p_command from authorized
    where p_command = jsonb_build_object('action','create_order','exchange',venue,
      'engine_version','8.0.3-P10-REGIME-ROUTER-V3-SAFE-EXIT','strategy','JOINT_SURGE_V1','lease_token',p_token,
      'order', jsonb_build_object('market',symbol,'identifier',client_id,'side',side,'quantity',pending->'quantity',
        'type',case when side='BUY' then 'LIMIT' else 'MARKET' end)
        || case when side='BUY' then jsonb_build_object('price',pending->'referencePrice','time_in_force','IOC') else '{}'::jsonb end
        || case when venue='binance_futures' then jsonb_build_object('position_side','LONG','position_effect',
          case when side='BUY' then 'OPEN' else 'CLOSE' end) else '{}'::jsonb end)
        || case when venue='binance_futures' and side='BUY' then '{"leverage":3}'::jsonb else '{}'::jsonb end
    on conflict do nothing returning client_id
  ) select exists(select from inserted);
$$;

create function public.surge_trader_gateway_claim(p_token uuid, p_command jsonb)
returns boolean language sql security invoker set search_path = '' as $$
  with claimed as (
    update public.surge_trader_dispatch set claimed_at = clock_timestamp()
    where client_id = p_command->'order'->>'identifier' and lease_token = p_token
      and command = p_command and claimed_at is null and bound_at > clock_timestamp() - interval '8 seconds'
      and public.surge_trader_order_allowed(p_token)
    returning client_id
  ) select exists(select from claimed);
$$;

create function public.surge_trader_gateway_recheck(p_token uuid, p_command jsonb)
returns boolean language sql stable security invoker set search_path = '' as $$
  select public.surge_trader_can_run() and exists(
    select from public.surge_trader_dispatch d join public.surge_trader_runtime r on r.singleton
    where d.client_id = p_command->'order'->>'identifier' and d.command = p_command and d.lease_token = p_token
      and d.claimed_at > now() - interval '20 seconds' and r.lease_token = p_token and r.lease_until > now() + interval '1 second');
$$;

create function public.surge_trader_resume()
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.surge_trader_runtime where singleton and not live_enabled and lease_token is null
    and preflight_at >= clock_timestamp() - interval '2 minutes'
    and jsonb_array_length(order_state->'positions') = 0 for update;
  if not found then raise exception 'SURGE_FRESH_PAUSED_PREFLIGHT_REQUIRED'; end if;
  if exists(select from cron.job where active and jobname not in ('joint-surge-entry-scan','joint-surge-position-tick'))
    or (select count(*) from cron.job where jobname in ('joint-surge-entry-scan','joint-surge-position-tick') and not active) <> 2
    then raise exception 'SURGE_SCHEDULES_MUST_BE_PAUSED'; end if;
  update public.trading_settings set mode = 'LIVE_LIMITED', pause_new_entries = false, pause_lock_reason = null
    where id = 1 and mode = 'PAUSED' and pause_new_entries and pause_lock_reason = 'OPERATOR_PAUSE';
  if not found then raise exception 'SURGE_OPERATOR_PAUSE_REQUIRED'; end if;
  update public.surge_trader_runtime set live_enabled = true, updated_at = clock_timestamp() where singleton;
  if not public.surge_trader_can_run() then raise exception 'SURGE_TRADING_INTERLOCK_OPEN'; end if;
  perform cron.alter_job(jobid, active := true) from cron.job
    where jobname in ('joint-surge-entry-scan','joint-surge-position-tick');
  return true;
end;
$$;

revoke all on function public.surge_trader_auth(text), public.surge_trader_record_preflight(jsonb),
  public.surge_trader_bind_order(uuid,jsonb), public.surge_trader_gateway_claim(uuid,jsonb),
  public.surge_trader_gateway_recheck(uuid,jsonb), public.surge_trader_request_preflight(), public.surge_trader_resume()
  from public, anon, authenticated, service_role;
grant execute on function public.surge_trader_auth(text), public.surge_trader_record_preflight(jsonb),
  public.surge_trader_bind_order(uuid,jsonb), public.surge_trader_gateway_claim(uuid,jsonb),
  public.surge_trader_gateway_recheck(uuid,jsonb) to service_role;
