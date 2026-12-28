insert into public.precision_route_rules(rule,policy) values('conditional-1',
'{"base":"wave-audit-1","window":"next day 21 KST","level_offset":[0.0025,0.02],"cluster":0.001,"barrier":0.005,"holdout_metric":"multiclass Brier","minimum_train_hits":30,"minimum_recent_hits":10,"rules_ko":[
"과거 각 기준 시점에서 엘리엇 후보, 기술 지표, 피보나치·지지저항·봉 매물대와 거래량·체결 매수 비중을 재계산한다. 당시 자료가 없는 호가는 실시간 보조로만 보고한다.",
"지지·저항 첫 도달 후 0.5% 위와 아래 중 선행 방향, 기한 내 미결정, 분봉 순서 불명과 미도달을 구분한다. 미도달만 조건부 분모에서 제외한다. 실패 후 극값과 파동 목표 및 무효화선 도달 순서를 별도로 기록한다.",
"현재 가격대 환산 결과와 각 과거 시점에서 자체 선정한 가격대의 모델 검증을 분리한다. 최근 오차가 단순 빈도보다 낮고 최소 도달 건수가 충분할 때만 조건부 추정치를 표시한다.",
"개별 조건부 확률을 연결해 전체 파동으로 단정하지 않는다. 기존 전체 파동 검증, 경로 고정, 변경 기록, 수동매매 원칙은 유지한다."]}');
create table public.precision_conditionals (
 anchor_ms bigint primary key references public.precision_candle_routes,
 rule text not null references public.precision_route_rules,
 run_id text unique not null references public.precision_runs,
 payload jsonb not null, checksum text not null
);
alter table public.precision_conditionals enable row level security;
revoke all on public.precision_conditionals from public,anon,authenticated,service_role;
grant select on public.precision_conditionals to service_role;
create function public.precision_conditional_capture() returns trigger
language plpgsql security definer set search_path='' as $$
declare p jsonb:=new.report#>'{conditional,payload}'; sig text:=new.report#>>'{conditional,checksum}';
 w jsonb:=new.report#>'{wave_audit,payload}'; s text; q jsonb; m jsonb; f jsonb; k text;
begin
 if p is null then return new; end if;
 if (p->>'rule'='conditional-1' and p->'at'=w->'at' and p->'target'=w->'target'
   and sig ~ '^[a-f0-9]{64}$' and p->'waves' ?& array['1m','5m','15m','1h','4h','1d']) is not true
 then raise exception 'incomplete conditional';end if;
 foreach s in array array['support','resistance'] loop
  q:=p->s;
  if q->>'state'='no_confluence' then continue;end if;
  if (jsonb_array_length(q->'events')=jsonb_array_length(w->'cases') and q#>'{fixed,all,n}'=to_jsonb(jsonb_array_length(w->'cases'))) is not true
    then raise exception 'peer set';end if;
  foreach k in array array['all','train','recent'] loop
   f:=q->'fixed'->k;
   if ((f->>'n')::int=coalesce((select sum(value::int) from jsonb_each_text(f->'counts')),0)
     and (f->>'hits')::int=(f->>'n')::int-coalesce((f#>>'{counts,miss}')::int,0)) is not true
    then raise exception 'event denominator';end if;
  end loop;
  m:=q->'model';
  if jsonb_typeof(m->'estimate')='object' and
    ((m->>'train_hits')::int>=30 and (m->>'recent_hits')::int>=10 and (m->>'brier')::numeric<(m->>'baseline')::numeric)
     is not true then raise exception 'unverified estimate';end if;
 end loop;
 insert into public.precision_conditionals values((p->>'at')::bigint,p->>'rule',new.run_id,p,sig) on conflict(anchor_ms) do nothing;
 if not found and not exists(select 1 from public.precision_conditionals where anchor_ms=(p->>'at')::bigint and payload=p)
 then raise exception 'conditional changed';end if;
 return new;
end $$;
revoke all on function public.precision_conditional_capture() from public,anon,authenticated,service_role;
create trigger precision_conditional_capture after insert on public.precision_runs for each row execute function public.precision_conditional_capture();
