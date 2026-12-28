create or replace function public.precision_capture_candle() returns trigger
language plpgsql security definer set search_path='' as $$
declare a jsonb:=new.report->'candle_route'; d jsonb:=a->'data'; t bigint:=(d->>'at')::bigint;
 prev public.precision_candle_routes; r text:=d->>'route'; k text; counts jsonb; n int;
begin
 if a is null then return new; end if;
 if (d->>'rule' in ('candle-route-1','fractal-first-1') and d->>'market'='b:BTC'
   and t=floor(extract(epoch from new.as_of)/900)::bigint*900000
   and d->'frames' ?& array['15m','1h','4h','1d']
   and case when d->>'rule'='fractal-first-1' then
      d->'aux_frames' ?& array['1m','5m'] and not (d->'frames' ?| array['1m','5m'])
      and new.report#>>'{fractal_first,payload,rule}'='fractal-first-1'
      and d->'minutes'=(select jsonb_agg((ms-t)/60000 order by ms) from
       (select (t+32400000)/86400000*86400000-32400000+3600000::bigint*h ms from unnest(array[23,33,47]) h) slots where ms>t)
     else d->'frames' ?& array['1m','5m'] end
   and (d->>'target')::bigint=t+(d->'minutes'->>-1)::bigint*60000
   and (d->>'target')::bigint=((t+32400000)/86400000*86400000+case when d->>'rule'='fractal-first-1' then 136800000 else 129600000 end)
   and a->>'checksum' ~ '^[0-9a-f]{64}$') is not true then raise exception 'invalid candle metadata'; end if;
 if d->>'state'='comparison' then
   if (r ~ '^[UDF]{2,3}$' and length(r)=jsonb_array_length(d->'minutes')
    and jsonb_array_length(d->'points')=length(r)+1) is not true then raise exception 'invalid comparison';end if;
   foreach k in array array['train','recent'] loop
     counts:=d->k;
     select sum(value::int) into n from jsonb_each_text(counts);
     if (n=jsonb_array_length(d->(k||'_peers')) and n>=case k when 'train' then 30 else 10 end
      and (counts->>r)::int>coalesce((select max(value::int) from jsonb_each_text(counts) where key<>r),0))
      is not true then raise exception 'no unique lead'; end if;
   end loop;
 elsif (d->>'state' in ('insufficient','no_unique_lead') and d->'points'='[]' and d->'route'='null') is not true then
   raise exception 'invalid route';
 end if;
 perform pg_advisory_xact_lock(88736123);
 select * into prev from public.precision_candle_routes where anchor_ms<t order by anchor_ms desc limit 1;
 insert into public.precision_candle_routes values(t,d->>'rule',new.run_id,d,a->'auxiliary',
   jsonb_build_object('previous',prev.run_id,'previous_route',prev.payload->'route','new_route',r,
    'as_of',new.as_of,'state',d->'state','train',d->'train','recent',d->'recent',
    'reason',case when prev.run_id is null then '최초 분석' when r is null then d->>'state'
      when prev.payload->>'route'=r then '신규 확정봉 · 동일 방향' else '신규 확정봉과 표본의 단독 우위 변경' end))
 on conflict(anchor_ms) do nothing;
 if not found and not exists(select 1 from public.precision_candle_routes where anchor_ms=t and payload=d)
 then raise exception 'changed candle route';end if;
 return new;
end $$;
create or replace function public.precision_conditional_capture() returns trigger
language plpgsql security definer set search_path='' as $$
declare p jsonb:=new.report#>'{conditional,payload}'; sig text:=new.report#>>'{conditional,checksum}';
 w jsonb:=new.report#>'{wave_audit,payload}'; s text; q jsonb; m jsonb; f jsonb; k text;
