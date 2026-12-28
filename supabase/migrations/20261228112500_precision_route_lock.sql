-- Additive to the immutable 1.4.0 policy. No trading grants.
create table public.precision_route_rules (
 rule text primary key, policy jsonb not null
);
insert into public.precision_route_rules values ('route-lock-1',
 '{"base":"precision-1.4.0","weights":"equal fields, equal groups and frames","flat_band":0.0008,"minutes":[60,240,720,1440],"minimum_train":30,"minimum_recent":10,
 "rules_ko":["동일 시점·시장·예측 구간은 같은 경로와 좌표로 고정한다. 지표별 기준과 가중치는 고정한다.",
 "개별 도달률 대신 전체 구간 종가 방향 순서를 비교한다. 학습과 최근 검증에서 같은 단독 1위가 아니면 좌표를 만들지 않는다.",
 "학습 경로 중 절대편차 합 최소인 실제 한 경로를 선택한다. 동률이면 좌표 사전순이다.",
 "무효화는 필수 근거 소실, 전체 경로 단독 우위 상실 또는 기한 만료다. 변경은 신규 시점과 전후 근거를 기록한다.",
 "재작도는 저장 좌표만 사용한다. 임의 경로, 개별 확률 연결, 표본 교체를 금지한다."]}');
create table public.precision_route_locks (
 market text not null, as_of timestamptz not null, minutes jsonb not null,
 rule text not null references public.precision_route_rules,
 run_id text not null references public.precision_runs,
 payload jsonb not null, evidence jsonb not null, revision jsonb not null,
 primary key(market,as_of,minutes)
);
alter table public.precision_route_rules enable row level security;
alter table public.precision_route_locks enable row level security;
revoke all on public.precision_route_rules,public.precision_route_locks from public,anon,authenticated,service_role;
grant select on public.precision_route_rules,public.precision_route_locks to service_role;

create function public.precision_save_route(rid text, p jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare r public.precision_runs; c jsonb; oldrow public.precision_route_locks; evidence_now jsonb;
 m text:=p->>'market'; mins jsonb:=p->'minutes'; why text; cfg jsonb;
begin
 select * into strict r from public.precision_runs where run_id=rid;
 select policy into strict cfg from public.precision_route_rules where rule='route-lock-1';
 select value into strict c from jsonb_array_elements(r.report->'candidates') where value->>'market'=m;
 if (p->>'rule'='route-lock-1' and r.policy_version=cfg->>'base'
    and p->>'checksum' ~ '^[a-f0-9]{64}$' and length(p->>'invalidation')>0
    and jsonb_array_length(mins)>0 and
    ((p->>'state' in ('insufficient','no_unique_lead') and p->'points'='[]' and p->'route'='null')
    or (p->>'state'='comparison' and c#>>'{metrics,integrated,state}'='ready'
    and jsonb_array_length(p->'points')=jsonb_array_length(mins)+1
    and p->>'route' ~ '^[UDF]+$' and length(p->>'route')=jsonb_array_length(mins)
    and not exists (select 1 from (values ('train'),('recent')) s(k)
       where coalesce((p->s.k->>(p->>'route'))::int,0) <=
        (select coalesce(max(value::int),0) from jsonb_each_text(p->s.k) where key<>p->>'route')
        or coalesce((select sum(value::int) from jsonb_each_text(p->s.k)),0) <
           case s.k when 'train' then 30 else 10 end)))) is not true then
   raise exception 'invalid route lock';
 end if;
 evidence_now:=jsonb_build_object('at',r.as_of,'live',c#>'{metrics,live}','cohort',p->'cohort',
   'state',p->'state','route',p->'route','train',p->'train','recent',p->'recent');
 perform pg_advisory_xact_lock(hashtextextended(m,0));
 select * into oldrow from public.precision_route_locks l where l.market=m and l.minutes=mins and l.as_of<r.as_of order by l.as_of desc limit 1;
 why:=case when oldrow.run_id is null then '최초 기록'
   when oldrow.payload->'route'=p->'route' then '동일 방향 · 새 기준 시각'
   when p->>'state'='insufficient' then '필수 자료 또는 표본 미충족'
   else '신규 표본의 전체 경로 단독 우위 변경' end;
 insert into public.precision_route_locks values(m,r.as_of,mins,p->>'rule',rid,p,evidence_now,
   jsonb_build_object('reason',why,'previous_run',oldrow.run_id,'previous',oldrow.evidence,'current',evidence_now))
 on conflict do nothing;
 if not found and not exists (select 1 from public.precision_route_locks l where l.market=m and l.minutes=mins
      and l.as_of=r.as_of and l.payload=p) then raise exception 'route already frozen'; end if;
end $$;
revoke all on function public.precision_save_route(text,jsonb) from public,anon,authenticated,service_role;

create function public.precision_capture_routes() returns trigger
language plpgsql security definer set search_path='' as $$
declare c jsonb;
begin
 if new.status <> 'ERROR' then
  for c in select value from jsonb_array_elements(new.report->'candidates') order by value->>'market' loop
   if (c#>'{route_lock,minutes}'='[60,240,720,1440]' and c#>>'{route_lock,market}'=c->>'market') is not true
   then raise exception 'missing route lock'; end if;
   perform public.precision_save_route(new.run_id,c->'route_lock');
  end loop;
 end if;
 return new;
end $$;
revoke all on function public.precision_capture_routes() from public,anon,authenticated,service_role;
create trigger precision_capture_routes after insert on public.precision_runs
for each row execute function public.precision_capture_routes();
