-- An exact client identifier can be dispatched only once, even if a workflow
-- is rerun or an HTTP acknowledgement is lost. The ledger is service-only.
create table public.manual_order_dispatches (
  identifier text primary key,
  exchange text not null check (exchange in ('upbit', 'binance_futures')),
  command jsonb not null,
  claimed_at timestamptz not null default clock_timestamp(),
  check (identifier ~ '^tb-manual-[A-Za-z0-9_-]{8,26}$')
);
alter table public.manual_order_dispatches enable row level security;
revoke all on public.manual_order_dispatches from public, anon, authenticated;
grant select, insert on public.manual_order_dispatches to service_role;

create function public.manual_order_claim(p_command jsonb)
returns boolean language plpgsql security definer set search_path = '' as $fn$
declare
  claimed integer;
begin
  if p_command->>'manual_order' is distinct from 'true'
    or p_command->>'action' is distinct from 'create_order'
    or p_command->>'exchange' not in ('upbit', 'binance_futures')
    or p_command#>>'{order,identifier}' !~ '^tb-manual-[A-Za-z0-9_-]{8,26}$'
    or not exists(select 1 from public.trading_settings
      where id=1 and mode='PAUSED' and pause_new_entries=true)
    or not exists(select 1 from public.surge_trader_runtime
      where singleton and live_enabled=false)
    or exists(select 1 from cron.job where active)
  then return false;
  end if;
  insert into public.manual_order_dispatches(identifier, exchange, command)
  values(p_command#>>'{order,identifier}', p_command->>'exchange', p_command)
  on conflict do nothing;
  get diagnostics claimed = row_count;
  return claimed = 1;
end $fn$;
revoke all on function public.manual_order_claim(jsonb) from public, anon, authenticated;
grant execute on function public.manual_order_claim(jsonb) to service_role;

create or replace function public.manual_gateway_authorize(
  p_key text, p_account text, p_owner uuid, p_fence bigint, p_command jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $fn$
declare
  lease public.v17_execution_lease%rowtype;
  settings public.trading_settings%rowtype;
  runtime public.surge_trader_runtime%rowtype;
  reason text;
  observed_at timestamptz := clock_timestamp();
begin
  select * into lease from public.v17_execution_lease where singleton;
  select * into settings from public.trading_settings where id = 1;
  select * into runtime from public.surge_trader_runtime where singleton;
  if p_account is distinct from 'binance_futures:futures'
    or p_command->>'exchange' is distinct from 'binance_futures'
    or p_command->>'manual_order' is distinct from 'true'
    or p_command->>'action' is distinct from 'create_order'
    or p_key is null or length(p_key) < 16
  then reason := 'MANUAL_COMMAND_INVALID';
  elsif settings.mode is distinct from 'PAUSED' or settings.pause_new_entries is distinct from true
    or runtime.live_enabled is distinct from false
    or exists(select 1 from cron.job where active)
  then reason := 'AUTOMATION_NOT_PAUSED';
  elsif not exists(select 1 from public.manual_order_dispatches
    where identifier = p_command#>>'{order,identifier}' and command = p_command)
  then reason := 'MANUAL_CLAIM_MISSING';
  elsif lease.owner is distinct from p_owner or lease.fence is distinct from p_fence
  then reason := 'WRITER_OWNER_OR_FENCE_MISMATCH';
  elsif lease.postmaster_started_at is distinct from pg_postmaster_start_time()
  then reason := 'WRITER_RESTART_FENCED';
  elsif lease.expires_at <= observed_at + interval '30 seconds'
  then reason := 'WRITER_LEASE_TOO_SHORT';
  elsif p_command#>>'{order,identifier}' !~ '^tb-manual-[A-Za-z0-9_-]{8,26}$'
    or p_command#>>'{order,market}' !~ '^[A-Z0-9]{1,24}USDT$'
    or p_command#>>'{order,position_side}' not in ('LONG', 'SHORT')
    or p_command#>>'{order,position_effect}' not in ('OPEN', 'CLOSE')
  then reason := 'MANUAL_ORDER_INVALID';
  end if;
  return jsonb_build_object('allowed', reason is null, 'reason', reason,
    'validated_at', observed_at, 'owner', p_owner, 'fence', p_fence);
end $fn$;
