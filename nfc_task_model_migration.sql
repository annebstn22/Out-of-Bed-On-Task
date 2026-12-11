-- NFC Task Model v2
-- Adds simple task statuses, planned duration, notes, and audit history.
-- Safe for the existing NFC/Toggl project: no task/session rows are deleted.

begin;

-- Planned work metadata.
alter table public.nfc_tasks
  add column if not exists expected_duration_seconds integer,
  add column if not exists notes text;

alter table public.nfc_tasks
  drop constraint if exists nfc_tasks_status_check;

-- A stopped timer does not complete a task. Existing "running" tasks become
-- "in_progress"; completed/cancelled/planned tasks keep their meaning.
update public.nfc_tasks
set status = 'in_progress'
where status = 'running';

alter table public.nfc_tasks
  add constraint nfc_tasks_status_check
  check (status in ('planned', 'in_progress', 'completed', 'cancelled', 'archived'));

alter table public.nfc_tasks
  add constraint nfc_tasks_expected_duration_check
  check (expected_duration_seconds is null or expected_duration_seconds > 0);

create index if not exists nfc_tasks_user_status_scheduled_idx
  on public.nfc_tasks(user_id, status, scheduled_at);

-- Records every edit to scheduling, expected duration, name, category, notes,
-- and other task fields that the interface chooses to audit.
create table if not exists public.nfc_task_change_history (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid not null references public.nfc_tasks(id) on delete cascade,
  change_type text not null,
  changed_by uuid references auth.users(id) on delete set null,
  old_values jsonb not null default '{}'::jsonb,
  new_values jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists nfc_task_change_history_task_idx
  on public.nfc_task_change_history(task_id, created_at desc);

-- Records explicit status changes, including completion and cancellation.
create table if not exists public.nfc_task_status_history (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid not null references public.nfc_tasks(id) on delete cascade,
  old_status text,
  new_status text not null,
  reason text,
  changed_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists nfc_task_status_history_task_idx
  on public.nfc_task_status_history(task_id, created_at desc);

-- Preserves the full history when a tag is reassigned.
create table if not exists public.nfc_tag_assignment_history (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  tag_id uuid not null references public.nfc_tags(id) on delete cascade,
  old_task_id uuid references public.nfc_tasks(id) on delete set null,
  new_task_id uuid references public.nfc_tasks(id) on delete set null,
  warning_acknowledged boolean not null default false,
  reason text,
  changed_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists nfc_tag_assignment_history_tag_idx
  on public.nfc_tag_assignment_history(tag_id, created_at desc);

-- RLS for the new audit tables.
alter table public.nfc_task_change_history enable row level security;
alter table public.nfc_task_status_history enable row level security;
alter table public.nfc_tag_assignment_history enable row level security;

drop policy if exists nfc_task_change_history_owner on public.nfc_task_change_history;
create policy nfc_task_change_history_owner on public.nfc_task_change_history
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists nfc_task_status_history_owner on public.nfc_task_status_history;
create policy nfc_task_status_history_owner on public.nfc_task_status_history
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists nfc_tag_assignment_history_owner on public.nfc_tag_assignment_history;
create policy nfc_tag_assignment_history_owner on public.nfc_tag_assignment_history
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

commit;