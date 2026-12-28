insert into public.precision_route_rules(rule,policy) values ('wave-audit-1',
'{"base":"candle-route-1","minute_resolution":1,"quantiles":[0.1,0.25,0.5,0.75,0.9],"max_relative_price_error":0.005,"max_relative_time_error":0.25,"level_distance":0.001,
"rules_ko":["구간별 종가, 실제 최고·최저, 첫 발생 분과 순서, 최대 역행·순행폭, 저점 이후 반등폭을 분리한다. 동일 분봉 내 고저 순서는 미확정이다.",
"기존 학습과 최근 표본을 고정한다. 방향과 고저 순서의 전체 조합을 비교한다. 대표 사례는 학습 최빈 조합 안에서 가격 및 시간 거리 합이 최소인 실제 한 건이다.",
"시점별 가격, 발생 시간, 고저 순서를 동일 사례에서 함께 검증한다. 학습·최근 단독 1위 일치와 기존 종가 경로 검증 및 최근 동시 일치가 필요하다. 미달 시 예측선은 비워 둔다.",
"고저점과 피보나치, 지지저항, 매물대 중첩을 확인한다. 종가만 연결하거나 같은 입력을 다시 선정하지 않는다.",
"기존 전망은 신규 관측으로 검증 우위나 자료가 소실되거나 기한이 끝날 때 무효화한다. 변경 전후 기록과 변경 이유를 남긴다. 기한 후 실측 고저·종가·시간·순서 오차를 기록한다."]}');
create table public.precision_wave_audits (
 anchor_ms bigint primary key references public.precision_candle_routes(anchor_ms),
 rule text not null references public.precision_route_rules,
 run_id text not null unique references public.precision_runs,
 payload jsonb not null, revision jsonb not null
);
create table public.precision_wave_errors (
 anchor_ms bigint primary key references public.precision_wave_audits,
 checked_by text not null references public.precision_runs,
 observed jsonb not null
);
alter table public.precision_wave_audits enable row level security;
alter table public.precision_wave_errors enable row level security;
revoke all on public.precision_wave_errors,public.precision_wave_audits from public,anon,authenticated,service_role;
grant select on public.precision_wave_errors,public.precision_wave_audits to service_role;

create function public.precision_wave_result() returns trigger
language plpgsql security definer set search_path='' as $$
declare d jsonb:=new.report#>'{wave_audit,payload}'; t bigint:=(d->>'at')::bigint;
 c jsonb:=new.report#>'{candle_route,data}'; prior public.precision_wave_audits; oldrun public.precision_wave_audits;
 a jsonb:=new.report->'wave_actuals'; i int; lo int; hi int; v jsonb; p jsonb; errors jsonb;
begin
 if d is null then return new; end if;
 if (d->>'rule'='wave-audit-1' and d->'at'=c->'at' and d->'minutes'=c->'minutes' and d->'target'=c->'target'
  and jsonb_array_length(d->'cases')=jsonb_array_length(c->'train_peers')+jsonb_array_length(c->'recent_peers')
  and ((d->>'state' in ('unverified','insufficient') and d->'forecast'='[]')
  or (d->>'state'='verified' and c->>'state'='comparison' and d->'leaders'=d->'recent_leaders'
   and jsonb_array_length(d->'leaders')=1 and d#>>'{leaders,0}' not like '%?%' and (d#>>'{joint,1}')::int>0
   and jsonb_array_length(d->'forecast')=jsonb_array_length(d->'minutes')))) is not true then
  raise exception 'invalid wave verification'; end if;
 select * into prior from public.precision_wave_audits where anchor_ms<t order by anchor_ms desc limit 1;
 insert into public.precision_wave_audits values(t,d->>'rule',new.run_id,d,
  jsonb_build_object('previous',prior.run_id,'prior_leaders',prior.payload->'leaders','new_leaders',d->'leaders',
   'recent',d->'recent_leaders','joint',d->'joint','at',t,
   'reason',case when prior.run_id is null then '최초 검증' when d->>'state'='insufficient' then '표본 부족'
    when d->>'state'='unverified' then '전체 경로 검증 미충족'
    when prior.payload->'leaders'=d->'leaders' then '신규 확정봉과 동일 순서' else '신규 확정봉과 전체 순서 변경' end))
 on conflict(anchor_ms) do nothing;
 if not found and not exists(select 1 from public.precision_wave_audits where anchor_ms=t and payload=d) then raise exception 'wave already frozen'; end if;
 for oldrun in select w.* from public.precision_wave_audits w
   where (w.payload->>'target')::bigint<=t and w.anchor_ms>=(a->0->>0)::bigint
   and not exists(select 1 from public.precision_wave_errors e where e.anchor_ms=w.anchor_ms) loop
   errors:='[]';lo:=0;
   for i in 0..jsonb_array_length(oldrun.payload->'minutes')-1 loop
    hi:=(oldrun.payload->'minutes'->>i)::int;
    p:=oldrun.payload->'forecast'->i;
    with bars as (select ((z->>0)::bigint-oldrun.anchor_ms)/60000 as m,(z->>1)::numeric as h,
      (z->>2)::numeric as l,(z->>3)::numeric as cl from jsonb_array_elements(a) z
      where (z->>0)::bigint>=oldrun.anchor_ms+lo*60000 and (z->>0)::bigint<oldrun.anchor_ms+hi*60000),
     levels as (select max(h) h,min(l) l,max(cl) filter(where m=hi-1) cl,
        (array_agg(m order by h desc,m))[1] hm,(array_agg(m order by l,m))[1] lm
        from bars having count(distinct m)=hi-lo)
    select jsonb_build_object('high',h,'low',l,'close',cl,'high_min',hm,'low_min',lm,
       'high_error',h-(p->>'high')::numeric,'low_error',l-(p->>'low')::numeric,
       'close_error',cl-(p->>'close')::numeric,'high_min_error',hm-(p->>'high_min')::int,
       'low_min_error',lm-(p->>'low_min')::int,'order_match',
        case when hm<>lm then (case when hm<lm then 'HL' else 'LH' end)=p->>'order' end)
     into v from levels;
    if v is null then raise exception 'incomplete actuals';end if;
    errors:=errors||jsonb_build_array(v);lo:=hi;
   end loop;
   insert into public.precision_wave_errors values(oldrun.anchor_ms,new.run_id,errors) on conflict do nothing;
 end loop;
 return new;
end $$;
revoke all on function public.precision_wave_result() from public,anon,authenticated,service_role;
create trigger precision_wave_result after insert on public.precision_runs for each row execute function public.precision_wave_result();
