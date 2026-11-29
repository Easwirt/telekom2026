-- 290_trips.sql — AI trip planner (task 29). One row per saved trip plan:
-- the wizard input (origin/arrival/mode) and the generated plan JSON.
-- geo_cache keeps Nominatim/OSRM/Open-Meteo/Overpass responses keyed by a
-- normalized request string, so repeated plans stay within the free-API
-- fair-use limits and still work when the network is gone.

create table trips (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  user_id    uuid not null references users (id) on delete cascade,
  input      jsonb not null default '{}',
  plan       jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index trips_user_idx on trips (user_id, event_id, created_at desc);
create index trips_event_idx on trips (event_id, created_at desc);

create table geo_cache (
  key        text primary key,
  value      jsonb not null,
  created_at timestamptz not null default now()
);
