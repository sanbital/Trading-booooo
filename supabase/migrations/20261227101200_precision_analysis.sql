-- Separate research records. No pg_cron job or grant to a trading worker.
create table public.precision_policies (
  version text primary key,
  policy jsonb not null check (jsonb_typeof(policy) = 'object'
    and policy->>'version' = version and policy#>>'{authority,execution}' = 'manual_only'
    and policy#>>'{authority,automatic_orders}' = 'false'),
  installed_at timestamptz not null default now()
);
create table public.precision_runs (
  run_id text primary key,
  policy_version text not null references public.precision_policies(version),
  code_sha text not null check (code_sha ~ '^[0-9a-f]{40}$'),
  created_at timestamptz not null default now(),
  as_of timestamptz not null,
  valid_until timestamptz not null,
  status text not null check(status in ('HOLD','PASS','ERROR')),
  report jsonb not null check (jsonb_typeof(report)='object'),
  check (valid_until > as_of and valid_until <= as_of + interval '65 minutes')
);
create index precision_runs_recent on public.precision_runs(as_of desc,created_at desc);
create table public.precision_evidence (
  scope text not null, metric text not null, observed_at timestamptz not null,
  valid_until timestamptz not null, source text not null check(length(source)>0),
  value jsonb not null check(value <> 'null'::jsonb), primary key(scope,metric,observed_at),
  check (valid_until > observed_at)
);
alter table public.precision_policies enable row level security;
alter table public.precision_runs enable row level security;
alter table public.precision_evidence enable row level security;
revoke all on public.precision_policies, public.precision_runs, public.precision_evidence from public, anon, authenticated;
grant select on public.precision_policies, public.precision_evidence to service_role;
grant select,insert on public.precision_runs to service_role;
create view public.precision_latest with (security_invoker=true) as
 select run_id,policy_version,code_sha,created_at,as_of,valid_until,
 case when valid_until<=now() then 'STALE' else status end effective_status,
 case when valid_until>now() and status='PASS' then report->'recommendations' else '[]'::jsonb end recommendations,
 report->'summary' as summary,report->'coverage' as coverage
 from public.precision_runs order by as_of desc,created_at desc limit 1;
revoke all on public.precision_latest from public,anon,authenticated;
grant select on public.precision_latest to service_role;
