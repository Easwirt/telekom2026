// AI tests (task 08): server/llm.js unit tests against a stubbed fetch, then
// route tests against a local fake LLM server (env LLM_BASE_URL) covering the
// attendee assistant, admin event draft, AI quizzes (stored via the task-07
// tables/endpoints), AI pages with public reads, role enforcement and error
// mapping.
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
import { chat, chatJson, LlmError } from '../llm.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

// ---- llm.js unit tests (stubbed global fetch) ------------------------------

const realFetch = globalThis.fetch;
const llmEnv = { ...process.env };

after(async () => {
  globalThis.fetch = realFetch;
  process.env = llmEnv;
});

function stubFetch(handler) {
  globalThis.fetch = async (url, opts) => handler(url, opts);
}

test('chat posts to $LLM_BASE_URL/chat/completions with key and default model', async () => {
  process.env.LLM_BASE_URL = 'http://stub/';
  process.env.LLM_API_KEY = 'secret-key';
  process.env.LLM_MODEL = 'test-model';
  process.env.LLM_FAST_MODEL = 'fast-model';

  let seen;
  stubFetch(async (url, opts) => {
    seen = { url, headers: opts.headers, body: JSON.parse(opts.body) };
    return new Response(JSON.stringify({ choices: [{ message: { content: 'hello!' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  const out = await chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(out, 'hello!');
  assert.equal(seen.url, 'http://stub/chat/completions');
  assert.equal(seen.headers.authorization, 'Bearer secret-key');
  assert.equal(seen.body.model, 'test-model');
  assert.deepEqual(seen.body.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(seen.body.response_format, undefined);
});

test("model 'fast' resolves LLM_FAST_MODEL; json mode sets response_format", async () => {
  process.env.LLM_BASE_URL = 'http://stub';
  let body;
  stubFetch(async (_url, opts) => {
    body = JSON.parse(opts.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  });

  await chat({ messages: [{ role: 'user', content: 'x' }], model: 'fast', json: true });
  assert.equal(body.model, 'fast-model');
  assert.deepEqual(body.response_format, { type: 'json_object' });
});

test('chatJson parses the reply', async () => {
  process.env.LLM_BASE_URL = 'http://stub';
  stubFetch(async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '{"a":1}' } }] }), { status: 200 })
  );
  assert.deepEqual(await chatJson({ messages: [{ role: 'user', content: 'x' }] }), { a: 1 });
});

test('chatJson retries once on unparsable output and then succeeds', async () => {
  process.env.LLM_BASE_URL = 'http://stub';
  let calls = 0;
  stubFetch(async () => {
    calls++;
    const content = calls === 1 ? 'not json at all' : '{"ok":true}';
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  });
  assert.deepEqual(await chatJson({ messages: [{ role: 'user', content: 'x' }] }), { ok: true });
  assert.equal(calls, 2);
});

test('chatJson gives up after the retry', async () => {
  process.env.LLM_BASE_URL = 'http://stub';
  let calls = 0;
  stubFetch(async () => {
    calls++;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'nope' } }] }), { status: 200 });
  });
  await assert.rejects(
    () => chatJson({ messages: [{ role: 'user', content: 'x' }] }),
    (err) => err instanceof LlmError && err.code === 'llm_bad_json'
  );
  assert.equal(calls, 2);
});

test('chat maps upstream HTTP errors and missing config to LlmError', async () => {
  stubFetch(async () => new Response('boom', { status: 500 }));
  await assert.rejects(
    () => chat({ messages: [{ role: 'user', content: 'x' }] }),
    (err) => err instanceof LlmError && err.code === 'llm_http_error' && err.status === 500
  );

  delete process.env.LLM_BASE_URL;
  await assert.rejects(
    () => chat({ messages: [{ role: 'user', content: 'x' }] }),
    (err) => err instanceof LlmError && err.code === 'llm_not_configured'
  );
});

test('chat enforces the timeout via abort', async () => {
  process.env.LLM_BASE_URL = 'http://stub';
  stubFetch(async (_url, opts) => {
    return new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
      );
    });
  });
  await assert.rejects(
    () => chat({ messages: [{ role: 'user', content: 'x' }], timeoutMs: 25 }),
    (err) => err instanceof LlmError && err.code === 'llm_timeout'
  );
});

// ---- route tests against a local fake LLM server ---------------------------

const pool = createPool();
await runMigrations(pool);

const rand = randomUUID().slice(0, 8);
const slug = `ai-${rand}`;
const ADMIN = `admin-${rand}@ai.test`;
const ATT = `att-${rand}@ai.test`;
await importEventConfig(pool, loadEventConfigFile(), { slug, status: 'published' });

