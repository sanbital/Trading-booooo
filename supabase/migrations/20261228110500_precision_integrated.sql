-- Only point-in-time market features are visible to the research reader.
create table public.precision_observations (
 id bigint generated always as identity primary key,
 run_id text not null references public.precision_runs(run_id),
 market text not null,
 saved_ms bigint not null,
 asset jsonb not null,
 btc jsonb not null,
 eligible boolean not null,
 unique (run_id,market)
);
alter table public.precision_observations enable row level security;
revoke all on public.precision_observations from public, anon, authenticated, service_role;
grant select on public.precision_observations to service_role;
create index precision_observations_history on public.precision_observations (market,id) where eligible;

create function public.precision_record_features() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.policy_version='precision-1.4.0' and new.status in ('PASS','HOLD')
   and not (new.report ? 'source_run') then
  insert into public.precision_observations(run_id,market,saved_ms,asset,btc,eligible)
  select new.run_id,a->>'market',ceil(extract(epoch from new.created_at)*1000)::bigint,
         a->'observation',b->'observation',
         coalesce(a#>'{observation,missing}'='[]'::jsonb and b#>'{observation,missing}'='[]'::jsonb
           and a#>>'{observation,method}'='joint_frames_v1' and b#>>'{observation,method}'='joint_frames_v1'
           and a#>>'{observation,market}'=a->>'market' and b#>>'{observation,market}'=b->>'market'
           and (a#>>'{observation,at}')::bigint=floor(extract(epoch from new.as_of)*1000)::bigint
           and a#>>'{observation,at}'=b#>>'{observation,at}',false)
    from jsonb_array_elements(new.report->'candidates') a
    join jsonb_array_elements(new.report->'candidates') b
      on b->>'market'=left(a->>'market',2)||'BTC'
    where jsonb_typeof(a->'observation')='object' and jsonb_typeof(b->'observation')='object';
 end if;
 return new;
end $$;
revoke all on function public.precision_record_features() from public, anon, authenticated, service_role;
create trigger precision_capture_observations after insert on public.precision_runs
for each row execute function public.precision_record_features();

-- A PASS must reference the saved market and BTC observations that preceded each path.
create function public.precision_verify_cohort() returns trigger
language plpgsql security definer set search_path='' as $$
declare c jsonb; p jsonb; n integer; r jsonb;
begin
 if new.policy_version='precision-1.4.0' and new.status='PASS' then
  for c in select value from jsonb_array_elements(new.report->'candidates')
           where value->>'decision'='PASS' or value->>'market'='b:BTC' loop
   p:=c#>'{metrics,integrated}';
   r:=coalesce(c->'replay', c->'benchmark');
   n:=(r->>'n')::integer;
   if (p->>'state'='ready' and n>=40 and jsonb_array_length(p->'runs')=n
       and r->'observations'=p->'starts' and jsonb_array_length(p->'starts')=n
       and (select count(distinct obs.run_id)
            from jsonb_array_elements_text(p->'runs') with ordinality as pick(id,ord)
            join public.precision_observations obs on obs.run_id=pick.id and obs.market=c->>'market'
            where obs.eligible and ((obs.saved_ms+3599999)/3600000)*3600000 =
                (p->'starts'->>(pick.ord::int-1))::bigint)=n) is not true then
     raise exception 'unverified integrated history';
   end if;
  end loop;
 end if;
 return new;
end $$;
revoke all on function public.precision_verify_cohort() from public, anon, authenticated, service_role;
create trigger precision_verify_cohort before insert on public.precision_runs
for each row execute function public.precision_verify_cohort();

insert into public.precision_policies(version, policy)
values ('precision-1.4.0', $policy${
 "version":"precision-1.4.0",
 "language":"ko-KR",
 "timezone":"Asia/Seoul",
 "authority":{"execution":"manual_only","automatic_orders":false,"margin_ceiling_per_symbol":0.4,"leverage":"explicit_instruction_only","short_spot":false,"close_only":true,"entry_signal_must_match":true,"reconcile_before_retry":true,"verify_after_submit":true,"review_orphan_exits":true},
 "stop_lock":{"method":"structure_first_v1","cluster_atr":0.4,"buffer_atr":0.4,"entry_independent":true,"change_requires":["changed_confirmed_structure","reason","explicit_user_approval","single_use_order_match"],"risk_response":["propose_reduction","hold"]},
 "sequence":["실시간 데이터","BTC 멀티프레임","BTC 과거 프랙탈","BTC 시간대별 경로","방향 판단","전체 시장 탐색","기술·수급","종목별 유사 사례","진입·익절·손절","주문 경로 재현","순기대수익","종목 비교","누락 검증","사용자 지시 후 별도 수동 주문"],
 "report":["결론","후보 순위","BTC 24시간 경로","멀티프레임","과거 사례","진입과 분할 청산","기대수익과 위험","최종 판단","누락 점검"],
 "venues":["BINANCE_USDT_PERPETUAL","UPBIT_KRW_SPOT"],
 "frames":["1d","4h","1h","15m","5m","1m"],
 "horizons_minutes":[15,60,120,240,480,720,1440,2880],
 "split":[0.4,0.35,0.25],
 "thresholds":{"target_cases":100,"minimum_cases":30,"min_reward_risk":1.8,"min_tp1_given_fill":0.6,"max_direct_stop_given_fill":0.35,"min_independent_reasons":3,"net_ev_strictly_above":0,"conditional_ev_strictly_above":0,"require_positive_out_of_sample":true,"require_stability":true,"max_age_minutes":65,"max_distance":1.75,"min_gap_hours":48,"window_hours":24},
 "elliott":{"pivot_radius":3,"closed_only":true,"unresolved":"HOLD"},
 "scenario":{"minutes":[60,240,720,1440],"flat_band":0.0008,"forecast":"unranked"},
 "matching":{"method":"joint_frames_v1","holdout_days":90,"caps":[70,30],"forward_hours":48,"fallback":false},
 "checklist":{
 "01_최신실시간데이터":["live","universe","freshness"],
 "02_BTC방향":["btc_direction","btc_paths"],
 "03_멀티프레임":["1d","4h","1h","15m","5m","1m"],
 "04_피보나치":["fib_retracement","fib_extension","fib_time"],
 "05_간차트":["gann_fan","gann_eighths","gann_time"],
 "06_매물대":["poc","vah","val","hvn","lvn","vwap","anchored_vwap","liquidity","stop_clusters","liquidations","depth","imbalance","slippage"],
 "07_지지저항":["support","resistance","previous_extremes","swing_structure"],
 "08_추세패턴캔들":["trendline","channel","reversal","breakout","false_breakout","patterns","candles","volume_breakout"],
 "09_지표":["ema","ema_slope","ema_distance","rsi","macd","bollinger","atr","adx","stoch_rsi","obv","divergence"],
 "10_거래량대금":["volume","turnover","relative_volume","turnover_growth"],
 "11_선물수급":["oi","oi_price","funding","long_short","top_accounts","top_positions","taker_ratio","cvd","squeeze","basis"],
 "12_시장환경":["btc_dominance","usdt_dominance","total2","total3","eth_btc","nasdaq_futures","dxy","us_calendar","fomc_rates_cpi_jobs","news","fear_greed","exchange_search","community","sector_flow","unlocks","listing_project_events"],
 "13_상대강도":["relative_returns","up_capture","down_capture","flat_alpha","correlation","beta","ratio_trend","sector_rank"],
 "14_과거프랙탈":["features","regimes","sample","horizons","success_failure","differences","excursions","time_to_extremes","uncertainty","historical_orderflow"],
 "15_진입":["entry_probability","pre_entry_target","no_entry","timing","confluence"],
 "16_분할익절":["tp_probabilities","all_tp","split","tp_then_stop"],
 "17_손절":["stop_evidence","stop_probability","direct_stop","invalidation","successful_mae","liquidation_buffer"],
 "18_실주문경로":["minute_replay","same_bar_policy","order_expiry","partial_fills","time_exit","net_win","exclusive_outcomes"],
 "19_거래비용":["fees","funding_cost","slippage_cost"],
 "20_순기대수익":["gross_target","stop_loss","ev","conditional_ev","rr","break_even","account_ev"],
 "21_안정성":["sample_sensitivity","period_sensitivity","holdout"],
 "22_계좌위험":["loss_streak","drawdown","portfolio_risk","account_loss"],
 "23_실행가능성":["tick_lot","liquidity_check","account_permissions","duplicate_check","exit_support","signal_confirmed"],
 "24_엘리엇파동":["elliott","btc_elliott"],
 "25_전체경로사전검증":["scenario","btc_scenario"],
 "26_통합표본검증":["integrated_history","btc_integrated_history"]
 },
 "patterns":["head_shoulders","inverse_head_shoulders","double_bottom","double_top","triangle","rising_wedge","falling_wedge","bull_flag","bear_flag","box","cup_handle","wyckoff_accumulation","wyckoff_distribution"],
 "candles":["long_bull","long_bear","hammer","hanging_man","doji","bull_engulf","bear_engulf","upper_wick","lower_wick"],
 "required_ema":[5,10,20,50,100,200],
 "relative_minutes":[15,60,240,1440,10080],
 "rules_ko":[
 "현재와 기록 시점에 동일 계산으로 수집한 6개 시간대의 종목·BTC 필수 기술 지표와 당시 수급·호가·시장환경·상대강도를 함께 비교한다. 누락, 파동 유보, 지표군별 거리 초과, 미래 정보, 기간 중복은 제외한다. 통과한 동일 표본만 방향·경로·손절·기대값에 쓰며 표본이 모자라면 HOLD한다. 단일 시간대 대체와 과거에 현재 정보 소급 적용을 금지한다.",
 "보고 전 시간·가격대·판정 기준을 고정하고 같은 표본에서 전체 순서를 재현한다. 개별 도달, 누적, 조건부, 전체 재현 건수와 분모, 대안 경로와 최근 별도 표본을 확인한다. 개별 확률 곱셈, 중앙값 연결, 사후 기준 변경을 금지한다. 검증 전 또는 우위 불명확 시 유력 경로 단정과 예측 경로 그림을 금지한다. 결측과 불확실성은 최초 보고에 명시하고 오류 발견 시 바로 정정한다.",
 "BTC와 분석 종목 모두 1분·5분·15분·1시간·4시간·일봉 확정봉으로 엘리엇 파동 후보, 대안, 파동 비율과 구조 기준을 보고한다. 하나라도 누락되거나 판별이 유보되면 추천을 보류한다.",
 "결론부터 개조식으로 보고한다. 사용자의 견해나 이전 추천에 맞춰 데이터를 바꾸지 않는다. 미확인 값과 결측치는 명시한다.",
 "전체 시장 유동성 선별 후 강약과 수급을 비교하고 최종 후보만 정밀 검증한다. BTC와 다른 방향은 충돌 근거를 제시한다.",
 "전고점·전저점, 매물대, 피보나치, 간, 추세선, 거래량과 과거 눌림·반등 폭을 검증한다. 진입 근거는 독립적인 세 종류 이상이어야 한다.",
 "손절은 무효화 수준, ATR, 성공 사례 최대 역행폭, 유동성 사냥 위험, 청산가와 계좌 손실을 고려한다. 먼저 진입가를 재검토한다.",
 "절대규칙. 피보나치·지지저항·추세·매물대·프랙탈 역행폭과 ATR로 무효화선과 손절을 먼저 정한다. 평단·진입가·수량·레버리지·손익비 변화로 기존 손절을 변경하지 않는다.",
 "기존 손절을 고정하고 손익비·예상 손실을 다시 계산한다. 위험 초과 시 수량 축소를 제안하거나 진입을 보류한다. 임의 축소와 손익비 맞추기용 손절 이동은 금지한다.",
 "손절가 변경은 확정봉의 시장 구조 변화와 근거, 기존·변경 가격 및 손실 비교를 먼저 보고하고 변경 건별 사용자 명시 승인을 별도로 기록한 뒤에만 허용한다. 포괄적인 조정 지시는 승인으로 인정하지 않는다.",
 "목표는 1~3년, 유사도 기준은 표본 수를 맞추려고 완화하지 않는다. 미래 정보, 중복 경로, 사후 최적화를 금지한다. 종목별로 BTC 동행과 시장 국면을 반영한다.",
 "진입 이후 실제 순서를 검증한다. 같은 봉은 불리한 순서, 터치와 체결, 선도달 만료, 부분체결, 비용, 잔여 평가와 미체결을 반영한다.",
 "최대 목표수익과 순기대값을 구분한다. 상호배타 시나리오의 확률 합은 1이어야 한다. 가격이나 시점이 바뀌면 재계산한다.",
 "완료·미완료·데이터 없음·해당 없음을 구분하며 필수 결측, 신호 미충족, 비용 차감 후 음수 또는 불안정하면 보류한다. 종목을 억지로 고르지 않는다.",
 "분석에는 주문 권한이 없다. 사용자 명시 지시 없이 가격·레버리지·수량·주문을 변경하지 않는다. 주문 단위 반올림, 등록 여부와 중복 및 잔여 청산 주문을 확인한다."
 ]
}
$policy$::jsonb);
