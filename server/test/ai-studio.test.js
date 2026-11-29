// AI studio + assistant v2 tests (task 21). LLM calls run against a local fake
// OpenAI-compatible server (like server/test/ai.test.js). Covers:
//   - migration 210: ai_usage metering + ai_limits caps (limit reached -> 429)
//   - assistant v2: trivial config answers (no LLM/usage), question cache,
//     hallucinated session ids stripped, allow-listed links, fallback answer
//   - GET /:slug/recommendations (works without LLM, empty reasons)
//   - admin studio: deterministic /check issues, {draft}-only generators,
//     POST /apply persistence, role enforcement
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { loadEventConfigFile } from '../seed.js';
import { importEventConfig } from '../services/eventConfig.js';
import { detectQuestionLang, parseAssistantReply, trivialAnswer } from '../routes/ai.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

const realFetch = globalThis.fetch;
const envSnapshot = { ...process.env };
after(async () => {
  globalThis.fetch = realFetch;
  process.env = envSnapshot;
});

const pool = createPool();
await runMigrations(pool);
// Hermetic metering: caps count rows per day, so stale rows from earlier runs
// of any test file must not trip checkLimit in these tests.
await pool.query('delete from ai_usage');

const rand = randomUUID().slice(0, 8);
const slug = `studio-${rand}`;
const ADMIN = `admin-${rand}@studio.test`;
const STAFF = `staff-${rand}@studio.test`;
const ATT = `att-${rand}@studio.test`;

// Second event for multi-event isolation checks.
const otherSlug = `other-${rand}`;

await importEventConfig(pool, loadEventConfigFile(), { slug, status: 'published' });
await importEventConfig(pool, { event: { name: 'Other Event', date: '' } }, { slug: otherSlug, status: 'draft' });

// ---- fake OpenAI-compatible LLM ---------------------------------------------
// Picks a canned reply from the prompt text; records every call so tests can
// assert how often the LLM was actually asked.

let llmCalls = 0;
const fake = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    llmCalls += 1;
    const reply = (content) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      }));
    };

    if (raw.includes('event assistant')) {
      // First call hallucinates an unknown session id and an unknown room id;
      // the model may also echo prose instead of JSON — handled leniently.
      if (raw.includes('q_hallucinate')) {
        return reply(
          JSON.stringify({
            answer: 'You should join session xyz-nope in room nowhere.',
            sessionIds: ['xyz-nope'],
            roomIds: ['nowhere'],
            links: [{ label: 'Open', href: '/?s=xyz-nope' }],
          })
        );
      }
      if (raw.includes('q_links')) {
        return reply(
          JSON.stringify({
            answer: 'The keynote is in BCT1 Aurel.',
            sessionIds: ['main'],
            roomIds: ['aurel'],
            links: [
              { label: 'Open session', href: '/?s=main' },
              { label: 'Route', href: `/map.html?e=${slug}&to=aurel` },
              { label: 'Evil', href: 'https://evil.example/steal' },
              { label: 'Bogus', href: '/?s=does-not-exist' },
            ],
          })
        );
      }
      return reply(
        JSON.stringify({ answer: 'Here is what I know about the event.', sessionIds: [], roomIds: [], links: [] })
      );
    }
    if (raw.includes('session descriptions')) {
      return reply(JSON.stringify({ desc: 'A grounded description of the session.' }));
    }
    if (raw.includes('You translate event program entries')) {
      return reply(
        JSON.stringify({
          items: [
            { id: 'main', title: 'Hlavný program', desc: 'Otvárací keynote.' },
            { id: 'ghost', title: 'should be dropped', desc: '' },
          ],
        })
      );
    }
    if (raw.includes('push announcements')) {
      return reply(JSON.stringify({ title: 'Breakouts soon', text: 'Breakouts start at 11:00.' }));
    }
    if (raw.includes('attendee FAQ')) {
      return reply(
        JSON.stringify({ items: [{ q: 'When is lunch?', a: 'Lunch is served from 12:00.' }] })
      );
    }
    if (raw.includes('live-quiz questions')) {
      return reply(
        JSON.stringify({
          title: 'Material quiz',
          questions: [
            { text: 'Q1?', options: ['A', 'B', 'C', 'D'], correct: 1 },
            { text: 'Q2?', options: ['A', 'B'], correct: 0 },
          ],
        })
      );
    }
    if (raw.includes('one-line recommendations')) {
      return reply(
        JSON.stringify({ reasons: [{ sessionId: 'b1', reason: 'Matches your AI interests.' }] })
      );
    }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no prompt match' }));
  });
});
await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
const fakeLlmUrl = `http://127.0.0.1:${fake.address().port}`;