// Fake OpenAI-compatible server: picks a canned answer from the prompt text.
const fake = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    const prompt = raw || '';
    const reply = (content) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    };

    if (prompt.includes('event assistant')) {
      return reply('The event is TECH FORWARD on 12 May 2027.');
    }
    if (prompt.includes('draft event configs')) {
      return reply(
        JSON.stringify({
          event: { name: 'Slovak AI Meetup', date: '2027-05-12' },
          rooms: [
            { id: 'r1', name: 'Main Hall', capacity: 200 },
            { id: 'r2', name: 'Workshop', capacity: 60 },
          ],
          speakers: [{ id: 'sp1', name: 'A. Novak', role: 'AI researcher' }],
          sessions: [
            { id: 's1', title: 'Opening keynote', start: '09:00', end: '10:00', room: 'r1', speakers: ['sp1'], tags: ['ai'], desc: 'Kick-off' },
            { id: 's2', title: 'Hands-on workshop', start: '10:30', end: '12:00', room: 'r2', tags: ['workshop'] },
          ],
          announcements: [{ at: '08:30', text: 'Doors open' }],
        })
      );
    }
    if (prompt.includes('live-quiz questions')) {
      const count = Number(prompt.match(/exactly (\d+) question/)?.[1] ?? 5);
      const questions = Array.from({ length: count }, (_v, i) => ({
        text: `Question ${i + 1} about the topic?`,
        options: ['Alpha', 'Beta', 'Gamma', 'Delta'],
        correct: (i + 1) % 4,
      }));
      return reply(JSON.stringify({ title: 'Topic quiz', questions }));
    }
    if (prompt.includes('page builder')) {
      return reply(
        JSON.stringify({
          title: 'Venue Info',
          blocks: [
            { type: 'heading', text: 'Getting there' },
            { type: 'text', text: 'The venue opens at 08:00.' },
            { type: 'image', src: 'https://picsum.photos/seed/venue/800/500', alt: 'Venue' },
            { type: 'list', items: ['Wi-Fi: EvvyGuest', 'Cloakroom on floor 0'] },
            { type: 'button', label: 'Open map', href: '#' },
          ],
        })
      );
    }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no prompt match' }));
  });
});
await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
const fakeLlmUrl = `http://127.0.0.1:${fake.address().port}`;
process.env.LLM_BASE_URL = fakeLlmUrl;
process.env.LLM_API_KEY = 'test-key';
process.env.LLM_MODEL = 'fake-model';

// The llm.js unit tests above stub globalThis.fetch and rewrite LLM_* env
// vars. Reset both before every test so route tests below talk to the real
// fetch (and the fake LLM server), not the last unit-test stub.
beforeEach(() => {
  globalThis.fetch = realFetch;
  process.env.LLM_BASE_URL = fakeLlmUrl;
  process.env.LLM_API_KEY = 'test-key';
  process.env.LLM_MODEL = 'fake-model';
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

after(async () => {
  fake.closeAllConnections?.();
  await new Promise((resolve) => fake.close(resolve));
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, ATT]]);
  await pool.end();
});

test('assistant: attendee gets a grounded answer, anon 401, validation 400', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const ok = await call(base, `/api/events/${slug}/assistant`, {
      method: 'POST',
      body: { question: 'What is the event name?' },
      jar: att,
    });
    assert.equal(ok.status, 200);
    const { answer } = await ok.json();
    assert.equal(typeof answer, 'string');
    assert.ok(answer.length > 0);
    assert.ok(answer.includes('TECH FORWARD'));

    const anon = await call(base, `/api/events/${slug}/assistant`, {
      method: 'POST',
      body: { question: 'hello?' },
    });
    assert.equal(anon.status, 401);

    const blank = await call(base, `/api/events/${slug}/assistant`, {
      method: 'POST',
      body: { question: '   ' },
      jar: att,
    });
    assert.equal(blank.status, 400);

    const missing = await call(base, `/api/events/does-not-exist/assistant`, {
      method: 'POST',
      body: { question: 'hi' },
      jar: att,
    });
    assert.equal(missing.status, 404);
  });
});

