-- 280_map3d.sql — 3D venue map (task 28): vertical geometry for floors and
-- connector kinds on edges. Everything else (floors, POIs, node/edge graph)
-- comes from 150_map_v2.sql; this migration only adds the 3rd dimension.
--
-- Convention: 1 grid unit ≈ 1 metre. elevation is the height of the floor's
-- walking surface above ground; when it is null the API falls back to
-- ordinal * 4 m so stacked floors just work without any setup.

-- Slab height in metres already had a name conflict: map_floors.height has
-- meant the floor-plan IMAGE pixel height since 150_map_v2.sql, so the real
-- height of the floor (slab) is stored as height_m and exposed by the 3D API
-- as "height".
alter table map_floors add column if not exists elevation numeric default null;
alter table map_floors add column if not exists height_m numeric not null default 3;

-- Cross-floor connector kind on edges: null = same-floor corridor (the task-15
-- default), 'stairs' | 'elevator' | 'ramp' mark vertical links. Values are
-- validated in the API/seed, not by a constraint, so legacy editors that
-- ignore the column keep working.
alter table map_edges add column if not exists kind text;
