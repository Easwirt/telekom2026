// Fix-up tests (task 11): integration issues found while verifying tasks
// 04-10. Covers the narrowed live.js auth guard (public GETs of other
// routers must survive any mount order), the unified language storage key,
// the isolated _test database, hub.html links, bad_json handling, CSV
// formula-injection protection, the safe-href allow-list for AI page blocks
// and staff access to the admin AI routes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { attachUser } from '../auth.js';
import { createLiveRouter } from '../routes/live.js';
import { createEventsRouter } from '../routes/events.js';
import { createMapsRouter } from '../routes/maps.js';
import { statsCsv } from '../routes/stats.js';
import { normalizeBlocks } from '../routes/ai.js';
import { loadEventConfigFile } from '../seed.js';
import { importEventConfig } from '../services/eventConfig.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

// The AI role tests only check the role gate: with no LLM configured the
// routes answer 503 llm_not_configured (after the guard), so no fake server
// is needed. The env is restored afterwards.
const SAVED_ENV = { ...process.env };

const pool = createPool();
await runMigrations(pool);

const rand = randomUUID().slice(0, 8);
const slug = `fixups-${rand}`;
const ADMIN = `admin-${rand}@fixups.test`;
const STAFF = `staff-${rand}@fixups.test`;
const ATT = `att-${rand}@fixups.test`;
await importEventConfig(pool, loadEventConfigFile(), { slug, status: 'published' });

after(async () => {
  process.env = SAVED_ENV;
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, STAFF, ATT]]);
  await pool.end();
});

function jar() {
  return { cookie: '' };
}

async function call(base, path, { method = 'GET', body, jar: j, raw } = {}) {
  const headers = {};
  if (body !== undefined || raw !== undefined) headers['content-type'] = 'application/json';
  if (j?.cookie) headers.cookie = j.cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (j) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      if (pair.slice(0, eq).trim() === 'evvy_sid') j.cookie = `evvy_sid=${pair.slice(eq + 1)}`;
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

// ---- 1 + 2: live guard is path-scoped, mount order does not matter ---------

test('anonymous GET of the public config route is 200 on the standard app', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const res = await call(base, `/api/events/${slug}/config`);
    assert.equal(res.status, 200);
    const config = await res.json();
    assert.equal(typeof config.event.name, 'string');
    assert.ok(config.sessions.length >= 1);
  });
});

test('a public GET router mounted AFTER the live router works for anonymous users', async () => {
  // Same wiring as app.js, but with live.js mounted first on purpose.
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use(attachUser(pool));
  app.use('/api/events', createLiveRouter(pool));
  app.use('/api/events', createEventsRouter(pool));
  app.use('/api/events', createMapsRouter(pool));

  await withServer(app, async (base) => {
    const config = await call(base, `/api/events/${slug}/config`);
    assert.equal(config.status, 200, 'config GET after the live router is not 401');

    const map = await call(base, `/api/events/${slug}/map`);
    assert.equal(map.status, 200, 'map GET after the live router is not 401');

    const missing = await call(base, '/api/events/no-such-event/config');
    assert.equal(missing.status, 404, 'unknown slug still 404s, not 401');
  });
});

test('live write routes stay auth-only: anonymous POST questions/reactions/announcements -> 401', async () => {
  await withServer(createApp({ pool }), async (base) => {
    for (const [path, body] of [
      [`/api/events/${slug}/questions`, { text: 'hi' }],
      [`/api/events/${slug}/reactions`, { emoji: '👍' }],
      [`/api/events/${slug}/announcements`, { title: 't', body: 'b' }],
    ]) {
      const res = await call(base, path, { method: 'POST', body });
      assert.equal(res.status, 401, `${path} requires auth`);
    }
    // Live's own reads keep their old behaviour (they use req.user.id).
    const list = await call(base, `/api/events/${slug}/questions`);
    assert.equal(list.status, 401);
  });
});

// ---- 3: language storage is unified on evvy:lang ---------------------------

test('ek:lang only survives as the one-time migration read in i18n.js', async () => {
  const jsDir = fileURLToPath(new URL('../../public/js', import.meta.url));
  const files = (await readdir(jsDir)).filter((f) => f.endsWith('.js'));
  let hits = 0;
  for (const file of files) {
    const src = await readFile(join(jsDir, file), 'utf8');
    const count = src.split('ek:lang').length - 1;
    if (file === 'i18n.js') {
      assert.equal(count, 1, 'i18n.js declares the legacy key exactly once (migration)');
      assert.match(src, /getItem\(LEGACY_KEY\)/, 'legacy value is read for migration');
      assert.match(src, /const KEY = 'evvy:lang'/, 'single shared storage key');
      assert.match(src, /setItem\(KEY, lang\)/, 'writes are a plain string, not JSON');
    } else {
      assert.equal(count, 0, `${file} must not use the legacy key`);
    }
    hits += count;
  }
  assert.ok(hits >= 1, 'the migration reference exists');
});

