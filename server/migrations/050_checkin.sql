-- 050_checkin.sql — PoC check-in model (task 05): registrations with unique QR
-- ticket codes, custom checkpoints per event and one check-in per
-- registration/checkpoint pair (unique constraint makes re-scans idempotent).
-- Existing events get their "Entrance" checkpoint backfilled here; events
-- created later are seeded on first use by the check-in router.

create table registrations (
  id          uuid primary key default gen_random_uuid(),
  event_id    uuid not null references events (id) on delete cascade,
  user_id     uuid not null references users (id) on delete cascade,
  ticket_code text not null unique,
  created_at  timestamptz not null default now(),
  unique (event_id, user_id)
);

create table checkpoints (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  name       text not null,
  kind       text not null default 'custom',
  created_at timestamptz not null default now(),
  unique (event_id, name)
);

create table checkins (
  id              uuid primary key default gen_random_uuid(),
  registration_id uuid not null references registrations (id) on delete cascade,
  checkpoint_id   uuid not null references checkpoints (id) on delete cascade,
  created_at      timestamptz not null default now(),
  unique (registration_id, checkpoint_id)
);

create index registrations_event_idx on registrations (event_id);
create index registrations_user_idx on registrations (user_id);
create index checkpoints_event_idx on checkpoints (event_id);
create index checkins_checkpoint_idx on checkins (checkpoint_id);

-- Seed the "Entrance" checkpoint for events that already exist (task 02 seeds
-- events before this migration runs). Later events are seeded on first use.
insert into checkpoints (event_id, name, kind)
select id, 'Entrance', 'entrance'
  from events
on conflict (event_id, name) do nothing;
