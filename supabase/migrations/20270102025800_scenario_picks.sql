insert into public.precision_route_rules(rule,policy) values ('btc-scenario-picks-1',$policy${
  "rule":"btc-scenario-picks-1",
  "parent":"btc-fractal100-1",
  "market":"b:BTC",
  "mode":"shadow",
  "horizons":[24,48],
  "manual_only":true,
  "rules_ko":[
    "매 시점 BTC 확정 100봉의 1시간·4시간·일봉을 동일 시점에서 비교한다. 상위 봉이 끝나기 전에는 직전 확정봉만 사용한다.",
    "기존 세 프레임을 대조군으로 유지한다. 동시점 결합, 모멘텀, 고저점 거리와 경과시간, 변동성, 거래량 압력, 전체 결합의 여섯 후보를 주문과 분리해 병행 기록한다.",
    "24시간과 48시간 각각 예측 원본을 고정한다. 만기 이후 전체 종가 경로와 실제 고저가·발생시각·순서·진폭·종착가를 대조한다. 시간 종가 오차 0.5% 및 종가 극점 시차 2시간 기준을 완화하지 않는다.",
    "현재가 상하 1 ATR 선도달을 별도 검증한다. 동일 봉에서 양쪽이 닿으면 순서 불명으로 남긴다. 시장 방향 또는 군집 비중을 전체 경로 적중률로 대체하지 않는다.",
    "기존 주 경로는 자동 교체하지 않는다. 동일 시점 검증에서 전후반 모두 개선되고 후보 수와 기한을 보정한 유의확률 5% 이내일 때만 교체 검토가 가능하다."
  ]
}
$policy$::jsonb);
-- First successful forecast per hour, immutable replay inputs. Private service only.
create view public.precision_scenario_forecasts with (security_invoker=true) as
select distinct on ((report#>>'{scenario_picks,at}')::bigint)
 (report#>>'{scenario_picks,at}')::bigint anchor_ms,
 run_id,code_sha,report->'scenario_picks' forecast
from public.precision_runs
where report#>>'{scenario_picks,rule}'='btc-scenario-picks-1'
and (report#>>'{scenario_picks,at}')::bigint=floor(extract(epoch from as_of)/3600)::bigint*3600000
and (report#>'{scenario_picks,models}') ?& array['1h','4h','1d','joint','flow','swing','regime','pressure','combined']
order by (report#>>'{scenario_picks,at}')::bigint,created_at,run_id;

create view public.precision_scenario_scores with (security_invoker=true) as
select distinct on (s->>'origin',(s->>'hours')::int)
 s->>'origin' origin,(s->>'hours')::int hours,s->'scores' scores,r.run_id scored_by
from public.precision_runs r
cross join lateral jsonb_array_elements(r.report->'scenario_scores') s
where r.report ? 'scenario_scores'
and (s->>'at')::bigint+(s->>'hours')::int*3600000<=extract(epoch from r.as_of)*1000
order by s->>'origin',(s->>'hours')::int,r.created_at,r.run_id;

create view public.precision_scenario_pending with (security_invoker=true) as
select f.*,h.hours,anchor_ms+h.hours*3600000 until_ms
from public.precision_scenario_forecasts f cross join (values (24),(48)) as h(hours)
where not exists (select 1 from public.precision_scenario_scores s
 where s.origin=f.run_id and s.hours=h.hours);

revoke all on public.precision_scenario_forecasts, public.precision_scenario_scores,
 public.precision_scenario_pending from public,anon,authenticated;
grant select on public.precision_scenario_forecasts, public.precision_scenario_scores,
 public.precision_scenario_pending to service_role;
