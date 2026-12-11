-- Add a cached copy of Toggl's authoritative timing fields.
-- Safe to run in the existing NFC/Toggl Supabase project.

alter table public.nfc_timer_sessions
  add column if not exists toggl_started_at timestamptz,
  add column if not exists toggl_stopped_at timestamptz,
  add column if not exists toggl_duration_seconds bigint,
  add column if not exists toggl_last_synced_at timestamptz,
  add column if not exists toggl_sync_error text;

create index if not exists nfc_timer_sessions_toggl_sync_idx
  on public.nfc_timer_sessions(user_id, toggl_last_synced_at);
