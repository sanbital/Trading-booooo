insert into public.precision_route_rules(rule,policy) values ('btc-fractal100-1',$p${
 "rule":"btc-fractal100-1",
 "parent":"paired-route-1",
 "market":"b:BTC",
 "manual_only":true,
 "bars":100,
 "days":720,
 "frames":{"1h":1,"4h":4,"1d":24},
 "clusters":4,
 "hourly_tolerance":0.005,
 "extrema_hours":2,
 "rules_ko":[
  "BTC 프랙탈 비교는 각 시간봉 최근 100개 확정봉을 기준으로 한다. 100봉과 유사 사례 수를 구분한다. 상위 봉 마감 이후 변화는 확정된 1시간 종가로만 보완한다.",
  "720일 내 같은 시각에서 궤적과 봉 형태를 변동성으로 정규화해 비교한다. 거리 1.75 이내, 48시간 간격, 학습 최대 70건과 최근 90일 최대 30건을 미래 조회 전에 고정한다.",
  "24시간 경로를 학습 표본에서만 네 군집으로 나누고 최대 군집 대표 사례를 고정한다. 엘리엇·피보나치·추세선·지지저항·봉 추정 매물대를 교차 확인한다.",
  "군집 비중·종료 상승 빈도·전체 경로 재현율을 별도로 보고한다. 전체 재현은 모든 시간 종가 오차 0.5% 이내 및 종가 고저 순서 일치와 시각 오차 각각 2시간 이내를 요구한다.",
  "같은 확정 시각의 최초 정상 보고를 재사용한다. 직전 대표 경로와 신규를 동일 표본·공통 잔여시간으로 비교하고 차이와 사유를 기록한다. 대표 사례는 분석용이며 기존 주 경로 및 주문 판단을 자동 변경하지 않는다."
 ]
}
$p$::jsonb);

create view public.precision_fractal100 with (security_invoker=true) as
select distinct on ((report#>>'{fractal100,at}')::bigint)
 (report#>>'{fractal100,at}')::bigint as anchor_ms,run_id,code_sha,report->'fractal100' as analysis
from public.precision_runs
where report#>>'{fractal100,rule}'='btc-fractal100-1'
and (report#>>'{fractal100,at}')::bigint = floor(extract(epoch from as_of)/3600)::bigint*3600000
and (report#>'{fractal100,frames}') ?& array['1h','4h','1d']
order by (report#>>'{fractal100,at}')::bigint,created_at,run_id;
revoke all on public.precision_fractal100 from public,anon,authenticated;
grant select on public.precision_fractal100 to service_role;
