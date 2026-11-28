// Live feature tests (task 06): Q&A with vote dedupe, reactions broadcast,
// announcement permissions, and a real WebSocket connection receiving a
// broadcast from the shared ws layer.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { attachWs } from '../ws.js';
import { loadEventConfigFile, DEFAULT_SEED_SLUG } from '../seed.js';
import { importEventConfig } from '../services/eventConfig.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:5432.
process.env.DATABASE_URL ||= resolveTestDbUrl();
// dev-login is exercised by these tests regardless of the host .env.
process.env.AUTH_DEV_LOGIN = '1';

const pool = createPool();
await runMigrations(pool);

const rand = randomUUID().slice(0, 8);
const slug = `live-${rand}`;
const ADMIN = `admin-${rand}@live.test`;
const ATT = `att-${rand}@live.test`;
const config = loadEventConfigFile();
await importEventConfig(pool, config, { slug, status: 'published' });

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

// like withServer in the other tests, plus the /ws upgrade handler
async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const wss = attachWs(server, { pool });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    for (const client of wss.clients) client.terminate();
    server.close();
    server.closeAllConnections?.();
  }
}

function wsConnect(base, cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws', { headers: { cookie } });
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    ws.waitFor = (predicate, timeoutMs = 5000) =>
      new Promise((res, rej) => {
        const found = messages.find(predicate);
        if (found) return res(found);
        const timer = setTimeout(() => rej(new Error('ws waitFor timeout')), timeoutMs);
        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw));
          if (predicate(msg)) {
            clearTimeout(timer);
            res(msg);
          }
        });
      });
  });
}

after(async () => {
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, ATT]]);
  await pool.end();
});

test('seeded event is present and live event was imported', async () => {
  const { rows } = await pool.query('select slug from events where slug = any($1)', [
    [DEFAULT_SEED_SLUG, slug],
  ]);
  assert.equal(rows.length, 2);
});

test('questions: attendee asks, list shows it; auth and validation enforced', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const create = await call(base, `/api/events/${slug}/questions`, {
      method: 'POST',
      body: { text: 'Why?' },
      jar: att,
    });
    assert.equal(create.status, 201);
    const created = await create.json();
    assert.equal(created.text, 'Why?');
    assert.equal(created.votes, 0);
    assert.equal(created.has_voted, false);

    const list = await call(base, `/api/events/${slug}/questions`, { jar: att });
    assert.equal(list.status, 200);
    const items = await list.json();
    assert.ok(items.some((q) => q.id === created.id), 'created question is listed');

    const anon = await fetch(`${base}/api/events/${slug}/questions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x' }) });
    assert.equal(anon.status, 401);

    const blank = await call(base, `/api/events/${slug}/questions`, {
      method: 'POST',
      body: { text: '   ' },
      jar: att,
    });
    assert.equal(blank.status, 400);

    const missing = await call(base, '/api/events/no-such-event/questions', { jar: att });
    assert.equal(missing.status, 404);
  });
});

test('voting twice by the same user counts exactly one vote', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);

    const created = await (
      await call(base, `/api/events/${slug}/questions`, { method: 'POST', body: { text: 'Vote me' }, jar: att })
    ).json();

    const first = await call(base, `/api/events/${slug}/questions/${created.id}/vote`, {
      method: 'POST',
      body: {},
      jar: admin,
    });
    assert.equal(first.status, 200);
    const second = await call(base, `/api/events/${slug}/questions/${created.id}/vote`, {
      method: 'POST',
      body: {},
      jar: admin,
    });
    assert.equal(second.status, 200);

    const list = await (await call(base, `/api/events/${slug}/questions`, { jar: admin })).json();
    const q = list.find((item) => item.id === created.id);
    assert.equal(q.votes, 1, 'two votes by the same user count once');
    assert.equal(q.has_voted, true);

    const unknown = await call(base, `/api/events/${slug}/questions/${randomUUID()}/vote`, {
      method: 'POST',
      body: {},
      jar: att,
    });
    assert.equal(unknown.status, 404);
  });
});

test('announcements: attendee gets 403, admin gets 201 and it is listed', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);

    const denied = await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: {},
      jar: att,
    });
    assert.equal(denied.status, 403);

    const ok = await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'Hi', body: 'x' },
      jar: admin,
    });
    assert.equal(ok.status, 201);
    const stored = await ok.json();
    assert.equal(stored.title, 'Hi');
    assert.equal(stored.body, 'x');

    const list = await (await call(base, `/api/events/${slug}/announcements`, { jar: att })).json();
    assert.ok(list.some((a) => a.id === stored.id));

    const bad = await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { body: 'no title' },
      jar: admin,
    });
    assert.equal(bad.status, 400);
  });
});

test('reactions are broadcast only: 200 on valid emoji, 400 otherwise', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const ok = await call(base, `/api/events/${slug}/reactions`, {
      method: 'POST',
      body: { emoji: '👍' },
      jar: att,
    });
    assert.equal(ok.status, 200);

    const bad = await call(base, `/api/events/${slug}/reactions`, {
      method: 'POST',
      body: { emoji: 'not-an-emoji' },
      jar: att,
    });
    assert.equal(bad.status, 400);

    const { rows } = await pool.query(
      `select count(*)::int as count from questions where event_id = (select id from events where slug = $1)`,
      [slug]
    );
    const before = rows[0].count;
    await call(base, `/api/events/${slug}/reactions`, { method: 'POST', body: { emoji: '🎉' }, jar: att });
    const afterRows = await pool.query(
      `select count(*)::int as count from questions where event_id = (select id from events where slug = $1)`,
      [slug]
    );
    assert.equal(afterRows.rows[0].count, before, 'reactions do not store anything');
  });
});

test('WebSocket: attendee joins the room and receives the admin announcement broadcast', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);

    const ws = await wsConnect(base, att.cookie);
    try {
      const hello = await ws.waitFor((m) => m.type === 'hello');
      assert.equal(hello.payload.user.role, 'attendee');

      ws.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
      const joined = await ws.waitFor((m) => m.type === 'joined');
      assert.equal(joined.payload.room, `event:${slug}`);

      const res = await call(base, `/api/events/${slug}/announcements`, {
        method: 'POST',
        body: { title: 'WS check', body: 'live' },
        jar: admin,
      });
      assert.equal(res.status, 201);

      const msg = await ws.waitFor((m) => m.type === 'announcement', 5000);
      assert.equal(msg.payload.announcement.title, 'WS check');

      await call(base, `/api/events/${slug}/reactions`, { method: 'POST', body: { emoji: '👏' }, jar: admin });
      const reaction = await ws.waitFor((m) => m.type === 'reaction', 5000);
      assert.equal(reaction.payload.emoji, '👏');
    } finally {
      ws.close();
    }

    // No cookie -> upgrade rejected.
    await assert.rejects(
      () => wsConnect(base, 'evvy_sid=garbage'),
      (err) => /401|Unexpected server response/.test(String(err.message))
    );
  });
});
