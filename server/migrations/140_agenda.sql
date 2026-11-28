-- 140_agenda.sql — personal agenda (task 14): one row per (user, event,
-- session) with the chosen plan (A = must-see, B = alternative for a time
-- clash) and a free-text note. Guests keep their agenda in localStorage and
-- merge it into these rows when they sign in. Cascade deletes keep rows tied
-- to their user and event. speakers.photo_url powers the speaker profile
-- sheet (optional field, event config may carry it).

create table agenda_items (
  user_id    uuid not null references users (id) on delete cascade,
  event_id   uuid not null references events (id) on delete cascade,
  session_id text not null,
  plan       text not null default 'A' check (plan in ('A', 'B')),
  note       text not null default '',
  created_at timestamptz not null default now(),
  primary key (user_id, event_id, session_id)
);

create index agenda_items_event_idx on agenda_items (event_id);

alter table speakers add column if not exists photo_url text;
