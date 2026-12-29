-- Extract the private analysis from the existing signed research archive.
create view public.precision_hourly_wave with (security_invoker=true) as
 select r.run_id,r.as_of,r.code_sha,x.key as market,x.value as analysis
 from public.precision_runs r
 cross join lateral jsonb_each(r.report->'hourly_wave') x
 where x.value->>'rule'='hourly-fractal-wave-1'
 and x.value->'manual_only'='true'::jsonb;
revoke all on public.precision_hourly_wave from public,anon,authenticated;
grant select on public.precision_hourly_wave to service_role;
