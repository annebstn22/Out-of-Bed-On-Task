-- Supports interface-driven NFC tag registration.
-- Safe to run after the original NFC schema.

alter table public.nfc_scan_requests
  add column if not exists detected_uid text;

create index if not exists nfc_scan_requests_user_status_idx
  on public.nfc_scan_requests(user_id, status, expires_at);
