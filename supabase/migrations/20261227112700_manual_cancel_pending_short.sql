-- A signed cancellation is a distinct command. Only link exits actually
-- registered against the named manual entry, never all orders on a symbol.
create function public.manual_cancel_claim(p_command jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $fn$
declare
  original jsonb;
  linked jsonb;
  requested text := p_command#>>'{order,entry_identifier}';
  receipt text := p_command#>>'{order,identifier}';
begin
  if p_command->>'manual_order' is distinct from 'true'
    or p_command->>'action' is distinct from 'cancel_order'
    or p_command->>'exchange' is distinct from 'binance_futures'
    or p_command#>>'{order,type}' is distinct from 'CANCEL_SHORT_GROUP'
    or coalesce(receipt,'') !~ '^tb-manual-[A-Za-z0-9_-]{8,26}$'
    or not exists(select 1 from public.trading_settings where id=1 and mode='PAUSED' and pause_new_entries=true)
    or not exists(select 1 from public.surge_trader_runtime where singleton and live_enabled=false)
    or exists(select 1 from cron.job where active)
  then return null; end if;
  select command->'order' into original from public.manual_order_dispatches
   where identifier=requested and exchange='binance_futures' and command->>'action'='create_order'
    and command#>>'{order,market}'=p_command#>>'{order,market}'
    and command#>>'{order,identifier}'=requested and command#>>'{order,side}'='SELL'
    and command#>>'{order,position_side}'='SHORT' and command#>>'{order,position_effect}'='OPEN'
    and command#>>'{order,type}' in ('LIMIT','LIMIT_MAKER');
  if original is null then return null; end if;
  select coalesce(jsonb_agg(command->'order'),'[]'::jsonb) into linked
  from public.manual_order_dispatches
   where exchange='binance_futures' and command->>'action'='create_order'
    and command#>>'{order,market}'=original->>'market' and command#>>'{order,type}'='TAKE_PROFIT'
    and command#>>'{order,entry_identifier}'=requested
    and command#>>'{order,position_effect}'='CLOSE' and command#>>'{order,position_side}'='SHORT';
  insert into public.manual_order_dispatches(identifier,exchange,command)
    values(receipt,'binance_futures',p_command) on conflict do nothing;
  if not found then return null; end if;
  return jsonb_build_object('entry',original,'profits',linked);
end $fn$;
revoke all on function public.manual_cancel_claim(jsonb) from public,anon,authenticated;
grant execute on function public.manual_cancel_claim(jsonb) to service_role;

create function public.manual_cancel_authorize(
  p_key text,p_account text,p_owner uuid,p_fence bigint,p_command jsonb
) returns jsonb language sql security definer set search_path = '' as $fn$
  select jsonb_build_object('allowed',exists(
    select 1 from public.manual_order_dispatches d,public.v17_execution_lease l,
      public.trading_settings t,public.surge_trader_runtime s
    where p_account='binance_futures:futures' and length(p_key)>=16
      and d.identifier=p_command#>>'{order,identifier}' and d.command=p_command
      and d.exchange='binance_futures' and d.claimed_at>=clock_timestamp()-interval '90 seconds'
      and p_command->>'action'='cancel_order' and p_command->>'manual_order'='true'
      and p_command->>'exchange'='binance_futures' and p_command#>>'{order,type}'='CANCEL_SHORT_GROUP'
      and t.id=1 and t.mode='PAUSED' and t.pause_new_entries and s.singleton and not s.live_enabled
      and not exists(select 1 from cron.job where active)
      and l.singleton and l.owner=p_owner and l.fence=p_fence
      and l.postmaster_started_at=pg_postmaster_start_time()
      and l.expires_at>clock_timestamp()+interval '30 seconds'
  ))
$fn$;
revoke all on function public.manual_cancel_authorize(text,text,uuid,bigint,jsonb) from public,anon,authenticated;
grant execute on function public.manual_cancel_authorize(text,text,uuid,bigint,jsonb) to service_role;
