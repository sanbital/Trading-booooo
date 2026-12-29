insert into public.precision_route_rules(rule,policy) values ('neutral-fractal-1',$policy${
  "scope": "precision",
  "parent": "shape-overlap-1",
  "order": [
    "closed_prices",
    "freeze_matches",
    "technical_validation",
    "freeze_peers",
    "read_outcomes",
    "infer_direction",
    "risk_gates"
  ],
  "rules_ko": [
    "1. 기준 시각과 검증 기한을 고정하고 각 시점 직전의 확정봉만 쓴다. 롱·숏·횡보·돌파·반전·목표가를 검색 조건으로 입력하지 않는다.",
    "2. 15분·1시간·4시간·일봉의 가격 궤적만으로 유사 사례를 순위화한다. BTC는 기존 7개 시차, 시간봉별 RMSE 1.75 이하, 네 오차의 제곱평균제곱근 순으로 선정한다. 시점 간격 48시간, 학습 최대 70건, 최근 최대 30건으로 목록을 먼저 고정한다.",
    "3. 고정된 목록에서만 엘리엇·피보나치·매물대·지지저항·추세·캔들·거래량 등 기술 조건을 대조한다. 탈락 사례의 대체와 순위 변경은 금지한다. 검증을 통과한 목록도 고정한다.",
    "4. 이후 가격은 목록 고정 뒤에만 읽는다. 모든 상승·횡보·하락과 도달 실패를 보존한다. 방향별 빈도는 ±0.08%를 횡보로 하며 학습 30건·최근 10건 이상에서 단독 최빈 방향이 일치할 때만 해당 기한의 방향을 표시한다. 동률·불일치·자료 부족·횡보는 진입하지 않는다. 1시간 통계와 24시간 계획을 구분한다.",
    "5. 그 다음 전체 경로·중간 고저점·실제 체결 반응·비용 차감 기대값·기존 26항목을 검증한다. 단일 방향 통계로 검증을 대체하지 않는다. 미통과 시 신규 추천을 보류하고 승인 거래가 없으면 승률과 거래당 기대값은 산출 불가로 보고한다. 손절 고정·수동 주문 원칙을 유지한다."
  ]
}$policy$::jsonb);

create function public.precision_check_neutral() returns trigger
language plpgsql set search_path='' as $$
declare
 d jsonb:=new.report#>'{candle_route,data}';
 p jsonb:=d->'shape_selection';
 c jsonb;
 v jsonb;
 locked jsonb;
 i integer;
begin
 if d is not null then
  if (p->>'protocol'='neutral-fractal-1' and p->'order'='["closed_prices", "freeze_matches", "technical_validation", "freeze_peers", "read_outcomes", "infer_direction", "risk_gates"]'::jsonb
   and p->>'lock_digest' ~ '^[0-9a-f]{64}$'
   and p->>'peer_digest'=new.report#>>'{fractal_first,payload,peers}'
   and jsonb_array_length(p->'locked')=2
   and jsonb_typeof(p->'rejected')='array') is not true then
    raise exception 'missing neutral cohort proof';
  end if;
  for i in 0..1 loop
    locked:=p->'locked'->i;
    v:=case when i=0 then d->'train_peers' else d->'recent_peers' end;
    if (jsonb_typeof(locked)='array' and jsonb_array_length(locked)<=case when i=0 then 70 else 30 end
       and v=coalesce((select jsonb_agg(x.value order by x.ord)
        from jsonb_array_elements(locked) with ordinality x(value,ord)
        where not (p->'rejected' @> jsonb_build_array(x.value->1))),'[]'::jsonb)) is not true
    then raise exception 'cohort replacement or reordering'; end if;
  end loop;
 end if;
 for c in select value from jsonb_array_elements(new.report->'candidates') loop
   if c->>'decision'='PASS' then
    if (c#>>'{metrics,integrated,protocol}'='neutral-fractal-1'
      and c#>>'{metrics,neutral_direction,rule}'='neutral-fractal-1'
      and c#>>'{plan,side}'=case c#>>'{metrics,neutral_direction,direction}' when '1' then 'LONG' when '-1' then 'SHORT' end) is not true
    then raise exception 'no neutral direction proof'; end if;
   end if;
 end loop;
 return new;
end $$;
revoke all on function public.precision_check_neutral() from public,anon,authenticated,service_role;
create trigger precision_check_neutral before insert on public.precision_runs
for each row execute function public.precision_check_neutral();
