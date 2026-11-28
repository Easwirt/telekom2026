-- 080_pages.sql — AI-generated simple block pages (task 08). Each page
-- belongs to one event, has a per-event unique slug and stores its content
-- as a jsonb array of typed blocks (heading|text|image|list|button).

create table pages (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  slug       text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 120),
  title      text not null check (length(title) between 1 and 200),
  blocks     jsonb not null default '[]' check (jsonb_typeof(blocks) = 'array'),
  created_at timestamptz not null default now(),
  unique (event_id, slug)
);

create index pages_event_idx on pages (event_id, created_at desc, slug);