beforeEach(() => {
  globalThis.fetch = realFetch;
  process.env.LLM_BASE_URL = fakeLlmUrl;
  process.env.LLM_API_KEY = 'test-key';
  process.env.LLM_MODEL = 'fake-model';
  llmCalls = 0;
});

function jar() {
  return { cookie: '' };
}

async function call(base, path, { method = 'GET', body, jar: j } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (j?.cookie) headers.cookie = j.cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (j) {
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      if (name === 'evvy_sid') j.cookie = `evvy_sid=${pair.slice(eq + 1)}`;
    }
  }
  return res;
}

async function devLogin(base, email, role, j) {
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200, `dev-login for ${email} succeeded`);
  return (await res.json()).user;
}

async function usageCount(where, params) {
  const { rows } = await pool.query(`select count(*)::int as n from ai_usage where ${where}`, params);
  return rows[0].n;
}

async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}

const admin = jar();
const staff = jar();
const att = jar();

// ---- pure helpers -----------------------------------------------------------

test('language detection: profile lang unless the question clearly differs', () => {
  assert.equal(detectQuestionLang('What is the wifi password?', 'en'), 'en');
  assert.equal(detectQuestionLang('What is the wifi password?', 'de'), 'en'); // clearly English
  assert.equal(detectQuestionLang('Kde je wifi heslo?', 'en'), 'sk');
  assert.equal(detectQuestionLang('Wo ist der Raum?', 'en'), 'de');
  assert.equal(detectQuestionLang('lunch?', 'sk'), 'sk'); // nothing clear -> profile lang
});

test('trivial answers come from config, localized', () => {
  const config = { event: { wifi: { ssid: 'EvvyGuest', password: 'pw' }, helpdesk: '1234' } };
  const wifi = trivialAnswer('What is the wifi password?', config, 'en');
  assert.ok(wifi.answer.includes('EvvyGuest') && wifi.answer.includes('pw'));
  assert.equal(wifi.lang, 'en');
  assert.deepEqual(wifi.links, []);
  const help = trivialAnswer('Wo ist der helpdesk?', config, 'de');
  assert.ok(help.answer.includes('1234'));
  assert.equal(trivialAnswer('What is the schedule?', config, 'en'), null);
});

test('parseAssistantReply: JSON contract, lenient prose fallback', () => {
  const parsed = parseAssistantReply('{"answer":"Hi","sessionIds":["b1"],"roomIds":[],"links":[]}');
  assert.equal(parsed.answer, 'Hi');
  assert.deepEqual(parsed.sessionIds, ['b1']);
  const prose = parseAssistantReply('The event is TECH FORWARD on 12 May 2027.');
  assert.equal(prose.answer, 'The event is TECH FORWARD on 12 May 2027.');
  assert.deepEqual(prose.sessionIds, []);
  const fenced = parseAssistantReply('```json\n{"answer":"x"}\n```');
  assert.equal(fenced.answer, 'x');
});

// ---- routes -----------------------------------------------------------------

test('studio: roles enforced (401 anon, 403 attendee/staff-ok)', async () => {
  await withServer(createApp({ pool }), async (base) => {
    await devLogin(base, ADMIN, 'admin', admin);
    await devLogin(base, STAFF, 'staff', staff);
    await devLogin(base, ATT, 'attendee', att);

    const anon = await call(base, `/api/admin/ai/check/${slug}`);
    assert.equal(anon.status, 401);

    const denied = await call(base, `/api/admin/ai/check/${slug}`, { jar: att });
    assert.equal(denied.status, 403);

    const staffOk = await call(base, `/api/admin/ai/check/${slug}`, { jar: staff });
    assert.equal(staffOk.status, 200);

    const genDenied = await call(base, '/api/admin/ai/describe', {
      method: 'POST',
      body: { eventSlug: slug, sessionId: 'main' },
      jar: att,
    });
    assert.equal(genDenied.status, 403);
  });
});

