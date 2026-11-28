-- 090_maps.sql — floor-plan maps (task 09): one uploaded floor-plan image per
-- event plus named rectangle rooms in normalized 0..1 coordinates. The image
-- itself lives on disk under UPLOAD_DIR; only its relative filename is stored
-- here (image_path), served back as /uploads/<image_path>. Rooms are a jsonb
-- array of {id,name,x,y,w,h} so the map editor can replace them in one write.
create table maps (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null unique references events (id) on delete cascade,
  image_path text,
  width      integer,
  height     integer,
  rooms      jsonb not null default '[]',
  updated_at timestamptz not null default now()
);
