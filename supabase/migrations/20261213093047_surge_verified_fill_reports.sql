create function public.surge_trader_next_fill_report(p_hash text, p_after_ms bigint, p_after_id text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('fill', case when f.value is null then null else jsonb_build_object(
    'symbol', f.value->>'symbol', 'venue', f.value->>'venue',
    'avg_price', f.value->'averagePrice', 'qty', f.value->'filledQty',
    'confirmed_ms', (f.value->>'settledAtMs')::bigint,
    'confirmed_kst', to_char(to_timestamp((f.value->>'settledAtMs')::bigint / 1000.0)
      at time zone 'Asia/Seoul', 'YYYY-MM-DD HH24:MI:SS'),
    'notional', (f.value->>'averagePrice')::numeric * (f.value->>'filledQty')::numeric,
    'slots', jsonb_array_length(r.order_state->'positions'), 'client_id', f.value->>'clientId') end)
  from public.surge_trader_runtime r
  left join lateral (
    select value from jsonb_array_elements(r.order_state->'receipts') as entries(value)
    where value->>'side' = 'BUY' and (value->>'filledQty')::numeric > 0
      and (value->>'settledAtMs')::bigint >= r.first_fill_report_since_ms
      and ((value->>'settledAtMs')::bigint, value->>'clientId') > (p_after_ms, p_after_id)
    order by (value->>'settledAtMs')::bigint, value->>'clientId' limit 1
  ) f on true
  where r.singleton and r.first_fill_report_hash = p_hash and r.first_fill_report_since_ms is not null;
$$;

revoke all on function public.surge_trader_next_fill_report(text,bigint,text) from public, anon, authenticated, service_role;
grant execute on function public.surge_trader_next_fill_report(text,bigint,text) to service_role;
