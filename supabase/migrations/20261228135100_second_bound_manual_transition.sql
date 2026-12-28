create table public.single_transition_1228b(
  id boolean primary key default true check(id),
  terms jsonb not null,
  state text not null default 'inspect',
  evidence jsonb, detail text, updated_at timestamptz default now()
);
alter table public.single_transition_1228b enable row level security;
revoke all on public.single_transition_1228b from public, anon, authenticated,service_role;
grant select,update(state,evidence,detail,updated_at) on public.single_transition_1228b to service_role;
alter table public.single_transition_1228b add column writer_evidence jsonb;
grant update(writer_evidence) on public.single_transition_1228b to service_role;
notify pgrst,'reload schema';
-- Exact new manual bracket only. No replacement authority or standing exception.
create table stop_guard.bound_1228b (
  singleton boolean primary key default true check(singleton),
  terms jsonb not null, original jsonb not null, approved_at timestamptz default clock_timestamp()
);
revoke all on stop_guard.bound_1228b from public,anon,authenticated,service_role;
do $migration$
declare src text:=pg_get_functiondef('stop_guard.check_dispatch()'::regprocedure);
anchor text:='  if o->>''type''=''REPLACE_SHORT_EXITS'' then';
new_check text:=$guard$
  if new.identifier='tb-manual-befd8b77d75e4e73a2d3' then
    if exists (
      select 1 from stop_guard.bound_1228b b join public.single_transition_1228b s
        on s.terms=b.terms and s.evidence=b.original
      where s.state='committed' and s.updated_at between clock_timestamp()-interval '30 seconds' and clock_timestamp()
        and clock_timestamp()<to_timestamp((b.terms->>'until')::bigint/1000)
        and (o->>'quantity')::numeric > 0 and jsonb_typeof(o->'quantity')='number'
        and new.exchange='binance_futures'
        and new.command=jsonb_build_object('manual_order',true,'action','create_order','exchange','binance_futures',
          'leverage',b.original->'leverage','order',jsonb_build_object(
            'identifier',new.identifier,'market',b.terms->'symbol','side','BUY','position_side','LONG',
            'position_effect','OPEN','type','LIMIT','time_in_force','GTC','price',b.terms->'price',
            'quantity',o->'quantity','stop_price',b.terms->'stop','target',b.terms->'profit','source',b.original->'algoId'))
    ) then return new; end if;
    raise exception 'MANUAL_BOUND_TERMS_MISMATCH';
  end if;
$guard$;
begin
  if strpos(src,anchor)=0 then raise exception 'STOP_GUARD_VERSION'; end if;
  execute replace(src,anchor,new_check||anchor);
end $migration$;
