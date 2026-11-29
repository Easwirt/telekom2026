-- 130_builder.sql — organizer builder (task 13): optional session metadata
-- (track, capacity, access), speaker profile fields (photo_url, links) and the
-- tracks table behind config.tracks. Everything here is additive: older
-- readers can ignore the new columns, event.js round-trip keeps working.

create table tracks (
  event_id uuid not null references events (id) on delete cascade,
  id       text not null,
  ordinal  integer not null,
  name     text not null,
  color    text,
  primary key (event_id, id)
);

alter table sessions
  add column if not exists track    text,
  add column if not exists capacity integer,
  add column if not exists access   text not null default 'open' check (access in ('open', 'optional', 'invite'));

alter table speakers
  add column if not exists photo_url text,
  add column if not exists links     jsonb not null default '[]';

-- sessions.track is enforced at the service level (builder routes +
-- importEventConfig), not with a composite FK: ON DELETE SET NULL on a
-- (event_id, track) key would also null event_id and break the row.