test('check/:slug is deterministic and flags the seeded placeholders', async () => {
  await withServer(createApp({ pool }), async (base) => {
    // Task 32 gave the demo event real content, so the placeholder checks run
    // against a dedicated placeholder config (the point stands: the checker
    // must flag missing descriptions, missing translations, no floor plan).
    const phSlug = `studio-ph-${randomUUID().slice(0, 8)}`;
    await importEventConfig(pool, {
      event: { name: 'Placeholders', date: '', languages: ['en', 'sk', 'de'] },
      rooms: [{ id: 'r1', name: 'Room 1', capacity: 40 }],
      sessions: [{ id: 'p1', title: 'Talk', start: '09:00', end: '10:00', room: 'r1', desc: '[ADD DESCRIPTION]' }],
    }, { slug: phSlug, status: 'published' });
    llmCalls = 0;
    const res = await call(base, `/api/admin/ai/check/${phSlug}`, { jar: admin });
    assert.equal(res.status, 200);
    const { issues } = await res.json();
    assert.ok(Array.isArray(issues));
    const codes = new Set(issues.map((i) => i.code));
    // placeholder config: placeholder desc, no translations, no floor plan
    assert.ok(codes.has('session_no_desc'), 'placeholder descs flagged');
    assert.ok(codes.has('missing_translations'), 'missing translations flagged');
    assert.ok(codes.has('no_floor_plan'), 'no floor plan flagged');
    assert.ok(!codes.has('room_overlap'), 'single session has no room overlap');
    // deterministic: no LLM call was made
    assert.equal(llmCalls, 0);
    // every issue has severity + code + message
    assert.ok(issues.every((i) => i.severity && i.code && i.message));
  });
});

test('check/:slug detects room and speaker overlaps', async () => {
  // Two overlapping sessions in the same room, shared speaker, small room.
  await importEventConfig(pool, {
    event: { name: 'Clash', date: '', attendees: 10, languages: ['en'] },
    rooms: [{ id: 'r1', name: 'R1', capacity: 5 }],
    speakers: [{ id: 'sp1', name: 'One' }],
    sessions: [
      { id: 'a', title: 'A', start: '09:00', end: '10:00', room: 'r1', speakers: ['sp1'], desc: 'A', capacity: 100 },
      { id: 'b', title: 'B', start: '09:30', end: '10:30', room: 'r1', speakers: ['sp1'], desc: 'B' },
    ],
  }, { slug: `clash-${rand}`, status: 'published' });
  await withServer(createApp({ pool }), async (base) => {
    const res = await call(base, `/api/admin/ai/check/clash-${rand}`, { jar: admin });
    const { issues } = await res.json();
    const codes = issues.map((i) => i.code);
    assert.ok(codes.includes('room_overlap'));
    assert.ok(codes.includes('speaker_overlap'));
    assert.ok(codes.includes('room_capacity'), 'session capacity above room capacity flagged');
  });
  await pool.query('delete from events where slug = $1', [`clash-${rand}`]);
});

test('assistant: trivial wifi question answered from config without LLM or usage', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const before = await usageCount('true');
    const res = await call(base, `/api/events/${slug}/assistant`, {
      method: 'POST',
      body: { question: 'What is the wifi password?' },
      jar: att,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.answer.toLowerCase().includes('wi-fi') || data.answer.toLowerCase().includes('network'));
    assert.equal(llmCalls, 0, 'no LLM call for trivial questions');
    assert.equal(await usageCount('true'), before, 'ai_usage unchanged for trivial answers');

    // anon 401, validation 400, unknown event 404
    const anon = await call(base, `/api/events/${slug}/assistant`, { method: 'POST', body: { question: 'x' } });
    assert.equal(anon.status, 401);
    const blank = await call(base, `/api/events/${slug}/assistant`, { method: 'POST', body: { question: ' ' }, jar: att });
    assert.equal(blank.status, 400);
    const missing = await call(base, '/api/events/nope/assistant', { method: 'POST', body: { question: 'x' }, jar: att });
    assert.equal(missing.status, 404);
  });
});

