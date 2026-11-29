-- 300_transcription.sql — real live transcription + session replays (task 30).
-- A capture device (speaker/staff) records the room with MediaRecorder; ~5 s
-- chunks are uploaded, transcribed server-side (OpenAI-compatible STT) and
-- pushed as live captions with start_ms/end_ms offsets relative to the
-- recording start. On stop the chunks are concatenated into a replay
-- (full.webm + transcript.vtt/txt) and registered in task 24's `recordings`
-- table; an LLM post-pass stores summary/chapters/quotes in recording_ai.

create table rec_sessions (
  id          uuid primary key default gen_random_uuid(),
  event_id    uuid not null references events (id) on delete cascade,
  session_id  text not null,
  started_by  uuid references users (id) on delete set null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  mime        text not null default 'audio/webm' check (length(mime) between 3 and 120),
  has_video   boolean not null default false,
  status      text not null default 'recording'
              check (status in ('recording', 'processing', 'ready', 'failed')),
  -- session_id must be a session of the SAME event (composite FK, like
  -- recordings in 240_feedback_recap.sql)
  foreign key (event_id, session_id) references sessions (event_id, id) on delete cascade
);

create index rec_sessions_event_idx on rec_sessions (event_id, session_id, started_at desc);

create table rec_chunks (
  rec_id      uuid not null references rec_sessions (id) on delete cascade,
  seq         integer not null check (seq >= 0),
  path        text not null check (length(path) between 1 and 400),
  bytes       integer not null check (bytes >= 0),
  transcribed boolean not null default false,
  primary key (rec_id, seq)
);

-- Caption timing relative to the recording start + the replay the caption
-- belongs to. Nullable: typed/scripted captions (task 23) keep nulls.
alter table captions
  add column if not exists start_ms integer check (start_ms is null or start_ms >= 0),
  add column if not exists end_ms   integer check (end_ms is null or end_ms >= 0),
  add column if not exists rec_id   uuid references rec_sessions (id) on delete cascade;

create index if not exists captions_rec_idx on captions (rec_id, start_ms);

create table recording_ai (
  rec_id     uuid primary key references rec_sessions (id) on delete cascade,
  summary    jsonb,
  chapters   jsonb,
  quotes     jsonb,
  created_at timestamptz not null default now()
);
