-- 240_feedback_recap.sql — after-event feedback loop (task 24): per-user
-- session ratings (1..5 stars + optional comment, one row per rater), the
-- fixed post-event survey (one response per user), externally hosted session
-- recordings (links only — nothing is transcoded here) and the moderated
-- event photo gallery (uploads start as 'pending' until staff approve them).

create table ratings (
  event_id   uuid not null references events (id) on delete cascade,
  session_id text not null,
  user_id    uuid not null references users (id) on delete cascade,
  stars      integer not null check (stars between 1 and 5),
  comment    text,
  created_at timestamptz not null default now(),
  primary key (event_id, session_id, user_id),
  foreign key (event_id, session_id) references sessions (event_id, id) on delete cascade
);

create index ratings_event_idx on ratings (event_id);

create table survey_responses (
  event_id   uuid not null references events (id) on delete cascade,
  user_id    uuid not null references users (id) on delete cascade,
  answers    jsonb not null default '{}',
  created_at timestamptz not null default now(),
  primary key (event_id, user_id)
);

create table recordings (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  session_id text,
  url        text not null,
  title      text not null,
  foreign key (event_id, session_id) references sessions (event_id, id) on delete cascade
);

create index recordings_event_idx on recordings (event_id);

create table photos (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  user_id    uuid references users (id) on delete set null,
  file_path  text not null,
  caption    text,
  status     text not null default 'pending' check (status in ('pending', 'approved', 'hidden')),
  created_at timestamptz not null default now()
);

create index photos_event_idx on photos (event_id);
