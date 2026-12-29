insert into public.precision_route_rules(rule,policy) values ('hourly-fractal-wave-2',$policy${
  "rule": "hourly-fractal-wave-2",
  "priority": "primary_analysis_report",
  "scope": "BTC_and_altcoins",
  "timeframe": "1h",
  "requires_score": false,
  "requires_pair_consensus": false,
  "manual_only": true,
  "entry_decision": "user",
  "rules_ko": [
    "BTC와 알트의 기본 분석 보고는 이 슈퍼규칙을 우선한다. 기존 점수와 4시간·30분 방향 일치 여부로 1시간봉 분석을 생략하지 않는다. 추천 승인과 주문 검증은 별도로 유지한다.",
    "거래소·종목·한국 시간 기준 시각·예측 기한을 명시한다. 1시간 확정봉으로 현재와 과거의 가격 궤적을 비교한다. 롱·숏·돌파·반전 등 가설 없이 유사 사례를 먼저 고정한다. 진행 중인 봉과 현재가는 구분한다.",
    "고정한 사례의 이후 움직임에서 기한별 상승·횡보·하락 빈도와 추세를 추정한다. 기준과 표본 수를 밝히고 실패·미도달 사례를 포함한다. 결과를 본 후 유사 사례를 바꾸지 않는다.",
    "엘리엇 파동으로 전체 움직임의 출발 시각과 가격, 완료된 1~5파 또는 ABC 조정의 각 시작·종료 지점, 현재 몇 파인지와 남은 여력을 분석한다. 해석이 불명확하면 대안과 각 해석의 무효화 조건을 밝힌다.",
    "피보나치 되돌림·확장 기준점과 지지선·저항선·추세선·매물대가 겹치는 구간을 확인한다. 진행 중인 파동의 예상 종료 가격대와 시간대, 다음 조정 및 후속 파동을 추정한다. 봉 기반 매물대 추정과 실제 체결 근거를 구분한다.",
    "파동 중간 진입과 다음 눌림·반등의 매수·매도 후보 구간, 목표와 무효화 가격을 근거와 함께 제시한다. 각 목표의 기한 내 실제 도달 건수·분모·비율을 표시한다. 전체 경로는 순서대로 재현한 빈도만 사용한다. 근거가 부족한 값은 산출 불가로 표시한다.",
    "한국어로 결론부터 간결하게 보고한다. 한국 시간과 가격을 표시한 플레인 텍스트 파동 그래프에서 관측·현재·조건부 예상을 구분하고 매수·매도 후보를 표로 정리한다. 예시 가격은 재사용하지 않는다.",
    "파동 중간을 포함한 진입 여부는 사용자가 결정한다. 분석은 주문 지시가 아니다. 자동매매는 끈 상태로 유지한다. 사용자 명시 지시가 있는 경우에만 수동 주문 경로를 사용한다. 기존 손절 고정 규칙을 유지한다.",
    "질문은 설명 범위만 바꾼다. 거래소·종목과 1시간 확정 시각이 같으면 Supabase precision_hourly_baseline의 최초 정상 분석을 사용한다. 기준가격·기한·방법·유사 사례 목록과 분모·확률·파동 해석·목표·무효화 조건·결론을 고정한다.",
    "상승·하락·몇 파인지 묻거나 사용자가 의견을 제시해도 조건 추가, 시간봉 교체, 표본 축소·교체, 확률 재계산과 방향 변경을 금지한다. 최초 분석에서 산출하지 않은 수치는 미산출로 밝힌다. 별도 실험을 명시적으로 요청받으면 원본과 분리한다.",
    "진행봉은 현재가와 기존 경로의 일치 여부만 별도 표시한다. 새 1시간봉이 확정되면 재분석한다. 그 전에 최초 보고에 명시된 무효화 조건이 실제 충족되면 해당 가설만 무효로 표시하고 근거와 시각을 기록한다. 종가 조건은 장중 접촉으로 충족되지 않는다. 반대 방향을 자동 채택하지 않는다.",
    "답변 오류가 확인되면 원본을 보존하고 오류와 정정 근거를 명시한다. 기준 분석 조회 실패 시 임의 재구성하지 않는다. 해당 시각의 최초 분석이 없을 때만 새로 생성한다."
  ],
  "parent": "hourly-fractal-wave-1",
  "fixed_key": [
    "market",
    "at"
  ]
}$policy$::jsonb);

-- Keep prior anchors readable when the reporting policy changes.
create or replace view public.precision_hourly_wave with (security_invoker=true) as
 select r.run_id,r.as_of,r.code_sha,x.key as market,x.value as analysis
 from public.precision_runs r
 cross join lateral jsonb_each(r.report->'hourly_wave') x
 where x.value->>'rule' in ('hourly-fractal-wave-1','hourly-fractal-wave-2')
 and x.value->'manual_only'='true'::jsonb;

create view public.precision_hourly_baseline with (security_invoker=true) as
 select distinct on (w.market,(w.analysis->>'at')::bigint)
 w.market, (w.analysis->>'at')::bigint as anchor_ms, w.run_id, w.code_sha,
 w.analysis - 'live' - 'live_at' as analysis
 from public.precision_hourly_wave w
 join public.precision_runs r on r.run_id=w.run_id
 where not (w.analysis ? 'error')
 and w.analysis ?& array['at','closed','accepted','locked','n','trend','wave','structure','ordered']
 and (w.analysis->>'at')::bigint=floor(extract(epoch from w.as_of)/3600)::bigint*3600000
 order by w.market,(w.analysis->>'at')::bigint,r.created_at,w.run_id;
revoke all on public.precision_hourly_baseline from public,anon,authenticated;
grant select on public.precision_hourly_baseline to service_role;
