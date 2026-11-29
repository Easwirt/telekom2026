-- 220_live_ops.sql — live operations (task 22): Q&A moderation state, issue
-- reports, staff assignments, the internal staff chat channel and the
-- staff-instructions page flag.
--
-- The per-event Q&A moderation switch is NOT a column: it lives in the
-- events.config jsonb as config.moderation = { enabled: bool } so the JSON
-- import/export round trip keeps carrying it (server/routes/live.js reads it).

-- Q&A moderation: every question carries a moderation state. Existing rows
-- count as already approved ('approved' default) so the task-06 live wall
-- keeps working unchanged; 'answered' keeps the question visible with its
-- answer; 'hidden' is soft-deleted for everyone but staff.
alter table questions
  add column status      text not null default 'approved'
    check (status in ('pending', 'approved', 'hidden', 'answered')),
  add column answer      text check (length(answer) <= 2000),
  add column answered_by uuid references users (id) on delete set null;

create index questions_moderation_idx on questions (event_id, status, votes desc, created_at);

-- Issue reports from any signed-in user ("projector dead", "spill in room"),
-- triaged by staff: ack -> resolved, optionally assigned to a staff member
-- (assignment fires an 'ops' notification through server/services/notify.js).
create table issues (
  id          uuid primary key default gen_random_uuid(),
  event_id    uuid not null references events (id) on delete cascade,
  user_id     uuid references users (id) on delete set null,
  kind        text not null check (kind in ('room', 'tech', 'safety', 'other')),
  room_id     text,
  "text"      text not null check (length("text") between 1 and 2000),
  status      text not null default 'open' check (status in ('open', 'ack', 'resolved')),
  assigned_to uuid references users (id) on delete set null,
  created_at  timestamptz not null default now()
);

create index issues_event_idx on issues (event_id, status, created_at desc);

-- Who is on duty for what: a duty title, optionally bound to one room and/or
-- one checkpoint (task 18), with free-form notes. Set wholesale by admins
-- (PUT replaces the event's list); staff read their own duties.
create table staff_assignments (
  id            uuid primary key default gen_random_uuid(),
  event_id      uuid not null references events (id) on delete cascade,
  user_id       uuid not null references users (id) on delete cascade,
  title         text not null check (length(title) between 1 and 200),
  room_id       text,
  checkpoint_id uuid references checkpoints (id) on delete set null,
  notes         text not null default '' check (length(notes) <= 2000),
  created_at    timestamptz not null default now()
);

create index staff_assignments_event_idx on staff_assignments (event_id, user_id);

-- Internal staff chat: relax the task-07 channel check so channel 'staff'
-- is storable at all. server/routes/chat.js still gates it to staff/admin.
do $$
declare
  con text;
begin
  select c.conname into con
    from pg_constraint c
   where c.conrelid = 'messages'::regclass
     and c.contype = 'c'
     and pg_get_constraintdef(c.oid) like '%channel%'
   order by c.conname
   limit 1;
  if con is not null then
    execute format('alter table messages drop constraint %I', con);
  end if;
end $$;

alter table messages
  add constraint messages_channel_check
  check (channel = 'general' or channel like 'session-%' or channel = 'staff');

-- Staff instructions are stored as a regular block page with the fixed slug
-- 'staff-instructions'; staff_only hides it from the public pages endpoint.
alter table pages add column staff_only boolean not null default false;