test('assistant: hallucinated session id is stripped; valid ids and links survive', async () => {
  await withServer(createApp({ pool }), async (base) => {
    // All references invalid -> safe fallback answer, no links.
    const bad = await call(base, `/api/events/${slug}/assistant`, {
      method: 'POST',
      body: { question: 'q_hallucinate: where should I go?', lang: 'en' },
      jar: att,
    });
    assert.equal(bad.status, 200);
    const badData = await bad.json();
    assert.ok(!badData.answer.toLowerCase().includes('xyz-nope'), 'hallucinated id not echoed');
    assert.deepEqual(badData.sources, { sessions: [], rooms: [] });
    assert.deepEqual(badData.links, []);
    assert.equal(llmCalls, 1, 'one LLM call was metered');

    // Mixed references: valid session/room survive, junk links are dropped.
    const good = await call(base, `/api/events/${slug}/assistant`, {
      method: 'POST',
      body: { question: 'q_links: where is the keynote?', lang: 'en' },
      jar: att,
    });
    assert.equal(good.status, 200);
    const goodData = await good.json();
    assert.deepEqual(goodData.sources.sessions, ['main']);
    assert.deepEqual(goodData.sources.rooms, ['aurel']);
    assert.equal(goodData.links.length, 2, 'evil + unknown-id links dropped');
    const hrefs = goodData.links.map((l) => l.href);
    assert.ok(hrefs.includes('/?s=main'));
    assert.ok(hrefs.includes(`/map.html?e=${slug}&to=aurel`));
    assert.ok(hrefs.every((h) => h.startsWith('/')), 'all links are same-origin allow-listed');
  });
});

test('assistant: identical question hits the cache (no second LLM call)', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const q = { question: 'Tell me something unique about the schedule, cache test.' };
    const first = await call(base, `/api/events/${slug}/assistant`, { method: 'POST', body: q, jar: att });
    assert.equal(first.status, 200);
    const callsAfterFirst = llmCalls;
    const second = await call(base, `/api/events/${slug}/assistant`, { method: 'POST', body: q, jar: att });
    assert.equal(second.status, 200);
    assert.equal(llmCalls, callsAfterFirst, 'cache hit did not call the LLM');
    assert.deepEqual(await second.json(), await first.json());
  });
});

test('assistant: limit reached -> 429 ai_limit_reached, usage recorded per call', async () => {
  await withServer(createApp({ pool }), async (base) => {
    // Start from a clean per-user meter (earlier tests made LLM calls as ATT).
    await pool.query(`delete from ai_usage where user_id = (select id from users where email = $1)`, [ATT]);
    await pool.query(`update ai_limits set per_user_daily = 2, daily_calls = 1000 where scope = 'global'`);
    try {
      // The wifi question above is trivial (no LLM). Use unique non-trivial
      // questions; the cache is keyed per question so each is a fresh call.
      for (let i = 0; i < 2; i++) {
        const res = await call(base, `/api/events/${slug}/assistant`, {
          method: 'POST',
          body: { question: `limit test number ${i}, what can you tell me?` },
          jar: att,
        });
        assert.equal(res.status, 200);
      }
      const capped = await call(base, `/api/events/${slug}/assistant`, {
        method: 'POST',
        body: { question: 'one call too many, what can you tell me?' },
        jar: att,
      });
      assert.equal(capped.status, 429);
      assert.equal((await capped.json()).error, 'ai_limit_reached');

      // Trivial + cached questions still work under the cap.
      const trivial = await call(base, `/api/events/${slug}/assistant`, {
        method: 'POST',
        body: { question: 'What is the wifi password?' },
        jar: att,
      });
      assert.equal(trivial.status, 200);
    } finally {
      await pool.query(`update ai_limits set per_user_daily = 30, daily_calls = 500 where scope = 'global'`);
      // Reset the user's meter for later tests.
      await pool.query(`delete from ai_usage where user_id = (select id from users where email = $1)`, [ATT]);
    }
  });
});