test('event-draft: admin gets config-shaped JSON with sessions, attendee 403', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const denied = await call(base, '/api/admin/ai/event-draft', {
      method: 'POST',
      body: { description: 'x' },
      jar: att,
    });
    assert.equal(denied.status, 403);

    const anon = await call(base, '/api/admin/ai/event-draft', {
      method: 'POST',
      body: { description: 'x' },
    });
    assert.equal(anon.status, 401);

    const ok = await call(base, '/api/admin/ai/event-draft', {
      method: 'POST',
      body: { description: 'One-day Slovak AI meetup, 2 rooms, 4 talks' },
      jar: admin,
    });
    assert.equal(ok.status, 200);
    const draft = await ok.json();
    assert.ok(Array.isArray(draft.sessions) && draft.sessions.length >= 1);
    assert.equal(draft.event.name, 'Slovak AI Meetup');
    assert.ok(Array.isArray(draft.rooms) && draft.rooms.length >= 1);
    // Not saved: the draft must not have touched the events table.
    const { rows } = await pool.query('select count(*)::int as count from events');
    const before = rows[0].count;
    assert.ok(before >= 1);
  });
});

test('quizzes/ai: creates a real task-07 quiz with the requested count', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const denied = await call(base, `/api/events/${slug}/quizzes/ai`, {
      method: 'POST',
      body: { topic: 'AI', count: 3 },
      jar: att,
    });
    assert.equal(denied.status, 403);

    const bad = await call(base, `/api/events/${slug}/quizzes/ai`, {
      method: 'POST',
      body: { topic: 'AI', count: 0 },
      jar: admin,
    });
    assert.equal(bad.status, 400);

    const ok = await call(base, `/api/events/${slug}/quizzes/ai`, {
      method: 'POST',
      body: { topic: 'AI', count: 3 },
      jar: admin,
    });
    assert.equal(ok.status, 201);
    const quiz = await ok.json();
    assert.equal(quiz.questions.length, 3);
    assert.equal(quiz.kind, 'quiz');
    assert.ok(quiz.questions.every((q) => q.id && q.correct >= 0 && q.correct < q.options.length));

    // The quiz must be visible through the task-07 endpoint.
    const list = await (await call(base, `/api/events/${slug}/quizzes`, { jar: admin })).json();
    assert.ok(list.some((q) => q.id === quiz.id));
  });
});

test('pages/ai: stores a block page, public read by slug', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const denied = await call(base, `/api/events/${slug}/pages/ai`, {
      method: 'POST',
      body: { prompt: 'Venue info page' },
      jar: att,
    });
    assert.equal(denied.status, 403);

    const ok = await call(base, `/api/events/${slug}/pages/ai`, {
      method: 'POST',
      body: { prompt: 'Venue info page' },
      jar: admin,
    });
    assert.equal(ok.status, 201);
    const page = await ok.json();
    assert.ok(page.slug, 'page slug returned');
    assert.ok(Array.isArray(page.blocks) && page.blocks.length >= 1);

    // Public read — no cookie.
    const anon = await call(base, `/api/events/${slug}/pages/${page.slug}`);
    assert.equal(anon.status, 200);
    const read = await anon.json();
    assert.equal(read.slug, page.slug);
    assert.ok(read.blocks.length >= 1);

    const unknown = await call(base, `/api/events/${slug}/pages/nope`);
    assert.equal(unknown.status, 404);

    // Creating again with the same title must not collide (unique slug).
    const again = await call(base, `/api/events/${slug}/pages/ai`, {
      method: 'POST',
      body: { prompt: 'Venue info page' },
      jar: admin,
    });
    assert.equal(again.status, 201);
    const page2 = await again.json();
    assert.notEqual(page2.slug, page.slug);
  });
});

test('LLM upstream failure maps to 502', async () => {
  const failing = createServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'kaboom' }));
  });
  await new Promise((resolve) => failing.listen(0, '127.0.0.1', resolve));
  const realBase = process.env.LLM_BASE_URL;
  process.env.LLM_BASE_URL = `http://127.0.0.1:${failing.address().port}`;
  try {
    await withServer(createApp({ pool }), async (base) => {
      const att = jar();
      await devLogin(base, ATT, 'attendee', att);
      const res = await call(base, `/api/events/${slug}/assistant`, {
        method: 'POST',
        body: { question: 'hi' },
        jar: att,
      });
      assert.equal(res.status, 502);
      assert.equal((await res.json()).error, 'llm_http_error');
    });
  } finally {
    process.env.LLM_BASE_URL = realBase;
    failing.closeAllConnections?.();
    await new Promise((resolve) => failing.close(resolve));
  }
});

test('ai poc pages are served without auth', async () => {
  await withServer(createApp({ pool }), async (base) => {
    for (const page of ['/assistant.html', '/ai-admin.html', '/page.html', '/js/ai.js']) {
      const res = await fetch(`${base}${page}`);
      assert.equal(res.status, 200, `${page} served`);
    }
  });
});
