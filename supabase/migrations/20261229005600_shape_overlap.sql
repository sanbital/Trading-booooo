insert into public.precision_route_rules(rule, policy) values ('shape-overlap-1',$policy${
  "scope": "BTC",
  "parent": "fractal-first-1",
  "required_frames": [
    "15m",
    "1h",
    "4h",
    "1d"
  ],
  "lags": [
    1,
    3,
    6,
    12,
    24,
    48,
    72
  ],
  "max_rmse_per_frame": 1.75,
  "min_frames": 2,
  "min_families": 2,
  "zone_tolerance": 0.001,
  "rules_ko": [
    "1. BTC 시나리오는 15분·1시간·4시간·일봉 각각에서 확정 가격 궤적부터 비교한다. 변동성으로 정규화한 1·3·6·12·24·48·72봉 수익률의 평균제곱근오차가 네 시간봉에서 각각 1.75 이하인 후보를 고정한다. 어느 한 시간대의 불일치도 다른 시간대 평균으로 상쇄하지 않는다.",
    "2. 후보 고정 후 현재와 과거에 동일하게 엘리엇 파동의 위치·방향·대안·무효화선, 피보나치 되돌림·확장, 지지·저항, 매물대, 추세·패턴·캔들·거래량을 대조한다. 실패·미도달·순서 불명도 보존한다.",
    "3. 모든 시간대를 검사하고 가격 중심의 ±0.1% 이내에서 두 시간대 이상과 두 근거 종류 이상이 겹치는 구간만 후보로 삼는다. 시간대 수, 근거 종류 수, 현재가와의 거리 순으로 정렬한다. 봉 추정 매물대와 최근 한 시간 실제 체결·반응을 구분한다.",
    "4. 파동 유보·충돌, 실제 반응 미확인, 최근 조건부 검증 부족, 고저점의 순서·가격·시간 재현 검증 미통과 시 단일 유력 파동과 BTC 신규 추천을 보류한다. 방향은 분석 엔진이 판단한다. 검증 통과 전에는 시간대별 분포와 관찰 빈도만 제시한다. 기존 26항목 검증·손절 고정·수동 주문 규칙을 유지한다."
  ]
}$policy$::jsonb);

create function public.precision_check_shape_overlap() returns trigger
language plpgsql set search_path='' as $$
declare
 d jsonb:=new.report#>'{candle_route,data}';
 p jsonb:=d->'shape_selection';
 f jsonb:=new.report#>'{fractal_first,payload}';
 v jsonb;
 side text;
begin
 if d is null or d->>'rule' is distinct from 'fractal-first-1' then return new; end if;
 if (p->>'rule'='shape-overlap-1' and f->>'shape_rule'=p->>'rule'
     and p->>'checksum' ~ '^[0-9a-f]{64}$'
     and jsonb_typeof(f->'blockers')='array'
     and jsonb_array_length(p->'selected')=jsonb_array_length(d->'train_peers')+jsonb_array_length(d->'recent_peers')
     and (p->>'count')::int>=jsonb_array_length(p->'selected')) is not true
 then raise exception 'missing price pattern selection'; end if;
 for v in select value from jsonb_array_elements(p->'selected') loop
   if (v->'rmse' ?& array['15m','1h','4h','1d'] and not exists(
      select 1 from jsonb_each(v->'rmse') x where jsonb_typeof(x.value)<>'number'
       or (x.value::text)::numeric not between 0 and 1.75)) is not true
   then raise exception 'invalid frame distance'; end if;
 end loop;
 foreach side in array array['support','resistance'] loop
   v:=f->'levels'->side;
   if v->>'state' is distinct from 'no_confluence' and
     ((select count(distinct value) from jsonb_array_elements_text(v->'frames') where value in ('15m','1h','4h','1d'))<2
       or (select count(distinct value) from jsonb_array_elements_text(v->'families'))<2)
   then raise exception 'missing independent overlap'; end if;
 end loop;
 if new.report#>>'{wave_audit,payload,state}'='verified' and f->'blockers'<>'[]'::jsonb
 then raise exception 'unverified overlap'; end if;
 return new;
end $$;
revoke all on function public.precision_check_shape_overlap() from public,anon,authenticated,service_role;
create trigger precision_check_shape_overlap before insert on public.precision_runs
for each row execute function public.precision_check_shape_overlap();
