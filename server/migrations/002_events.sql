-- 002_events.sql — event content model (task 02): the event plus normalized
-- rooms, speakers, sessions, announcements and people mirroring public/event.js.
-- Child tables are keyed (event_id, stable text id) and cascade on event delete;
-- `ordinal` preserves the array order of event.js; the full raw config stays in
-- events.config jsonb for lossless export/import.

create table events (
  id         uuid primary key default gen_random_uuid(),
  slug       text unique not null,
  name       text not null,
  date       text not null default '',
  status     text not null default 'draft' check (status in ('draft', 'published')),
  config     jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table rooms (
  event_id uuid not null references events (id) on delete cascade,
  id       text not null,
  ordinal  integer not null,
  name     text not null,
  building text,
  floor    text,
  capacity integer not null default 0,
  x        double precision not null default 0,
  y        double precision not null default 0,
  w        double precision not null default 0,
  h        double precision not null default 0,
  primary key (event_id, id)
);

create table speakers (
  event_id uuid not null references events (id) on delete cascade,
  id       text not null,
  ordinal  integer not null,
  name     text not null,
  role     text,
  bio      text,
  lang     text not null default 'en',
  primary key (event_id, id)
);

create table sessions (
  event_id uuid not null references events (id) on delete cascade,
  id       text not null,
  ordinal  integer not null,
  title    text not null,
  "start"  text not null,
  "end"    text not null,
  room     text,
  speakers text[] not null default '{}',
  tags     text[] not null default '{}',
  "desc"   text,
  primary key (event_id, id),
  foreign key (event_id, room) references rooms (event_id, id) on delete set null
);

create table announcements (
  event_id uuid not null references events (id) on delete cascade,
  ordinal  integer not null,
  "at"     text not null,
  "text"   text not null,
  primary key (event_id, ordinal)
);

create table people (
  event_id uuid not null references events (id) on delete cascade,
  ordinal  integer not null,
  name     text not null,
  "from"   text,
  role     text,
  tags     text[] not null default '{}',
  langs    text[] not null default '{}',
  primary key (event_id, ordinal)
);
