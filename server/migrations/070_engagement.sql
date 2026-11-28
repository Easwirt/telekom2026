-- 070_engagement.sql — engagement layer (task 07): live quizzes/polls with
-- one answer per user per question, and chat messages in per-event channels
-- (#general or one channel per session, named "session-<session id>").
-- The active question a quiz is currently on is tracked with
-- quizzes.current_question_id; `activated_at` orders multiple active quizzes.

create table quizzes (
  id                  uuid primary key default gen_random_uuid(),
  event_id            uuid not null references events (id) on delete cascade,
  title               text not null check (length(title) between 1 and 200),
  kind                text not null default 'quiz' check (kind in ('quiz', 'poll')),
  state               text not null default 'draft' check (state in ('draft', 'active', 'ended')),
  current_question_id uuid,
  activated_at        timestamptz,
  created_at          timestamptz not null default now()
);

create index quizzes_event_idx on quizzes (event_id, activated_at desc, created_at desc);

create table quiz_questions (
  id         uuid primary key default gen_random_uuid(),
  quiz_id    uuid not null references quizzes (id) on delete cascade,
  "text"     text not null check (length("text") between 1 and 1000),
  options    jsonb not null default '[]' check (jsonb_typeof(options) = 'array'),
  correct    integer,
  position   integer not null check (position >= 0),
  constraint quiz_questions_correct_range check (correct is null or correct >= 0)
);

create index quiz_questions_quiz_idx on quiz_questions (quiz_id, position);

-- quiz_questions references quizzes above, so the back-reference is added now.
alter table quizzes
  add constraint quizzes_current_question_fk
  foreign key (current_question_id) references quiz_questions (id) on delete set null;

create table quiz_answers (
  id          uuid primary key default gen_random_uuid(),
  question_id uuid not null references quiz_questions (id) on delete cascade,
  user_id     uuid not null references users (id) on delete cascade,
  choice      integer not null check (choice >= 0),
  created_at  timestamptz not null default now(),
  unique (question_id, user_id)
);

create index quiz_answers_question_idx on quiz_answers (question_id, choice);
create index quiz_answers_user_idx on quiz_answers (user_id);

create table messages (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events (id) on delete cascade,
  channel    text not null check (channel = 'general' or channel like 'session-%'),
  user_id    uuid not null references users (id) on delete cascade,
  "text"     text not null check (length("text") between 1 and 2000),
  created_at timestamptz not null default now()
);

create index messages_channel_idx on messages (event_id, channel, created_at desc, id);
