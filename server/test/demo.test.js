// Demo seed test (task 32): the demo refresh must run twice in a row
// (idempotent, per seed-demo.js's contract) and leave enough coherent data
// behind that every page linked from hub.html shows something — and that the
// event config itself reads like a real conference, not a placeholder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { refreshDemoData } from '../seed-demo.js';
import { getEventConfig } from '../services/eventConfig.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1'; // demo data is dev-only by design

const pool = createPool();
await runMigrations(pool);

after(async () => {
  await pool.end();
});

test('seed-demo runs twice idempotently on the test DB', async () => {
  const first = await refreshDemoData(pool);
  assert.equal(first.seeded, true, `first refresh runs: ${first.reason}`);
  const second = await refreshDemoData(pool);
  assert.equal(second.seeded, true, `second refresh runs: ${second.reason}`);
  assert.equal(second.event.slug, 'tech-forward');

  // Idempotency, counted in the DB (not the return value): every
  // event-scoped table must converge to the same row count. The event id
  // changes on every refresh (replace semantics), so resolve it per count.
  const countOf = async (table) => {
    const { rows } = await pool.query(
      `select count(*)::int as count from ${table}
        where event_id = (select id from events where slug = 'tech-forward')`
    );
    return rows[0].count;
  };
  const before = {};
  for (const table of [
    'session_signups', 'questions', 'messages', 'meetups', 'ratings',
    'survey_responses', 'photos', 'materials', 'issues', 'staff_assignments',
    'pages', 'config_announcements', 'notifications',
  ]) {
    before[table] = await countOf(table);
  }
  await refreshDemoData(pool);
  for (const [table, count] of Object.entries(before)) {
    assert.equal(await countOf(table), count, `${table} count is stable across demo refreshes`);
  }
});

