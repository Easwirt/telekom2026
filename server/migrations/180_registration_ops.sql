-- 180_registration_ops.sql — registration operations (task 18): per-session
-- signups with capacity + waitlist, registration lifecycle status and walk-ins,
-- and checkpoint capacity. Requirements (requireName/requireEmail/
-- inviteOnlyCodes) and per-session access/capacity stay in events.config
-- jsonb (config.registration, config.sessions[].access/.capacity) — events is
-- untouched so import/export keeps round-tripping.

create table session_signups (
  event_id   uuid not null references events (id) on delete cascade,
  session_id text not null,
  user_id    uuid not null references users (id) on delete cascade,
  status     text not null default 'confirmed' check (status in ('confirmed', 'waitlist', 'cancelled')),
  created_at timestamptz not null default now(),
  primary key (event_id, session_id, user_id)
);

create index session_signups_session_idx on session_signups (event_id, session_id, status, created_at);
create index session_signups_user_idx on session_signups (event_id, user_id, status);

-- Registration lifecycle + walk-in flag on the task-05 registrations table.
alter table registrations
  add column status  text not null default 'registered' check (status in ('registered', 'cancelled', 'checked_in')),
  add column walk_in boolean not null default false;

-- Checkpoint capacity (null = unlimited); used by the capacity monitor.
alter table checkpoints
  add column capacity integer;

create index registrations_status_idx on registrations (event_id, status);