test('recommendations: 200 array (max 3), real sessions, LLM reasons degrade gracefully', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const res = await call(base, `/api/events/${slug}/recommendations`, { jar: att });
    assert.equal(res.status, 200);
    const items = await res.json();
    assert.ok(Array.isArray(items));
    assert.ok(items.length <= 3);
    assert.ok(items.every((i) => i.sessionId && i.title));
    const { rows: known } = await pool.query(`select id from sessions where event_id = (select id from events where slug = $1)`, [slug]);
    const knownIds = new Set(known.map((r) => r.id));
    assert.ok(items.every((i) => knownIds.has(i.sessionId)), 'recommendations are real sessions');

    // Anon 401.
    const anon = await call(base, `/api/events/${slug}/recommendations`);
    assert.equal(anon.status, 401);
  });
});

test('recommendations still work with the LLM turned off (empty reasons)', async () => {
  const realBase = process.env.LLM_BASE_URL;
  delete process.env.LLM_BASE_URL;
  try {
    await withServer(createApp({ pool }), async (base) => {
      const res = await call(base, `/api/events/${slug}/recommendations`, { jar: att });
      assert.equal(res.status, 200);
      const items = await res.json();
      assert.ok(Array.isArray(items));
      assert.ok(items.every((i) => i.reason === ''));
    });
  } finally {
    process.env.LLM_BASE_URL = realBase;
  }
});

test('studio generators return {draft} only and persist nothing', async () => {
  await withServer(createApp({ pool }), async (base) => {
    // describe
    const desc = await call(base, '/api/admin/ai/describe', {
      method: 'POST',
      body: { eventSlug: slug, sessionId: 'main' },
      jar: admin,
    });
    assert.equal(desc.status, 200);
    const descDraft = (await desc.json()).draft;
    assert.equal(descDraft.kind, 'desc');
    assert.equal(descDraft.sessionId, 'main');
    assert.ok(descDraft.desc.includes('grounded description'));
    const { rows: [sessionDesc] } = await pool.query(`select "desc" from sessions where event_id = (select id from events where slug = $1) and id = 'main'`, [slug]);
    assert.ok(!sessionDesc.desc.includes('grounded description'), 'describe persisted nothing');

    // translate (ghost id dropped by the studio validator)
    const tr = await call(base, '/api/admin/ai/translate', {
      method: 'POST',
      body: { eventSlug: slug, target: 'sk', sessionIds: ['main'] },
      jar: admin,
    });
    assert.equal(tr.status, 200);
    const trDraft = (await tr.json()).draft;
    assert.equal(trDraft.kind, 'translate');
    assert.equal(trDraft.target, 'sk');
    assert.deepEqual(trDraft.items.map((i) => i.sessionId), ['main']);
    const { rows: [ev] } = await pool.query(`select config from events where slug = $1`, [slug]);
    assert.ok(!ev.config.i18n?.sk, 'translate persisted nothing');

    // announcement
    const ann = await call(base, '/api/admin/ai/announcement', {
      method: 'POST',
      body: { eventSlug: slug, topic: 'Breakouts at 11:00', audience: 'all' },
      jar: admin,
    });
    assert.equal(ann.status, 200);
    const annDraft = (await ann.json()).draft;
    assert.equal(annDraft.kind, 'announcement');
    assert.ok(annDraft.text.includes('11:00'));

    // faq
    const faq = await call(base, '/api/admin/ai/faq', { method: 'POST', body: { eventSlug: slug }, jar: admin });
    assert.equal(faq.status, 200);
    const faqDraft = (await faq.json()).draft;
    assert.equal(faqDraft.kind, 'faq');
    assert.ok(faqDraft.items.length >= 1);
    const { rowCount: faqPages } = await pool.query(`select 1 from pages where event_id = (select id from events where slug = $1) and slug = 'faq'`, [slug]);
    assert.equal(faqPages, 0, 'faq persisted nothing');

    // quiz-from-material (pasted text)
    const quiz = await call(base, '/api/admin/ai/quiz-from-material', {
      method: 'POST',
      body: { eventSlug: slug, text: 'Our product reduces latency by 40 percent.' },
      jar: admin,
    });
    assert.equal(quiz.status, 200);
    const quizDraft = (await quiz.json()).draft;
    assert.equal(quizDraft.kind, 'quiz');
    assert.ok(quizDraft.questions.length >= 1);
    const { rowCount: quizCount } = await pool.query(
      `select 1 from quizzes where event_id = (select id from events where slug = $1) and title = 'Material quiz'`,
      [slug]
    );
    assert.equal(quizCount, 0, 'quiz persisted nothing');

    // quiz-from-material by id: the task-20 materials store does not exist
    const mocked = await call(base, '/api/admin/ai/quiz-from-material', {
      method: 'POST',
      body: { eventSlug: slug, materialId: 'mat-1' },
      jar: admin,
    });
    assert.equal(mocked.status, 400);
    assert.equal((await mocked.json()).error, 'material_unavailable');

    // validation
    const badTarget = await call(base, '/api/admin/ai/translate', {
      method: 'POST',
      body: { eventSlug: slug, target: 'xx' },
      jar: admin,
    });
    assert.equal(badTarget.status, 400);
    const missing = await call(base, '/api/admin/ai/describe', {
      method: 'POST',
      body: { eventSlug: slug, sessionId: 'ghost' },
      jar: admin,
    });
    assert.equal(missing.status, 404);
    const other = await call(base, '/api/admin/ai/describe', {
      method: 'POST',
      body: { eventSlug: otherSlug, sessionId: 'main' },
      jar: admin,
    });
    assert.equal(other.status, 404, 'session must belong to the given event');
  });
});

