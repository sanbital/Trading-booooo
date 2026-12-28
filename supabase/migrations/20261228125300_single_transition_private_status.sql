create table if not exists public.single_transition_1228(
  id boolean primary key default true check(id),
  terms jsonb not null,
  state text not null default 'inspect',
  evidence jsonb, detail text, updated_at timestamptz default now()
);
alter table public.single_transition_1228 enable row level security;
revoke all on public.single_transition_1228 from public, anon, authenticated,service_role;
grant select,update(state,evidence,detail,updated_at) on public.single_transition_1228 to service_role;