// ---- 4: tests run on their own database ------------------------------------

test('resolveTestDbUrl points at the <dev>_test database, never at the dev db', () => {
  const url = resolveTestDbUrl();
  const parsed = new URL(url);
  const devDb = process.env.POSTGRES_DB || 'evvy';
  assert.ok(parsed.pathname.endsWith('_test'), `test db ends with _test (${parsed.pathname})`);
  assert.equal(parsed.pathname, `/${devDb}_test`, 'test db is <POSTGRES_DB>_test');
  assert.notEqual(parsed.pathname, `/${devDb}`, 'tests never target the dev database');
});

// ---- 5: hub.html links all resolve to real files ---------------------------

test('every local .html link in hub.html exists in public/', async () => {
  const publicDir = fileURLToPath(new URL('../../public', import.meta.url));
  const hub = await readFile(join(publicDir, 'hub.html'), 'utf8');
  const hrefs = [...hub.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  const local = hrefs.filter((h) => h.endsWith('.html'));
  assert.ok(local.length >= 5, 'hub links to several pages');
  const present = new Set(await readdir(publicDir));
  for (const href of local) {
    const file = href.replace(/^\//, '');
    assert.ok(present.has(file), `${href} exists in public/`);
  }
});

// ---- 6: malformed JSON bodies are 400 bad_json -----------------------------

test('malformed JSON body returns 400 {error:"bad_json"} instead of 500', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const res = await call(base, `/api/events/${slug}/questions`, {
      method: 'POST',
      raw: '{"text": "broken',
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'bad_json' });
  });
});

// ---- 8: CSV formula injection ----------------------------------------------

test('statsCsv prefixes = + - @ cells with an apostrophe', () => {
  const csv = statsCsv({
    registered: 1,
    checkedIn: 2,
    perCheckpoint: [{ id: 'x', name: '=SUM(A1:A2)', kind: 'custom', count: 3 }],
    quiz: { participants: 1, avgScore: -2.5 },
    questions: 0,
    messages: 0,
  });
  const lines = csv.trim().split('\r\n');
  assert.ok(lines.some((l) => l === "checkpoint,'=SUM(A1:A2),3"), 'name cell neutralized');
  assert.ok(lines.some((l) => l === "quiz,avg_score,'-2.5"), 'negative value cell neutralized');
  assert.ok(lines.includes('event,registered,1'), 'plain cells untouched');
});

// ---- 9: AI page button hrefs are allow-listed ------------------------------

test('normalizeBlocks drops javascript: button hrefs, keeps https/mailto/#//', () => {
  const blocks = normalizeBlocks([
    { type: 'heading', text: 'T' },
    { type: 'button', label: 'Bad', href: 'javascript:alert(1)' },
    { type: 'button', label: 'JsUpper', href: 'JaVaScRiPt:alert(1)' },
    { type: 'button', label: 'Data', href: 'data:text/html,hi' },
    { type: 'button', label: 'Web', href: 'https://example.com' },
    { type: 'button', label: 'Mail', href: 'mailto:info@example.com' },
    { type: 'button', label: 'Anchor', href: '#top' },
    { type: 'button', label: 'Local', href: '/map.html' },
  ]);
  const hrefs = blocks.filter((b) => b.type === 'button').map((b) => b.href);
  assert.deepEqual(hrefs, ['https://example.com', 'mailto:info@example.com', '#top', '/map.html']);
  assert.ok(blocks.some((b) => b.type === 'heading'), 'other blocks pass through');
});

// ---- 10: staff may use the admin AI routes ---------------------------------

test('admin AI routes allow staff: attendee 403, staff passes the role gate', async () => {
  process.env.LLM_BASE_URL = ''; // force llm_not_configured (503) after the gate
  await withServer(createApp({ pool }), async (base) => {
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);

    const routes = [
      ['/api/admin/ai/event-draft', { description: 'A small meetup' }],
      [`/api/events/${slug}/quizzes/ai`, { topic: 'AI', count: 1 }],
      [`/api/events/${slug}/pages/ai`, { prompt: 'Venue page' }],
    ];
    for (const [path, body] of routes) {
      const denied = await call(base, path, { method: 'POST', body, jar: att });
      assert.equal(denied.status, 403, `attendee still 403 on ${path}`);

      const allowed = await call(base, path, { method: 'POST', body, jar: staff });
      assert.equal(allowed.status, 503, `staff passes the role gate on ${path}`);
      // task 21 renamed the 503 code to llm_unavailable (was llm_not_configured)
      assert.equal((await allowed.json()).error, 'llm_unavailable');

      const adminOk = await call(base, path, { method: 'POST', body, jar: admin });
      assert.equal(adminOk.status, 503, `admin still passes on ${path}`);
    }

    // Anonymous stays 401 everywhere.
    for (const [path, body] of routes) {
      const anon = await call(base, path, { method: 'POST', body });
      assert.equal(anon.status, 401, `${path} requires auth`);
    }
  });
});