test('apply persists reviewed drafts (desc, translate, announcement, faq, quiz)', async () => {
  await withServer(createApp({ pool }), async (base) => {
    // desc: updates the sessions table AND the raw config jsonb
    const desc = await call(base, '/api/admin/ai/apply', {
      method: 'POST',
      body: { eventSlug: slug, kind: 'desc', draft: { sessionId: 'main', desc: 'Applied description.' } },
      jar: admin,
    });
    assert.equal(desc.status, 200);
    const { rows: [s] } = await pool.query(
      `select "desc" from sessions where event_id = (select id from events where slug = $1) and id = 'main'`,
      [slug]
    );
    assert.equal(s.desc, 'Applied description.');
    const { rows: [ev1] } = await pool.query(`select config from events where slug = $1`, [slug]);
    assert.equal(ev1.config.sessions.find((x) => x.id === 'main').desc, 'Applied description.');

    // translate: lands in events.config.i18n.sk.sessions
    const tr = await call(base, '/api/admin/ai/apply', {
      method: 'POST',
      body: {
        eventSlug: slug,
        kind: 'translate',
        draft: { target: 'sk', items: [{ sessionId: 'main', title: 'Hlavný program', desc: 'Preložené.' }] },
      },
      jar: admin,
    });
    assert.equal(tr.status, 200);
    const { rows: [ev2] } = await pool.query(`select config from events where slug = $1`, [slug]);
    assert.equal(ev2.config.i18n.sk.sessions.main.title, 'Hlavný program');

    // announcement: visible through the live announcements feed
    const ann = await call(base, '/api/admin/ai/apply', {
      method: 'POST',
      body: { eventSlug: slug, kind: 'announcement', draft: { title: 'Hi', text: 'Doors open.', audience: 'all' } },
      jar: admin,
    });
    assert.equal(ann.status, 200);
    const annOut = (await ann.json()).applied;
    const { rows: [annRow] } = await pool.query(`select title, body, audience from announcements where id = $1`, [annOut.id]);
    assert.equal(annRow.body, 'Doors open.');
    assert.equal(annRow.audience, 'all');

    // faq: creates the deterministic 'faq' page
    const faq = await call(base, '/api/admin/ai/apply', {
      method: 'POST',
      body: { eventSlug: slug, kind: 'faq', draft: { items: [{ q: 'Lunch?', a: 'At 12:00.' }] } },
      jar: admin,
    });
    assert.equal(faq.status, 200);
    const { rows: [page] } = await pool.query(`select title, blocks from pages where event_id = (select id from events where slug = $1) and slug = 'faq'`, [slug]);
    assert.equal(page.title, 'FAQ');
    assert.ok(JSON.stringify(page.blocks).includes('Lunch?'));
    // applying again replaces the page, not duplicates it
    await call(base, '/api/admin/ai/apply', {
      method: 'POST',
      body: { eventSlug: slug, kind: 'faq', draft: { items: [{ q: 'Wi-Fi?', a: 'EvvyGuest.' }] } },
      jar: admin,
    });
    const { rowCount: faqCount } = await pool.query(`select 1 from pages where event_id = (select id from events where slug = $1) and slug = 'faq'`, [slug]);
    assert.equal(faqCount, 1);

    // quiz: a real task-07 quiz in draft state
    const quiz = await call(base, '/api/admin/ai/apply', {
      method: 'POST',
      body: {
        eventSlug: slug,
        kind: 'quiz',
        draft: { title: 'Reviewed quiz', questions: [{ text: 'Q?', options: ['A', 'B', 'C', 'D'], correct: 2 }] },
      },
      jar: admin,
    });
    assert.equal(quiz.status, 200);
    const { rows: [q] } = await pool.query(`select id, state, kind from quizzes where id = $1`, [(await quiz.json()).applied.quizId]);
    assert.equal(q.state, 'draft');
    assert.equal(q.kind, 'quiz');
    const { rowCount: qq } = await pool.query(`select 1 from quiz_questions where quiz_id = $1`, [q.id]);
    assert.equal(qq, 1);

    // invalid drafts rejected
    const bad = await call(base, '/api/admin/ai/apply', {
      method: 'POST',
      body: { eventSlug: slug, kind: 'quiz', draft: { title: 'x', questions: [] } },
      jar: admin,
    });
    assert.equal(bad.status, 400);
    const badKind = await call(base, '/api/admin/ai/apply', {
      method: 'POST',
      body: { eventSlug: slug, kind: 'nope', draft: {} },
      jar: admin,
    });
    assert.equal(badKind.status, 400);
  });
});

