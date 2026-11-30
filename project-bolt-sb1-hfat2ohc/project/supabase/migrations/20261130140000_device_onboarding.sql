-- Persistent, account-scoped device onboarding state and event history.
create table if not exists public.device_onboarding (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.customer_accounts(account_id) on delete cascade,
  node_id text not null check (char_length(node_id) between 1 and 128),
  platform text,
  cpu_threads integer check (cpu_threads is null or cpu_threads between 1 and 512),
  memory_gb numeric(8,2) check (memory_gb is null or memory_gb between 0.25 and 4096),
  status text not null default 'detected'
    check (status in ('detected','credential_created','agent_connected')),
  detected_at timestamptz,
  credential_created_at timestamptz,
  agent_downloaded_at timestamptz,
  agent_connected_at timestamptz,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (account_id, node_id)
);

create table if not exists public.device_onboarding_events (
  id bigint generated always as identity primary key,
  account_id uuid not null references public.customer_accounts(account_id) on delete cascade,
  node_id text not null check (char_length(node_id) between 1 and 128),
  event_key uuid not null,
  event_type text not null check (event_type in (
    'device_detected','credential_created','agent_downloaded','agent_connected'
  )),
  metadata jsonb not null default '{}'::jsonb
    check (jsonb_typeof(metadata) = 'object' and octet_length(metadata::text) <= 2048),
  created_at timestamptz not null default now(),
  unique (account_id, node_id, event_key)
);

create index if not exists device_onboarding_account_updated_idx
  on public.device_onboarding (account_id, updated_at desc);
create index if not exists device_onboarding_events_account_node_created_idx
  on public.device_onboarding_events (account_id, node_id, created_at desc);

alter table public.device_onboarding enable row level security;
alter table public.device_onboarding_events enable row level security;

-- All writes and reads go through authenticated server APIs using the server-only key.
revoke all on public.device_onboarding from anon, authenticated;
revoke all on public.device_onboarding_events from anon, authenticated;
grant all on public.device_onboarding to service_role;
grant all on public.device_onboarding_events to service_role;
grant usage, select on sequence public.device_onboarding_events_id_seq to service_role;

-- These SECURITY DEFINER functions are invoked by database triggers, not by clients.
-- Remove default PUBLIC RPC execution while preserving the existing trigger bindings.
revoke execute on function public.create_customer_account_for_auth_user()
  from public, anon, authenticated;
revoke execute on function public.rls_auto_enable()
  from public, anon, authenticated;
