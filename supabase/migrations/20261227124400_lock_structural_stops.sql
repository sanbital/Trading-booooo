-- A new policy is additive. Keep past reports and their exact rules.
create schema if not exists stop_guard;
revoke all on schema stop_guard from public, anon, authenticated, service_role;

insert into public.precision_policies(version,policy)
values ('precision-1.1.0',$json$
{
 "version":"precision-1.1.0",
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
 "23_실행가능성":["tick_lot","liquidity_check","account_permissions","duplicate_check","exit_support","signal_confirmed"]
 },
 "patterns":["head_shoulders","inverse_head_shoulders","double_bottom","double_top","triangle","rising_wedge","falling_wedge","bull_flag","bear_flag","box","cup_handle","wyckoff_accumulation","wyckoff_distribution"],
 "candles":["long_bull","long_bear","hammer","hanging_man","doji","bull_engulf","bear_engulf","upper_wick","lower_wick"],
 "required_ema":[5,10,20,50,100,200],
 "relative_minutes":[15,60,240,1440,10080],
 "rules_ko":[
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
$json$::jsonb);

-- Table defaults in public may grant service_role more than the explicit grants.
revoke insert,update,delete,truncate on public.precision_policies from public,anon,authenticated,service_role;
revoke update,delete,truncate on public.precision_runs,public.manual_order_dispatches from public,anon,authenticated,service_role;
grant select on public.precision_policies to service_role;
grant select,insert on public.precision_runs,public.manual_order_dispatches to service_role;

-- Only the operator recording a separate, explicit approval has write access.
-- Neither the analysis nor the signed dispatch service can issue approvals.
create table stop_guard.approvals (
  id uuid primary key,
  instruction_ref text not null unique check(length(btrim(instruction_ref))>0),
  approved_at timestamptz not null default clock_timestamp(),
  previous_run text not null references public.precision_runs(run_id),
  updated_run text not null references public.precision_runs(run_id),
  reason text not null check(length(btrim(reason))>0),
  approved_order jsonb not null check(jsonb_typeof(approved_order)='object'
    and (approved_order->>'type'='REPLACE_SHORT_EXITS') is true
    and (approved_order->>'stop_approval'=id::text) is true),
  check(previous_run<>updated_run)
);
alter table stop_guard.approvals enable row level security;
revoke all on stop_guard.approvals from public,anon,authenticated,service_role;

create function stop_guard.reject_edit() returns trigger language plpgsql set search_path='' as $$
begin
  raise exception 'STOP_POLICY_APPEND_ONLY';
end $$;
revoke all on function stop_guard.reject_edit() from public,anon,authenticated,service_role;
create trigger protect_policy before update or delete or truncate on public.precision_policies
for each statement execute function stop_guard.reject_edit();
create trigger protect_approvals before update or delete or truncate on stop_guard.approvals
for each statement execute function stop_guard.reject_edit();

-- New policy versions must carry the same lock. Signed analysis cannot
-- downgrade to a legacy version even if a previous job is rerun.
create function stop_guard.check_policy() returns trigger language plpgsql security definer set search_path='' as $$
declare required jsonb; incoming jsonb;
begin
  select policy->'stop_lock' into strict required from public.precision_policies where version='precision-1.1.0';
  if tg_table_name='precision_policies' then
    incoming:=new.policy;
  else
    select policy into strict incoming from public.precision_policies where version=new.policy_version;
  end if;
  if (incoming->'stop_lock') is distinct from required
     or (incoming#>'{checklist,17_손절}' ? 'stop_evidence') is not true then
    raise exception 'STOP_POLICY_DOWNGRADE';
  end if;
  return new;
end $$;
revoke all on function stop_guard.check_policy() from public,anon,authenticated,service_role;
create trigger require_stop_policy before insert on public.precision_policies
for each row execute function stop_guard.check_policy();
create trigger require_locked_report before insert on public.precision_runs
for each row execute function stop_guard.check_policy();

-- Fail closed before admission to the manual writer. A UUID in the caller's
-- JSON is never proof. The ledger PK and exact order binding prevent replay.
create function stop_guard.check_dispatch() returns trigger language plpgsql security definer set search_path='' as $$
declare
  o jsonb:=new.command->'order';
  prev jsonb; n integer; auth stop_guard.approvals%rowtype;
  old_c jsonb; new_c jsonb; old_at timestamptz; new_at timestamptz;
  sym text; target numeric; original_id text;
begin
  if new.command->>'exchange' is distinct from 'binance_futures' or
     new.command->>'action' is distinct from 'create_order' then return new; end if;
  if new.identifier is distinct from o->>'identifier' then raise exception 'STOP_ORDER_ID_MISMATCH'; end if;
  if o->>'type' is distinct from 'REPLACE_SHORT_EXITS' and not (o ? 'stop_price') then return new; end if;
  sym:='b:'||left(o->>'market',-4);
  target:=(o->>'stop_price')::numeric;
  if target is null or target<=0 then raise exception 'STOP_REQUIRED'; end if;
  if o->>'type'='REPLACE_SHORT_EXITS' then
    if jsonb_typeof(o->'previous') is distinct from 'array' then raise exception 'STOP_SNAPSHOT_REQUIRED'; end if;
    select count(*),jsonb_agg(e)->0 into n,prev from jsonb_array_elements(o->'previous') e
      where e->>'type'='STOP_MARKET';
    if n>1 then raise exception 'STOP_AMBIGUOUS'; end if;
    if n=1 and (prev->>'price')::numeric=target then
      if o ? 'stop_approval' then raise exception 'STOP_APPROVAL_UNEXPECTED'; end if;
      return new; -- real exchange snapshot independently verifies quantity and price
    end if;
    if n=1 then
      if (prev->>'price')::numeric<target then raise exception 'STOP_WIDENING_DISABLED'; end if;
      select * into auth from stop_guard.approvals
        where id=(o->>'stop_approval')::uuid and approved_order=o
        and approved_at<=clock_timestamp() and approved_at>clock_timestamp()-interval '10 minutes';
      if not found or (o->>'expires')::bigint is null or
         (o->>'expires')::bigint <= extract(epoch from clock_timestamp())*1000 then
        raise exception 'STOP_CHANGE_NOT_APPROVED';
      end if;
      original_id:=regexp_replace(prev->>'identifier','^tb-msl-','tb-manual-');
      select c,r.as_of into old_c,old_at from public.precision_runs r
        cross join lateral jsonb_array_elements(r.report->'candidates') c
        join public.manual_order_dispatches d on d.identifier=original_id
        where r.run_id=auth.previous_run and r.as_of<=d.claimed_at and r.valid_until>=d.claimed_at
          and d.command#>>'{order,market}'=o->>'market'
          and d.command#>>'{order,position_side}'='SHORT'
          and (d.command#>>'{order,stop_price}')::numeric=(prev->>'price')::numeric
          and c->>'market'=sym and c#>>'{plan,side}'='SHORT'
          and (c#>>'{plan,stop}')::numeric=(prev->>'price')::numeric;
      if not found then raise exception 'STOP_ORIGIN_UNVERIFIED'; end if;
    end if;
  end if;
  -- First protection must match a fresh structural plan too. A HOLD is not
  -- an entry recommendation, but must not prevent protecting a held short.
  select c,r.as_of into new_c,new_at from public.precision_runs r
    cross join lateral jsonb_array_elements(r.report->'candidates') c
    where r.valid_until>clock_timestamp() and r.as_of<=clock_timestamp() and r.status<>'ERROR'
      and c->>'market'=sym and c#>>'{plan,side}'=o->>'position_side'
      and c#>>'{plan,stop_evidence,method}'='structure_first_v1'
      and (c#>>'{plan,stop_evidence,stop}')::numeric=target
      and (c#>>'{plan,stop}')::numeric=target
      and (c#>>'{plan,stop_evidence,training_n}')::integer>=30
      and c#>>'{plan,stop_evidence,candle}' is not null
      and (auth.id is null or (r.run_id=auth.updated_run and r.created_at<=auth.approved_at))
    order by r.as_of desc limit 1;
  if not found then raise exception 'STOP_STRUCTURE_UNVERIFIED'; end if;
  if auth.id is not null then
    -- A new quote, ATR, basis, quantity or changed RR alone is insufficient.
    if new_at<=old_at or not exists (
      select 1 from unnest(array['15m','1h','4h']) tf
      where new_c#>>array['frames',tf,'closed'] > old_c#>>array['frames',tf,'closed']
        and (new_c#>>array['frames',tf,'resistance'])::numeric <>
            (old_c#>>array['frames',tf,'resistance'])::numeric
    ) then raise exception 'STOP_STRUCTURE_UNCHANGED'; end if;
  end if;
  return new;
end $$;
revoke all on function stop_guard.check_dispatch() from public,anon,authenticated,service_role;
create trigger verify_stop_before_claim before insert on public.manual_order_dispatches
for each row execute function stop_guard.check_dispatch();
