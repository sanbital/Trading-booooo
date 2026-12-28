alter table public.single_transition_1228 add column if not exists writer_evidence jsonb;
grant update(writer_evidence) on public.single_transition_1228 to service_role;
notify pgrst,'reload schema';
-- Exact new manual bracket only. No replacement authority or standing exception.
create table if not exists stop_guard.bound_1228 (
  singleton boolean primary key default true check(singleton),
  terms jsonb not null, original jsonb not null, approved_at timestamptz default clock_timestamp()
);
revoke all on stop_guard.bound_1228 from public,anon,authenticated,service_role;
do $migration$
declare src text:=pg_get_functiondef('stop_guard.check_dispatch()'::regprocedure);
anchor text:='  if o->>''type''=''REPLACE_SHORT_EXITS'' then';
new_check text:=$guard$
  if new.identifier='tb-manual-6a4662e0d0e6c3726430' then
    if exists (
      select 1 from stop_guard.bound_1228 b join public.single_transition_1228 s
        on s.terms=b.terms and s.evidence=b.original
      where s.state='committed' and s.updated_at between clock_timestamp()-interval '30 seconds' and clock_timestamp()
        and clock_timestamp()<to_timestamp((b.terms->>'until')::bigint/1000)
        and (o->>'quantity')::numeric > 0 and jsonb_typeof(o->'quantity')='number'
        and new.exchange='binance_futures'
        and new.command=jsonb_build_object('manual_order',true,'action','create_order','exchange','binance_futures',
          'leverage',b.original->'leverage','order',jsonb_build_object(
            'identifier',new.identifier,'market',b.terms->'symbol','side','BUY','position_side','LONG',
            'position_effect','OPEN','type','LIMIT','time_in_force','FOK','price',b.terms->'price',
            'quantity',o->'quantity','stop_price',b.terms->'stop','target',b.terms->'profit','source',b.original->'algoId'))
    ) then return new; end if;
    raise exception 'MANUAL_BOUND_TERMS_MISMATCH';
  end if;
$guard$;
begin
  if strpos(src,'MANUAL_BOUND_TERMS_MISMATCH')>0 then return; end if;
  if strpos(src,anchor)=0 then raise exception 'STOP_GUARD_VERSION'; end if;
  execute replace(src,anchor,new_check||anchor);
end $migration$;
