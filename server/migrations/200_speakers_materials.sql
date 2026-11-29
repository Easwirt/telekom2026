-- 200_speakers_materials.sql — speaker portal (task 20): links event speakers
-- to login accounts and stores presentation materials (slides, docs, links).
-- Files live on disk under UPLOAD_DIR with random names; the DB only keeps the
-- relative filename. speaker_users is unique per event on user_id (one account
-- speaks as one speaker per event) and re-linking moves the account.

create table speaker_users (
  event_id   uuid not null references events (id) on delete cascade,
  speaker_id text not null,
  user_id    uuid not null references users (id) on delete cascade,
  primary key (event_id, speaker_id),
  unique (event_id, user_id)
);

create table materials (
  id           uuid primary key default gen_random_uuid(),
  event_id     uuid not null references events (id) on delete cascade,
  session_id   text,
  speaker_id   text,
  title        text not null,
  kind         text not null check (kind in ('slides', 'doc', 'link')),
  file_path    text,
  url          text,
  visible_from text not null default 'now' check (visible_from in ('now', 'after_session')),
  created_by   uuid references users (id) on delete set null,
  created_at   timestamptz not null default now(),
  foreign key (event_id, session_id) references sessions (event_id, id) on delete cascade
);

create index materials_event_idx on materials (event_id);
create index materials_session_idx on materials (event_id, session_id);
