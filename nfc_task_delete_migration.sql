-- NFC Task Delete Migration
-- Soft-deletes tasks without classifying them as cancelled.
-- Deleted tasks remain in Supabase for audit/history and are hidden from the normal interface.

begin;

alter table public.nfc_tasks
  add column if not exists deleted_at timestamptz;

create index if not exists nfc_tasks_user_deleted_idx
  on public.nfc_tasks(user_id, deleted_at);

commit;
