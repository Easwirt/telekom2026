-- 250_platform.sql — platform administration (task 25): MOCKED subscription
-- plans (limits and a label only — no billing, checkout or invoices), the
-- per-event plan assignment and a request_metrics ring buffer that feeds the
-- platform performance dashboard. Negative limits mean "unlimited" (same
-- convention as ai_limits in 210_ai_usage.sql).

create table plans (
  id             text primary key,
  name           text not null,
  max_events     int not null default -1,
  max_attendees  int not null default -1,
  ai_daily_calls int not null default -1,
  price_eur      numeric not null default 0 check (price_eur >= 0)
);

-- Seeded Free/Pro/Enterprise ladder; editable in place via PUT /api/platform/plans.
insert into plans (id, name, max_events, max_attendees, ai_daily_calls, price_eur) values
  ('free',       'Free',       -1,  100,  20,   0),
  ('pro',        'Pro',         5, 2000, 300,  49),
  ('enterprise', 'Enterprise', -1,   -1, 2000, 199)
on conflict (id) do nothing;

alter table events add column plan_id text not null default 'free' references plans (id);

-- In-process request metrics sink (ring buffer, trimmed by the middleware).
create table request_metrics (
  id     bigint generated always as identity primary key,
  ts     timestamptz not null default now(),
  route  text not null,
  status int not null,
  ms     int not null
);

create index request_metrics_ts_idx on request_metrics (ts desc);
