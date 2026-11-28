-- 060_live.sql — live interaction model (task 06): attendee questions with
-- votes, and admin/staff announcements pushed in real time.
--
-- 002_events.sql already used `announcements` for the static per-event notes
-- imported from public/event.js (shape: ordinal / at / text, no ids of their
-- own). The live table specified by task 06 has a different shape
-- (uuid id, title, body, created_at), so the static one is renamed to
-- `config_announcements` here; server/services/eventConfig.js reads/writes
-- that name and the event.js import/export round trip is unchanged.

alter table announcements rename to config_announcements;

create table questions (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  user_id    uuid not null references users (id) on delete cascade,
  session_id text,
  "text"     text not null check (length("text") between 1 and 1000),
  votes      integer not null default 0 check (votes >= 0),
  voters     uuid[] not null default '{}',
  created_at timestamptz not null default now(),
  foreign key (event_id, session_id) references sessions (event_id, id) on delete set null
);

create index questions_event_idx on questions (event_id, votes desc, created_at);
create index questions_session_idx on questions (event_id, session_id);

create table announcements (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  title      text not null check (length(title) between 1 and 200),
  body       text not null default '' check (length(body) <= 2000),
  created_at timestamptz not null default now()
);

create index announcements_event_idx on announcements (event_id, created_at desc);
