alter table public.surge_trader_runtime
  drop constraint surge_trader_runtime_order_state_check,
  add constraint surge_trader_runtime_order_state_check check (
    jsonb_typeof(order_state->'positions') is not distinct from 'array'
    and jsonb_typeof(order_state->'cooldown') is not distinct from 'object'
    and jsonb_typeof(order_state->'receipts') is not distinct from 'array'
    and jsonb_array_length(jsonb_path_query_array(order_state->'positions',
      '$[*] ? (@.venue == "upbit")')) <= 2
    and jsonb_array_length(jsonb_path_query_array(order_state->'positions',
      '$[*] ? (@.venue == "binance_futures")')) <= 2
    and jsonb_array_length(jsonb_path_query_array(order_state->'positions',
      '$[*] ? (@.type() == "object" && @.venue.type() == "string" && (@.venue == "upbit" || @.venue == "binance_futures"))'))
      = jsonb_array_length(order_state->'positions')
  );

create or replace function public.surge_trader_first_fill_report(p_hash text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('fill', case when f.value is null then null else jsonb_build_object(
    'symbol', f.value->>'symbol', 'venue', f.value->>'venue',
    'avg_price', f.value->'averagePrice', 'qty', f.value->'filledQty',
    'confirmed_kst', to_char(to_timestamp((f.value->>'settledAtMs')::bigint / 1000.0)
      at time zone 'Asia/Seoul', 'YYYY-MM-DD HH24:MI:SS'),
    'notional', (f.value->>'averagePrice')::numeric * (f.value->>'filledQty')::numeric,
    'slots', jsonb_array_length(r.order_state->'positions'),
    'venue_slots', jsonb_build_object('upbit', s.upbit, 'binance_futures', s.binance_futures),
    'client_id', f.value->>'clientId') end)
  from public.surge_trader_runtime r
  left join lateral (
    select value from jsonb_array_elements(r.order_state->'receipts') as entries(value)
    where value->>'side' = 'BUY' and (value->>'filledQty')::numeric > 0
      and (value->>'settledAtMs')::bigint >= r.first_fill_report_since_ms
    order by (value->>'settledAtMs')::bigint, value->>'clientId' limit 1
  ) f on true
  cross join lateral (
    select count(*) filter (where value->>'venue' = 'upbit') as upbit,
      count(*) filter (where value->>'venue' = 'binance_futures') as binance_futures
    from jsonb_array_elements(r.order_state->'positions') as positions(value)
  ) s
  where r.singleton and r.first_fill_report_hash = p_hash and r.first_fill_report_since_ms is not null;
$$;

create or replace function public.surge_trader_next_fill_report(p_hash text, p_after_ms bigint, p_after_id text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('fill', case when f.value is null then null else jsonb_build_object(
    'symbol', f.value->>'symbol', 'venue', f.value->>'venue',
    'avg_price', f.value->'averagePrice', 'qty', f.value->'filledQty',
    'confirmed_ms', (f.value->>'settledAtMs')::bigint,
    'confirmed_kst', to_char(to_timestamp((f.value->>'settledAtMs')::bigint / 1000.0)
      at time zone 'Asia/Seoul', 'YYYY-MM-DD HH24:MI:SS'),
    'notional', (f.value->>'averagePrice')::numeric * (f.value->>'filledQty')::numeric,
    'slots', jsonb_array_length(r.order_state->'positions'),
    'venue_slots', jsonb_build_object('upbit', s.upbit, 'binance_futures', s.binance_futures),
    'client_id', f.value->>'clientId') end)
  from public.surge_trader_runtime r
  left join lateral (
    select value from jsonb_array_elements(r.order_state->'receipts') as entries(value)
    where value->>'side' = 'BUY' and (value->>'filledQty')::numeric > 0
      and (value->>'settledAtMs')::bigint >= r.first_fill_report_since_ms
      and ((value->>'settledAtMs')::bigint, value->>'clientId') > (p_after_ms, p_after_id)
    order by (value->>'settledAtMs')::bigint, value->>'clientId' limit 1
  ) f on true
  cross join lateral (
    select count(*) filter (where value->>'venue' = 'upbit') as upbit,
      count(*) filter (where value->>'venue' = 'binance_futures') as binance_futures
    from jsonb_array_elements(r.order_state->'positions') as positions(value)
  ) s
  where r.singleton and r.first_fill_report_hash = p_hash and r.first_fill_report_since_ms is not null;
$$;
