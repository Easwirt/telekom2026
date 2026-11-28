-- 030_users.sql — auth model (task 03): users with roles, single-use magic-link
-- login tokens and server-side sessions. Raw tokens/session ids are never
-- stored — only their HMAC-SHA256 hashes — so a DB leak cannot be replayed
-- as a cookie. citext makes emails case-insensitive end to end.
-- The login-session table is named auth_sessions because 002_events.sql
-- already uses `sessions` for the event program.

create extension if not exists citext;

create table users (
  id         uuid primary key default gen_random_uuid(),
  email      citext unique not null,
  name       text not null default '',
  role       text not null default 'attendee' check (role in ('admin', 'staff', 'speaker', 'attendee')),
  lang       text not null default 'en',
  created_at timestamptz not null default now()
);

create table login_tokens (
  token_hash text primary key,
  email      citext not null,
  expires_at timestamptz not null,
  used_at    timestamptz
);

create table auth_sessions (
  id_hash    text primary key,
  user_id    uuid not null references users (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index login_tokens_email_idx on login_tokens (email);
create index auth_sessions_user_id_idx on auth_sessions (user_id);
