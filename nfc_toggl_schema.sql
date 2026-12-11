-- NFC-to-Toggl application schema
-- Safe to run in an existing Supabase project.
-- Tables use the nfc_ prefix to avoid collisions with existing sensor tables.

create extension if not exists pgcrypto;

create or replace function public.nfc_set_updated_at()
returns trigger
language plpgsql
security invoker
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table if not exists public.nfc_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  device_type text not null check (device_type in ('nfc_reader', 'radar')),
  device_token_hash text,
  firmware_version text,
  active boolean not null default true,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists nfc_devices_user_name_idx
  on public.nfc_devices(user_id, name);

create table if not exists public.nfc_categories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  toggl_workspace_id bigint,
  toggl_project_id bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists nfc_categories_user_name_idx
  on public.nfc_categories(user_id, lower(name));

create table if not exists public.nfc_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  category_id uuid not null references public.nfc_categories(id) on delete restrict,
  name text not null,
  scheduled_at timestamptz,
  status text not null default 'planned'
    check (status in ('planned', 'running', 'completed', 'cancelled', 'archived')),
  started_at timestamptz,
  completed_at timestamptz,
  toggl_task_id bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists nfc_tasks_user_status_idx
  on public.nfc_tasks(user_id, status);

create index if not exists nfc_tasks_user_scheduled_idx
  on public.nfc_tasks(user_id, scheduled_at);

create table if not exists public.nfc_tags (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  uid_hash text not null,
  display_label text not null,
  colour text,
  shape text,
  location text,
  notes text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(user_id, uid_hash)
);

create table if not exists public.nfc_tag_assignments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  tag_id uuid not null references public.nfc_tags(id) on delete cascade,
  task_id uuid not null references public.nfc_tasks(id) on delete restrict,
  assigned_at timestamptz not null default now(),
  unassigned_at timestamptz,
  created_at timestamptz not null default now(),
  check (unassigned_at is null or unassigned_at >= assigned_at)
);

create unique index if not exists nfc_one_active_assignment_per_tag_idx
  on public.nfc_tag_assignments(tag_id)
  where unassigned_at is null;

create index if not exists nfc_tag_assignments_task_idx
  on public.nfc_tag_assignments(task_id);

create table if not exists public.nfc_timer_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid not null references public.nfc_tasks(id) on delete restrict,
  tag_id uuid not null references public.nfc_tags(id) on delete restrict,
  device_id uuid references public.nfc_devices(id) on delete set null,
  status text not null default 'pending_start'
    check (status in ('pending_start', 'running', 'pending_stop', 'completed', 'failed')),
  started_at timestamptz,
  stopped_at timestamptz,
  toggl_workspace_id bigint,
  toggl_time_entry_id bigint,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (stopped_at is null or started_at is null or stopped_at >= started_at)
);

create unique index if not exists nfc_one_running_session_per_user_idx
  on public.nfc_timer_sessions(user_id)
  where status in ('pending_start', 'running', 'pending_stop');

create index if not exists nfc_timer_sessions_task_idx
  on public.nfc_timer_sessions(task_id, created_at desc);

create table if not exists public.nfc_scan_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  device_id uuid not null references public.nfc_devices(id) on delete restrict,
  event_id text not null,
  uid_hash text not null,
  occurred_at timestamptz not null default now(),
  processing_status text not null default 'received'
    check (processing_status in ('received', 'processed', 'ignored', 'failed')),
  result jsonb,
  error_message text,
  created_at timestamptz not null default now(),
  unique(device_id, event_id)
);

create index if not exists nfc_scan_events_created_idx
  on public.nfc_scan_events(created_at desc);

create table if not exists public.nfc_scan_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id uuid not null references public.nfc_devices(id) on delete cascade,
  purpose text not null default 'register_tag'
    check (purpose in ('register_tag', 'identify_tag')),
  status text not null default 'waiting'
    check (status in ('waiting', 'detected', 'confirmed', 'cancelled', 'expired')),
  detected_uid_hash text,
  expires_at timestamptz not null,
  detected_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists nfc_scan_requests_active_idx
  on public.nfc_scan_requests(device_id, status, expires_at);

-- Keep updated_at values current.
drop trigger if exists nfc_devices_updated_at on public.nfc_devices;
create trigger nfc_devices_updated_at
before update on public.nfc_devices
for each row execute function public.nfc_set_updated_at();

drop trigger if exists nfc_categories_updated_at on public.nfc_categories;
create trigger nfc_categories_updated_at
before update on public.nfc_categories
for each row execute function public.nfc_set_updated_at();

drop trigger if exists nfc_tasks_updated_at on public.nfc_tasks;
create trigger nfc_tasks_updated_at
before update on public.nfc_tasks
for each row execute function public.nfc_set_updated_at();

drop trigger if exists nfc_tags_updated_at on public.nfc_tags;
create trigger nfc_tags_updated_at
before update on public.nfc_tags
for each row execute function public.nfc_set_updated_at();

drop trigger if exists nfc_timer_sessions_updated_at on public.nfc_timer_sessions;
create trigger nfc_timer_sessions_updated_at
before update on public.nfc_timer_sessions
for each row execute function public.nfc_set_updated_at();

-- Row Level Security for browser access.
alter table public.nfc_devices enable row level security;
alter table public.nfc_categories enable row level security;
alter table public.nfc_tasks enable row level security;
alter table public.nfc_tags enable row level security;
alter table public.nfc_tag_assignments enable row level security;
alter table public.nfc_timer_sessions enable row level security;
alter table public.nfc_scan_events enable row level security;
alter table public.nfc_scan_requests enable row level security;

-- Re-runnable policies.
drop policy if exists nfc_devices_owner on public.nfc_devices;
create policy nfc_devices_owner on public.nfc_devices
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists nfc_categories_owner on public.nfc_categories;
create policy nfc_categories_owner on public.nfc_categories
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists nfc_tasks_owner on public.nfc_tasks;
create policy nfc_tasks_owner on public.nfc_tasks
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists nfc_tags_owner on public.nfc_tags;
create policy nfc_tags_owner on public.nfc_tags
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists nfc_tag_assignments_owner on public.nfc_tag_assignments;
create policy nfc_tag_assignments_owner on public.nfc_tag_assignments
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists nfc_timer_sessions_owner on public.nfc_timer_sessions;
create policy nfc_timer_sessions_owner on public.nfc_timer_sessions
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists nfc_scan_events_owner on public.nfc_scan_events;
create policy nfc_scan_events_owner on public.nfc_scan_events
for select to authenticated
using (user_id = auth.uid());

drop policy if exists nfc_scan_requests_owner on public.nfc_scan_requests;
create policy nfc_scan_requests_owner on public.nfc_scan_requests
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

-- Helpful relationship view for the interface.
create or replace view public.nfc_active_tag_assignments
with (security_invoker = true)
as
select
  a.id as assignment_id,
  a.user_id,
  a.tag_id,
  t.display_label as tag_label,
  t.colour,
  t.shape,
  t.uid_hash,
  a.task_id,
  k.name as task_name,
  k.status as task_status,
  k.scheduled_at,
  c.id as category_id,
  c.name as category_name,
  a.assigned_at
from public.nfc_tag_assignments a
join public.nfc_tags t on t.id = a.tag_id
join public.nfc_tasks k on k.id = a.task_id
join public.nfc_categories c on c.id = k.category_id
where a.unassigned_at is null
  and t.active = true;