test('LLM not configured -> 503 llm_unavailable for generators, checks still work', async () => {
  const realBase = process.env.LLM_BASE_URL;
  delete process.env.LLM_BASE_URL;
  try {
    await withServer(createApp({ pool }), async (base) => {
      const before = await usageCount('true');
      const res = await call(base, '/api/admin/ai/describe', {
        method: 'POST',
        body: { eventSlug: slug, sessionId: 'main' },
        jar: admin,
      });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error, 'llm_unavailable');
      assert.equal(await usageCount('true'), before, 'nothing metered when not configured');

      const check = await call(base, `/api/admin/ai/check/${slug}`, { jar: admin });
      assert.equal(check.status, 200, 'deterministic check needs no LLM');
    });
  } finally {
    process.env.LLM_BASE_URL = realBase;
  }
});

test('usage rows carry feature/model/tokens (API usage object wins, else estimate)', async () => {
  await withServer(createApp({ pool }), async (base) => {
    await call(base, `/api/events/${slug}/assistant`, {
      method: 'POST',
      body: { question: 'metering shape test: tell me about the venue.' },
      jar: att,
    });
    const { rows } = await pool.query(
      `select feature, model, prompt_tokens, completion_tokens, ok from ai_usage
        where user_id = (select id from users where email = $1) and feature = 'assistant'
        order by created_at desc limit 1`,
      [ATT]
    );
    assert.equal(rows[0].feature, 'assistant');
    assert.equal(rows[0].model, 'fake-model');
    assert.equal(rows[0].prompt_tokens, 11, 'usage object tokens recorded');
    assert.equal(rows[0].completion_tokens, 7);
    assert.equal(rows[0].ok, true);
  });
});

test('static studio pages are served', async () => {
  await withServer(createApp({ pool }), async (base) => {
    for (const page of ['/ai-studio.html', '/js/ai-studio.js', '/js/i18n/ai.js', '/assistant.html', '/js/ai.js']) {
      const res = await fetch(`${base}${page}`);
      assert.equal(res.status, 200, `${page} served`);
    }
  });
});

after(async () => {
  fake.closeAllConnections?.();
  await new Promise((resolve) => fake.close(resolve));
  await pool.query('delete from events where slug = any($1)', [[slug, otherSlug]]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, STAFF, ATT]]);
  await pool.query('delete from ai_usage');
  await pool.end();
});
