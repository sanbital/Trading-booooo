insert into public.precision_route_rules(rule,policy) values ('candle-route-1',
'{"scope":"BTCUSDT USD-M research only","base":"route-lock-1","frames":["1m","5m","15m","1h","4h","1d"],
"families":["fib","gann","profile","structure","pattern","momentum","volume","wave","path"],
"history_days":720,"min_gap_hours":48,"holdout_days":90,"min_train":30,"min_recent":10,"max_train":70,"max_recent":30,"max_rms":1.75,
"flat_band":0.0008,"kst_hours":[23,33,45],
"rules_ko":["봉 기반 프랙탈 연구와 주문 검증은 분리한다. 거래 권한과 기존 손절은 변경하지 않는다.",
"15분 확정 시점마다 과거 같은 시각의 6개 시간대 봉을 재계산한다. 종가 이후 자료는 표본 선정에 쓰지 않는다.",
"엘리엇 판별 유보도 상태다. 유보끼리는 거리 0, 후보와 유보는 2다. 원자료 결측은 유보가 아니다.",
"기술 지표군과 시간대는 동일 가중치로 비교한다. 과거 호가·수급·시장환경 관측을 요구하지 않는다. 실시간 보조 자료와 결측은 별도 기록한다.",
"전체 구간 종가 순서가 학습과 최근 모두 단독 1위인 경우에만 대표 경로를 고정한다. 일치하는 학습 사례 중 절대거리 합 최소인 한 건을 쓴다. 개별 도달률 조합과 사후 기준 변경을 금지한다.",
"동일 시점은 저장된 좌표만 재작도한다. 신규 관측의 단독 우위 상실, 자료 부족, 기한 만료 시 기존 전망을 무효화하고 변경 근거를 기록한다."]}');
create table public.precision_candle_routes (
 anchor_ms bigint primary key,
 rule text not null references public.precision_route_rules,
 run_id text unique not null references public.precision_runs,
 payload jsonb not null, auxiliary jsonb not null, revision jsonb not null
);
alter table public.precision_candle_routes enable row level security;
revoke all on public.precision_candle_routes from public,anon,authenticated,service_role;
grant select on public.precision_candle_routes to service_role;

create function public.precision_capture_candle() returns trigger
language plpgsql security definer set search_path='' as $$
declare a jsonb:=new.report->'candle_route'; d jsonb:=a->'data'; t bigint:=(d->>'at')::bigint;
 prev public.precision_candle_routes; r text:=d->>'route'; k text; counts jsonb; n int;
begin
 if a is null then return new; end if;
 if (d->>'rule'='candle-route-1' and d->>'market'='b:BTC'
   and t=floor(extract(epoch from new.as_of)/900)::bigint*900000
   and d->'frames' ?& array['1m','5m','15m','1h','4h','1d']
   and (d->>'target')::bigint=t+(d->'minutes'->>-1)::bigint*60000
   and (d->>'target')::bigint=((t+32400000)/86400000*86400000+129600000)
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
revoke all on function public.precision_capture_candle() from public,anon,authenticated,service_role;
create trigger precision_capture_candle after insert on public.precision_runs for each row execute function public.precision_capture_candle();
