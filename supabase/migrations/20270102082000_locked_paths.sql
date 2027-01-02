insert into public.precision_route_rules(rule,policy) values ('locked-paths-1','{
"rule":"locked-paths-1","parent":"storyboard-1","manual_only":true,"horizons":[24,48],
"rules_ko":["같은 시각 최초 선정 결과를 고정하고 보고와 차트에 동일하게 사용한다. 원본 시각과 만기를 보존한다.",
"기존과 신규를 같은 1시간봉 프랙탈 전체의 공통 잔여 구간에서 비교한다. 학습과 최근 모두 개선하고 정확 McNemar 양측 검정에 22배 보정 후 5% 이내여야 한다.",
"기본 1시간 외 후보는 별도로 만기된 비중복 실측 평가도 전후반 모두 우위여야 한다. 우세 불명이면 유지하고 무효와 만료는 구분한다. 주문에 사용하지 않는다."]}'::jsonb);
create view public.precision_locked_paths with (security_invoker=true) as
select distinct on ((report#>>'{locked_paths,at}')::bigint)
 (report#>>'{locked_paths,at}')::bigint anchor_ms,run_id,report->'locked_paths' selection
from public.precision_runs
where report#>>'{locked_paths,rule}'='locked-paths-1'
and (report#>>'{locked_paths,at}')::bigint=floor(extract(epoch from as_of)/3600)::bigint*3600000
and (report->'locked_paths') ?& array['24','48']
order by (report#>>'{locked_paths,at}')::bigint,created_at,run_id;
create view public.precision_path_trials with (security_invoker=true) as
select f.anchor_ms,s.hours, f.anchor_ms+s.hours*3600000 as until_ms,
 (select jsonb_object_agg(k,v->'full') from jsonb_each(s.scores) e(k,v)) as hits
from public.precision_scenario_forecasts f join public.precision_scenario_scores s on f.run_id::text=s.origin;
revoke all on public.precision_locked_paths,public.precision_path_trials from public,anon,authenticated;
grant select on public.precision_locked_paths,public.precision_path_trials to service_role;
