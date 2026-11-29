-- 230_networking_captions.sql — networking & live captions (task 23):
-- interest/lunch/networking meetups with members, and a per-session caption
-- channel with cached server-side translations. The caption SOURCE is mocked
-- (staff type lines or a scripted demo feed); translations are cached in
-- caption_translations so the LLM is only asked once per caption + language.

create table meetups (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  title      text not null check (length(title) between 1 and 200),
  topic      text not null default '' check (length(topic) <= 120),
  kind       text not null check (kind in ('interest', 'lunch', 'networking')),
  room_id    text,
  starts     text check (starts is null or length(starts) <= 60),
  capacity   integer check (capacity is null or capacity between 1 and 10000),
  created_by uuid not null references users (id) on delete cascade,
  created_at timestamptz not null default now(),
  -- room_id must be a room of the SAME event (composite FK on rooms' pk)
  foreign key (event_id, room_id) references rooms (event_id, id) on delete set null
);

create index meetups_event_idx on meetups (event_id, created_at);

create table meetup_members (
  meetup_id uuid not null references meetups (id) on delete cascade,
  user_id   uuid not null references users (id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (meetup_id, user_id)
);

create index meetup_members_user_idx on meetup_members (user_id);

create table captions (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  session_id text not null,
  lang       text not null check (length(lang) between 2 and 8),
  "text"     text not null check (length("text") between 1 and 2000),
  seq        integer not null check (seq >= 1),
  created_at timestamptz not null default now(),
  unique (event_id, session_id, seq)
);

create index captions_event_session_idx on captions (event_id, session_id, seq);

create table caption_translations (
  caption_id uuid not null references captions (id) on delete cascade,
  lang       text not null check (length(lang) between 2 and 8),
  "text"     text not null check (length("text") between 1 and 4000),
  primary key (caption_id, lang)
);
