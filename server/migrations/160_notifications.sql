-- 160_notifications.sql — notifications & preferences (task 16): a
-- quiet-by-default notification center. user_prefs defaults everything
-- nonessential OFF (general announcements, reminders) while keeping
-- schedule changes and workshop updates ON; profile_visible is opt-in.
-- notifications are per-user rows pushed over WS as {type:'notification'}.

create table user_prefs (
  user_id          uuid primary key references users (id) on delete cascade,
  notify_schedule  bool not null default true,
  notify_reminders bool not null default false,
  notify_workshops bool not null default true,
  notify_general   bool not null default false,
  profile_visible  bool not null default false
);

create table notifications (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references users (id) on delete cascade,
  event_id   uuid not null references events (id) on delete cascade,
  kind       text not null check (kind in ('schedule', 'reminder', 'workshop', 'general', 'ops')),
  title      text not null check (length(title) between 1 and 200),
  body       text not null default '' check (length(body) <= 2000),
  link       text,
  created_at timestamptz not null default now(),
  read_at    timestamptz
);

create index notifications_user_idx on notifications (user_id, created_at desc, id);
create index notifications_event_user_idx on notifications (event_id, user_id, read_at);

-- Targeted announcements (task 16): live.js already posts plain rows; the
-- new audience column defaults to 'all' so existing inserts keep working.
alter table announcements
  add column audience text not null default 'all'
    check (audience in ('all', 'staff', 'speakers', 'registered', 'checked_in'));