begin
 if p is null then return new; end if;
 if (p->>'rule'='conditional-1' and p->'at'=w->'at' and p->'target'=w->'target'
   and sig ~ '^[a-f0-9]{64}$' and p->'waves' ?& array['15m','1h','4h','1d']
   and (new.report#>>'{candle_route,data,rule}'='fractal-first-1' or p->'waves' ?& array['1m','5m'])) is not true
 then raise exception 'incomplete conditional';end if;
 foreach s in array array['support','resistance'] loop
  q:=p->s;
  if q->>'state'='no_confluence' then continue;end if;
  if (jsonb_array_length(q->'events')=jsonb_array_length(w->'cases') and q#>'{fixed,all,n}'=to_jsonb(jsonb_array_length(w->'cases'))) is not true
    then raise exception 'peer set';end if;
  foreach k in array array['all','train','recent'] loop
   f:=q->'fixed'->k;
   if ((f->>'n')::int=coalesce((select sum(value::int) from jsonb_each_text(f->'counts')),0)
     and (f->>'hits')::int=(f->>'n')::int-coalesce((f#>>'{counts,miss}')::int,0)) is not true
    then raise exception 'event denominator';end if;
  end loop;
  m:=q->'model';
  if jsonb_typeof(m->'estimate')='object' and
    ((m->>'train_hits')::int>=30 and (m->>'recent_hits')::int>=10 and (m->>'brier')::numeric<(m->>'baseline')::numeric)
     is not true then raise exception 'unverified estimate';end if;
 end loop;
 insert into public.precision_conditionals values((p->>'at')::bigint,p->>'rule',new.run_id,p,sig) on conflict(anchor_ms) do nothing;
 if not found and not exists(select 1 from public.precision_conditionals where anchor_ms=(p->>'at')::bigint and payload=p)
 then raise exception 'conditional changed';end if;
 return new;
end $$;
create table public.precision_fractal_checks (
 anchor_ms bigint primary key references public.precision_candle_routes,
 run_id text unique not null references public.precision_runs,
 rule text not null references public.precision_route_rules,
 payload jsonb not null, checksum text not null
);
alter table public.precision_fractal_checks enable row level security;
revoke all on public.precision_fractal_checks from public,anon,authenticated,service_role;
grant select on public.precision_fractal_checks to service_role;
create function public.precision_store_fractal() returns trigger
language plpgsql security definer set search_path='' as $$
declare f jsonb:=new.report#>'{fractal_first,payload}'; c jsonb:=new.report#>'{candle_route,data}'; t bigint:=(f->>'at')::bigint;
begin
 if c->>'rule' is distinct from 'fractal-first-1' then return new;end if;
 if (f->>'rule'='fractal-first-1' and f->'at'=c->'at' and f->'target'=c->'target'
    and f->'frames'='["15m","1h","4h","1d"]'::jsonb
    and f->'frame_checks' ?& array['15m','1h','4h','1d']
    and f->'levels' ?& array['support','resistance']
    and new.report#>>'{fractal_first,checksum}' ~ '^[a-f0-9]{64}$'
    and new.report#>>'{wave_audit,payload,state}' in ('verified','insufficient','unverified')
    and new.report#>>'{conditional,payload,rule}'='conditional-1') is not true then raise exception 'incomplete four-frame proof'; end if;
 if new.report#>>'{wave_audit,payload,state}'='verified' and (
   (f#>>'{tape,count}')::int>0 and (f#>>'{tape,end}')::bigint<t and (f#>>'{tape,start}')::bigint>=t-3600000
   and f#>>'{levels,support,state}' in ('held','broken') and f#>>'{levels,resistance,state}' in ('held','broken')) is not true
 then raise exception 'missing observed reaction'; end if;
 insert into public.precision_fractal_checks values(t,new.run_id,f->>'rule',f,new.report#>>'{fractal_first,checksum}') on conflict(anchor_ms) do nothing;
 if not found and not exists(select 1 from public.precision_fractal_checks where anchor_ms=t and payload=f)
 then raise exception 'fractal already frozen';end if;
 return new;
end $$;
revoke all on function public.precision_store_fractal() from public,anon,authenticated,service_role;
create trigger precision_store_fractal after insert on public.precision_runs for each row execute function public.precision_store_fractal();
