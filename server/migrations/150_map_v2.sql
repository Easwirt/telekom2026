-- 150_map_v2.sql — venue map v2 (task 15): several floors per event, points of
-- interest and a walkable node/edge graph for real routing (Dijkstra on the
-- server). Coordinates live on a 0..100 grid (like event.js rooms); floor-plan
-- images stay on disk under UPLOAD_DIR, only filenames are stored here.
-- A legacy single-image `maps` row (task 09) is treated as floor "0" by the
-- API whenever the event has no map_floors rows; graph nodes / POIs with
-- floor_id = null belong to that virtual floor.

create table map_floors (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  level      text not null,
  name       text not null,
  image_path text,
  width      integer,
  height     integer,
  ordinal    integer not null default 0,
  updated_at timestamptz not null default now()
);
create index map_floors_event_idx on map_floors (event_id, ordinal);

create table map_pois (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  floor_id   uuid references map_floors (id) on delete cascade,
  kind       text not null check (kind in ('toilet','restaurant','exit','elevator','stairs','info','other')),
  name       text not null,
  x          double precision not null,
  y          double precision not null,
  accessible boolean not null default true
);
create index map_pois_event_idx on map_pois (event_id);

create table map_nodes (
  id       uuid primary key default gen_random_uuid(),
  event_id uuid not null references events (id) on delete cascade,
  floor_id uuid references map_floors (id) on delete cascade,
  x        double precision not null,
  y        double precision not null,
  kind     text not null default 'path'
);
create index map_nodes_event_idx on map_nodes (event_id);

-- Undirected corridors: stored once per pair (a, b) with a < b (normalized in
-- the API). Cross-floor edges (stairs / elevator) simply join nodes whose
-- floor_id differs; accessible = false marks steps, narrow doors, … so the
-- step-free router can skip them.
create table map_edges (
  event_id   uuid not null references events (id) on delete cascade,
  a          uuid not null references map_nodes (id) on delete cascade,
  b          uuid not null references map_nodes (id) on delete cascade,
  accessible boolean not null default true,
  primary key (event_id, a, b)
);
create index map_edges_b_idx on map_edges (event_id, b);
