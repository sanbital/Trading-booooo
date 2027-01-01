insert into public.precision_route_rules(rule,policy) values ('paired-route-1',$policy${
  "rule": "paired-route-1",
  "parent": "hourly-fractal-wave-2",
  "manual_only": true,
  "alpha": 0.05,
  "min_train": 30,
  "min_recent": 10,
  "rules_ko": [
    "같은 종목·확정 시각은 최초 보고만 사용한다. 질문·진행봉·별도 그래프 생성으로 주 경로를 바꾸지 않는다.",
    "방향 가설 없이 1시간봉 프랙탈 표본을 먼저 고정한다. 동일한 현재 종가·과거 사례 전체·실현 구간·기존 24시간 만료시각으로 기존과 신규를 짝지어 비교한다. 최초 가격과 기한 및 이미 달성한 단계는 소급 변경하지 않는다.",
    "첫 지지와 저항 중 먼저 시험한 방향, 반대 구간, 후속 목표를 서로 다른 봉에서 순서대로 모두 충족해야 성공이다. 순서 불명·미도달·첫 반전 전 지지 하단 또는 저항 상단 종가 이탈은 실패로 분모에 남긴다.",
    "학습 30건과 최근 10건 이상, 두 구간 모두 신규 우세, 양측 정확 McNemar 검정 5% 이내에서만 교체한다. 복수 비교는 Bonferroni 보정한다. 우세 불명은 유지 또는 선정 보류, 기존 무효·완료·만료는 별도 종료하며 반대를 자동 채택하지 않는다.",
    "저장된 비교 보고에 기존·신규 목표, 직전 및 현재 전체 재현 건수와 분모·비율·변화 %p, 동일 표본 격차, 불확실성, 변경 근거와 시각을 명시한다. 비교 이력이 없으면 미산출로 표시한다. 전체 재현율은 실전 승률이 아니다. 주문과 분리한다."
  ]
}
$policy$::jsonb);

create view public.precision_route_history with (security_invoker=true) as
select market,anchor_ms,run_id,analysis->'comparison' as comparison
from public.precision_hourly_baseline
where analysis ? 'comparison';
revoke all on public.precision_route_history from public,anon,authenticated;
grant select on public.precision_route_history to service_role;
