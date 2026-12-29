insert into public.precision_route_rules(rule,policy) values ('btc-pair-4h-30m-1',$policy${
  "parent": "neutral-fractal-1",
  "scope": "b:BTC",
  "frames": [
    "4h",
    "30m"
  ],
  "minutes": 60,
  "manual_only": true,
  "rules_ko": [
    "- 바이낸스 BTCUSDT 무기한 선물의 다음 1시간 방향은 최근 정시까지 확정된 4시간봉과 30분봉에서 독립적으로 판단한다. 30분봉은 연속된 확정 15분봉 두 개로 구성한다. 실제 분석 실행 시에 계산하며 매시간 주문을 예약하지 않는다.",
    "- neutral-fractal-1의 방향 중립 순서를 두 시간봉 각각에 적용한다. 720일 중 가격 궤적만으로 먼저 순위와 대상을 고정한 뒤 기술지표 검증, 최종 표본 고정, 이후 1시간 수익률 조회 순으로 진행한다. ±0.08%는 횡보, 학습 30건·최근 검증 10건 이상 및 두 표본의 단독 최빈 방향 일치가 필수다.",
    "- 두 시간봉 모두 상승이면 롱 후보, 모두 하락이면 숏 후보로 표시한다. 불일치·횡보·동률·표본 부족·결측은 보류한다. 다른 시간봉으로 대체하지 않는다. 저장된 candle_route.data.pair를 확인한다.",
    "- 일봉은 시장 환경, 4시간봉은 주요 방향, 1시간봉은 중간 파동과 매물대, 30분봉은 독립적인 방향 확인, 15분봉은 피보나치와 지지·저항, 5분봉은 진입 시점 확인에 사용한다. 1분봉 검증도 유지한다.",
    "- 두 방향의 일치는 필요조건이다. 24시간 계획과 방향이 다르거나 전체 경로·엘리엇·실제 체결 반응·비용 차감 기대값·26항목 등 기존 기준에 미달하면 신규 추천을 보류한다. 손절 고정 및 수동 주문 규칙을 유지한다. 분석만으로 거래하지 않는다."
  ]
}$policy$::jsonb);

create function public.precision_check_btc_pair() returns trigger
language plpgsql set search_path='' as $$
declare
 d jsonb:=new.report#>'{candle_route,data}';
 p jsonb:=d->'pair';
 candidate jsonb;
 tf text;
 bucket text;
 stats jsonb;
 v jsonb;
 u integer;
 flat integer;
 down integer;
 computed text;
 expected text;
begin
 if d is not null then
   if (p->>'rule'='btc-pair-4h-30m-1' and p->>'minutes'='60'
      and (p->>'at')::bigint=(d->>'at')::bigint/3600000*3600000) is not true
   then raise exception 'missing BTC pair evidence'; end if;
   foreach tf in array array['4h','30m'] loop
     stats:=p->'frames'->tf;
     foreach bucket in array array['train','recent'] loop
       v:=stats->bucket;
       u:=(v->>0)::integer;
       flat:=(v->>1)::integer;
       down:=(v->>2)::integer;
       if (jsonb_array_length(v)=3 and u>=0 and flat>=0 and down>=0
           and stats->>'locked' ~ '^[0-9a-f]{64}$'
           and u+flat+down=jsonb_array_length(stats->'starts'->(case when bucket='train' then 0 else 1 end))
           and u+flat+down<=case when bucket='train' then 70 else 30 end) is not true
       then raise exception 'invalid BTC pair counts'; end if;
       computed:=case when u+flat+down<case when bucket='train' then 30 else 10 end then 'WAIT'
                       when u>greatest(flat,down) then 'LONG'
                       when down>greatest(flat,u) then 'SHORT' else 'WAIT' end;
       if expected is null then expected:=computed;
       elsif expected<>computed then expected:='WAIT'; end if;
     end loop;
   end loop;
   if p->>'side' is distinct from expected then raise exception 'BTC pair disagreement'; end if;
 end if;
 for candidate in select value from jsonb_array_elements(new.report->'candidates') loop
   if candidate->>'market'='b:BTC' and (candidate->>'decision'='PASS' or new.report->'recommendations' ? 'b:BTC')
      and (expected in ('LONG','SHORT') and candidate#>>'{plan,side}'=expected) is not true
   then raise exception 'BTC plan lacks pair confirmation'; end if;
 end loop;
 return new;
end $$;
revoke all on function public.precision_check_btc_pair() from public,anon,authenticated,service_role;
create trigger precision_check_btc_pair before insert on public.precision_runs
for each row execute function public.precision_check_btc_pair();