test('the demo event config looks like a real conference (counts, no placeholders)', async () => {
  const config = await getEventConfig(pool, 'tech-forward');
  assert.ok(config, 'tech-forward exists');

  assert.ok(config.sessions.length >= 18, `sessions >= 18 (got ${config.sessions.length})`);
  assert.ok(config.speakers.length >= 10, `speakers >= 10 (got ${config.speakers.length})`);
  assert.ok(config.rooms.length >= 8, `rooms >= 8 (got ${config.rooms.length})`);
  assert.ok((config.tracks ?? []).length >= 3, `tracks >= 3 (got ${(config.tracks ?? []).length})`);
  assert.ok(config.announcements.length >= 5, 'announcements through the day');
  assert.ok(config.people.length >= 8, 'networking profiles');
  assert.ok(config.rooms.filter((r) => (r.building ?? '').length > 0).length >= 2, 'two buildings');
  assert.ok(
    new Set(config.rooms.map((r) => r.floor)).size >= 2,
    'several floors'
  );

  // Every optional/invite session kept its signup metadata, and the demo
  // sessions that other parts of the stack rely on still exist.
  const byId = new Map(config.sessions.map((s) => [s.id, s]));
  for (const id of ['main', 'b1', 'b2', 'vip', 'lunch']) {
    assert.ok(byId.has(id), `session ${id} exists`);
  }
  assert.equal(byId.get('b1').access, 'optional');
  assert.equal(byId.get('vip').access, 'invite');
  assert.ok(byId.get('b1').capacity > 0, 'b1 has a capacity (full-workshop story)');

  // No placeholders anywhere in the exported config.
  const json = JSON.stringify(config);
  for (const marker of ['[ADD', '[KEYNOTE', '[SPEAKER', '[BREAKOUT', '[NETWORK]', '[PASSWORD]', '[HELPDESK', '[ROLE']) {
    assert.ok(!json.includes(marker), `no "${marker}" placeholder in the demo config`);
  }
  for (const s of config.sessions) {
    assert.ok((s.desc ?? '').length > 80, `session ${s.id} has a real description`);
    assert.ok(!/\[(ADD|KEYNOTE|SPEAKER)/i.test(s.title), `session ${s.id} title has no placeholder`);
  }
  for (const sp of config.speakers) {
    assert.ok((sp.bio ?? '').length > 80, `speaker ${sp.id} has a real bio`);
  }
  // Sessions in all three UI languages exist (en default + sk + de titles).
  const langs = new Set(config.speakers.map((s) => s.lang));
  for (const lang of ['en', 'sk', 'de']) assert.ok(langs.has(lang), `speakers present in ${lang}`);
});

test('the seeded demo data covers every feature page', async () => {
  const { rows: [event] } = await pool.query(`select id from events where slug = 'tech-forward'`);
  const one = async (sql, params = [event.id]) => {
    const { rows } = await pool.query(sql, params);
    return rows[0]?.count ?? 0;
  };

  assert.ok(await one(`select count(*)::int as count from registrations where event_id = $1`) >= 15, 'registrations >= 15');
  assert.ok(await one(`select count(*)::int as count from checkins c join registrations r on r.id = c.registration_id where r.event_id = $1`) >= 5, 'some check-ins');

  // The full workshop: b1 capacity is 12 — 12 confirmed + a real waitlist.
  const b1 = await pool.query(
    `select status, count(*)::int as count from session_signups
      where event_id = $1 and session_id = 'b1' group by status`,
    [event.id]
  );
  const confirmed = b1.rows.find((r) => r.status === 'confirmed')?.count ?? 0;
  const waitlist = b1.rows.find((r) => r.status === 'waitlist')?.count ?? 0;
  assert.ok(confirmed >= 12, `full workshop has 12 confirmed (got ${confirmed})`);
  assert.ok(waitlist >= 1, `full workshop has a waitlist (got ${waitlist})`);

  assert.ok(await one(`select count(*)::int as count from questions where event_id = $1`) >= 5, 'questions >= 5');
  assert.ok(await one(`select count(*)::int as count from questions where event_id = $1 and status = 'pending'`) >= 1, 'a pending question for the moderation demo');
  assert.ok(await one(`select count(*)::int as count from questions where event_id = $1 and status = 'answered'`) >= 1, 'an answered question');

  // Live quiz + poll with responses (>= 5 answers on the poll question).
  const { rows: active } = await pool.query(
    `select q.id, q.kind, (select count(*)::int from quiz_answers a join quiz_questions qq on qq.id = a.question_id where qq.quiz_id = q.id) as answers
       from quizzes q where q.event_id = $1 and q.state = 'active'`,
    [event.id]
  );
  const kinds = new Map(active.map((q) => [q.kind, q]));
  assert.ok(kinds.has('quiz'), 'an active quiz');
  assert.ok(kinds.has('poll'), 'an active poll');
  assert.ok((kinds.get('poll')?.answers ?? 0) >= 5, `poll responses >= 5 (got ${kinds.get('poll')?.answers})`);
  assert.ok((kinds.get('quiz')?.answers ?? 0) >= 5, 'quiz has responses (leaderboard works)');

  assert.ok(await one(`select count(*)::int as count from messages where event_id = $1 and channel = 'general'`) >= 3, '#general has messages');
  assert.ok(await one(`select count(*)::int as count from messages where event_id = $1 and channel like 'session-%'`) >= 1, 'a session chat has messages');
  assert.ok(await one(`select count(*)::int as count from messages where event_id = $1 and channel = 'staff'`) >= 1, 'the staff channel has messages');
  assert.ok(await one(`select count(*)::int as count from meetups where event_id = $1`) >= 3, 'meetup groups');
  assert.ok(await one(`select count(*)::int as count from ratings where event_id = $1`) >= 5, 'session ratings');
  assert.ok(await one(`select count(*)::int as count from survey_responses where event_id = $1`) >= 3, 'survey answers');
  assert.ok(await one(`select count(*)::int as count from photos where event_id = $1 and status = 'approved'`) >= 4, 'approved photos');
  assert.ok(await one(`select count(*)::int as count from photos where event_id = $1 and status = 'pending'`) >= 1, 'a photo in the moderation queue');
  assert.ok(await one(`select count(*)::int as count from materials where event_id = $1`) >= 3, 'speaker materials');
  assert.ok(await one(`select count(*)::int as count from issues where event_id = $1 and status = 'open'`) >= 1, 'an open issue for triage');
  assert.ok(await one(`select count(*)::int as count from staff_assignments where event_id = $1`) >= 3, 'staff duties');
  assert.ok(await one(`select count(*)::int as count from announcements where event_id = $1`) >= 2, 'targeted live announcements');
  assert.ok(await one(`select count(*)::int as count from notifications where event_id = $1`) >= 3, 'personal notifications');
  assert.ok(await one(`select count(*)::int as count from pages where event_id = $1 and staff_only = false`) >= 3, 'FAQ + sponsors + venue pages');
  assert.ok(await one(`select count(*)::int as count from ai_usage where event_id = $1`) >= 5, 'AI usage rows for the dashboards');

  // Speaker portal linkage: three demo speaker accounts map to s1/s2/s3.
  const { rows: links } = await pool.query(
    `select speaker_id from speaker_users where event_id = $1 order by speaker_id`,
    [event.id]
  );
  assert.deepEqual(links.map((r) => r.speaker_id), ['s1', 's2', 's3']);

  // The demo replay for b1 (task 30) exists and is ready.
  const replay = await one(
    `select count(*)::int as count from rec_sessions where event_id = $1 and session_id = 'b1' and status = 'ready'`
  );
  assert.ok(replay >= 1, 'seeded demo replay for b1');
});
