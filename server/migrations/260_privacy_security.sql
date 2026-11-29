-- 260_privacy_security.sql — privacy, retention and platform security (task 26):
-- an append-only audit log, GDPR deletion requests, per-event retention windows
-- and a soft-delete marker on users. Deletion/anonymization itself is generic —
-- server/privacy.js discovers every user-linked table from the catalog, so
-- tables added by other tasks are covered without edits here.

-- Who did what, when, from where. actor_id is nullable (login events happen
-- before a session exists); ip is stored only as an HMAC hash (no raw IPs).
create table audit_log (
  id       bigint generated always as identity primary key,
  ts       timestamptz not null default now(),
  actor_id uuid references users (id) on delete set null,
  action   text not null,
  target   text,
  ip_hash  text,
  meta     jsonb not null default '{}'
);

create index audit_log_ts_idx on audit_log (ts desc);
create index audit_log_actor_idx on audit_log (actor_id, ts desc);

-- Data-erasure queue: users file a request, admins execute or reject it.
create table deletion_requests (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users (id) on delete cascade,
  status       text not null default 'pending' check (status in ('pending', 'done', 'rejected')),
  requested_at timestamptz not null default now(),
  handled_at   timestamptz
);

-- At most one open request per user.
create unique index deletion_requests_pending_idx
  on deletion_requests (user_id) where status = 'pending';
create index deletion_requests_status_idx on deletion_requests (status, requested_at);

-- How many days after the event end its content may be kept (task 26 purge).
alter table events add column retention_days int not null default 365;

-- Soft-delete marker: anonymized accounts keep their id so shared records
-- (questions, messages, audit entries) stay referentially intact.
alter table users add column deleted_at timestamptz;
