-- 210_ai_usage.sql — AI usage metering (task 21): every server-side LLM call
-- (assistant, recommendations reasons, organizer studio generators) records one
-- row here so usage is metered and capped. Task 25 reads ai_usage/ai_limits —
-- do not rename the tables or columns. ai_limits holds the daily caps; the
-- 'global' scope row is seeded with the defaults (500 calls/day event-wide,
-- 30 calls/day per user) and can be updated in place.

create table ai_usage (
  id                uuid primary key default gen_random_uuid(),
  event_id          uuid references events (id) on delete set null,
  user_id           uuid references users (id) on delete set null,
  feature           text not null,
  model             text not null default '',
  prompt_tokens     int not null default 0,
  completion_tokens int not null default 0,
  ok                bool not null default true,
  created_at        timestamptz not null default now()
);

create index ai_usage_created_idx on ai_usage (created_at);
create index ai_usage_user_idx on ai_usage (user_id, created_at);

create table ai_limits (
  scope          text primary key default 'global',
  daily_calls    int not null default 500,
  per_user_daily int not null default 30
);

insert into ai_limits (scope, daily_calls, per_user_daily)
values ('global', 500, 30)
on conflict (scope) do nothing;
