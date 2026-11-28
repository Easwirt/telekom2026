-- 001_init.sql — first migration: app-level metadata store.
create table if not exists app_meta (
  key   text primary key,
  value text
);
