import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:<DB_PORT>.
process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

const pool = createPool();
await runMigrations(pool);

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
    redirect: 'manual',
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

// dev-login accepts an explicit role, so these tests never depend on
// "first user becomes admin" ordering with other test files.
async function login(base, role) {
  const email = `admin-events-${role}-${randomUUID().slice(0, 8)}@test.example`;
  const j = jar();
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200);
  return { email, j };
}

test('admin events API: authz, create, config replace, publish', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const attendee = await login(base, 'attendee');
    const slug = `poc-${randomUUID().slice(0, 8)}`;

    try {
      // --- authorization ---
      const anon = await call(base, '/api/admin/events');
      assert.equal(anon.status, 401);
      const att = await call(base, '/api/admin/events', { jar: attendee.j });
      assert.equal(att.status, 403);
      const ok = await call(base, '/api/admin/events', { jar: admin.j });
      assert.equal(ok.status, 200);
      assert.ok(Array.isArray(await ok.json()));

      // --- create: validation ---
      const badName = await call(base, '/api/admin/events', { method: 'POST', jar: admin.j, body: { name: '', slug, date: '2026-12-01' } });
      assert.equal(badName.status, 400);
      const badSlug = await call(base, '/api/admin/events', { method: 'POST', jar: admin.j, body: { name: 'PoC', slug: 'Bad Slug!', date: '2026-12-01' } });
      assert.equal(badSlug.status, 400);

      // --- create: success (201) ---
      const created = await call(base, '/api/admin/events', { method: 'POST', jar: admin.j, body: { name: 'PoC', slug, date: '2026-12-01' } });
      assert.equal(created.status, 201);
      const createdBody = await created.json();
      assert.equal(createdBody.event.slug, slug);
      assert.equal(createdBody.event.status, 'draft');

      // duplicate slug is rejected
      const dup = await call(base, '/api/admin/events', { method: 'POST', jar: admin.j, body: { name: 'PoC 2', slug, date: '2026-12-02' } });
      assert.equal(dup.status, 409);

      // drafts are hidden from the public list
      const publicList = await call(base, '/api/events');
      assert.ok(!(await publicList.json()).some((e) => e.slug === slug));

      // --- config replace ---
      const missingPut = await call(base, `/api/admin/events/nope-${randomUUID().slice(0, 8)}/config`, { method: 'PUT', jar: admin.j, body: { event: { name: 'x' } } });
      assert.equal(missingPut.status, 404);

      const badConfig = await call(base, `/api/admin/events/${slug}/config`, { method: 'PUT', jar: admin.j, body: { no_event_here: true } });
      assert.equal(badConfig.status, 400);

      const put = await call(base, `/api/admin/events/${slug}/config`, {
        method: 'PUT',
        jar: admin.j,
        body: {
          event: { name: 'PoC renamed', date: '2026-12-01', accent: '#00FF00' },
          rooms: [{ id: 'r1', name: 'Room 1', capacity: 10, x: 0, y: 0, w: 10, h: 10 }],
          sessions: [{ id: 's1', title: 'Intro', start: '09:00', end: '10:00', room: 'r1', speakers: [], tags: ['ai'] }],
        },
      });
      assert.equal(put.status, 200);
      assert.equal((await put.json()).ok, true);

      // publish, then the public config endpoint reflects the change
      const pub = await call(base, `/api/admin/events/${slug}/publish`, { method: 'POST', jar: admin.j, body: { published: true } });
      assert.equal(pub.status, 200);
      assert.equal((await pub.json()).event.status, 'published');

      const publicConfig = await call(base, `/api/events/${slug}/config`);
      assert.equal(publicConfig.status, 200);
      const cfg = await publicConfig.json();
      assert.equal(cfg.event.name, 'PoC renamed');
      assert.deepEqual(cfg.rooms.map((r) => r.id), ['r1']);
      assert.deepEqual(cfg.sessions.map((s) => s.id), ['s1']);

      // the public list now includes it
      const publicList2 = await call(base, '/api/events');
      assert.ok((await publicList2.json()).some((e) => e.slug === slug));

      // saving config again keeps the event published
      const put2 = await call(base, `/api/admin/events/${slug}/config`, {
        method: 'PUT',
        jar: admin.j,
        body: { event: { name: 'PoC renamed', date: '2026-12-01' }, rooms: [{ id: 'r1', name: 'Room 1', capacity: 10, x: 0, y: 0, w: 10, h: 10 }], sessions: [] },
      });
      assert.equal(put2.status, 200);
      const stillPublished = await call(base, `/api/admin/events/${slug}/publish`, { method: 'POST', jar: admin.j, body: { published: false } });
      assert.equal(stillPublished.status, 200);
      assert.equal((await stillPublished.json()).event.status, 'draft');
      const hidden = await call(base, '/api/events');
      assert.ok(!(await hidden.json()).some((e) => e.slug === slug));

      // --- publish validation ---
      const badPub = await call(base, `/api/admin/events/${slug}/publish`, { method: 'POST', jar: admin.j, body: { published: 'yes' } });
      assert.equal(badPub.status, 400);
      const pubMissing = await call(base, `/api/admin/events/nope-${randomUUID().slice(0, 8)}/publish`, { method: 'POST', jar: admin.j, body: { published: true } });
      assert.equal(pubMissing.status, 404);

      // attendee cannot write either
      const attPut = await call(base, `/api/admin/events/${slug}/config`, { method: 'PUT', jar: attendee.j, body: { event: { name: 'hax' } } });
      assert.equal(attPut.status, 403);
    } finally {
      await pool.query('delete from events where slug = $1', [slug]);
      await pool.query('delete from users where email like $1', ['admin-events-%@test.example']);
    }
  });
});

test('GET /api/admin/events lists drafts and published events with metadata', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const slug = `poc-list-${randomUUID().slice(0, 8)}`;
    try {
      await call(base, '/api/admin/events', { method: 'POST', jar: admin.j, body: { name: 'List PoC', slug, date: '2027-01-05' } });
      const res = await call(base, '/api/admin/events', { jar: admin.j });
      assert.equal(res.status, 200);
      const rows = await res.json();
      assert.ok(Array.isArray(rows));
      for (const row of rows) {
        assert.deepEqual(Object.keys(row).sort(), ['date', 'id', 'name', 'slug', 'status']);
      }
      const mine = rows.find((r) => r.slug === slug);
      assert.equal(mine.name, 'List PoC');
      assert.equal(mine.status, 'draft');
    } finally {
      await pool.query('delete from events where slug = $1', [slug]);
      await pool.query('delete from users where email like $1', ['admin-events-%@test.example']);
    }
  });
});
