// Smoke test (task 27): spawns the app on an ephemeral port against the
// shared test database and loops through every public/*.html page — all must
// answer 200 — plus the hub content and the key role walls. The full API/
// page matrix with real sign-in lives in scripts/smoke.sh; this test keeps
// `npm test` honest about the page list itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { refreshDemoData } from '../seed-demo.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();

const publicDir = fileURLToPath(new URL('../../public/', import.meta.url));
const pages = (await readdir(publicDir)).filter((f) => f.endsWith('.html'));

async function withServer(fn) {
  const pool = createPool();
  const app = createApp({ pool });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base, pool);
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
}

test(`every public page answers 200 (${pages.length} pages)`, async () => {
  assert.ok(pages.length >= 30, 'the page list should not shrink');
  await withServer(async (base) => {
    for (const page of pages) {
      const res = await fetch(`${base}/${page}`);
      assert.equal(res.status, 200, `${page} must answer 200`);
    }
  });
});

test('the hub links the organiser, staff, speaker and platform areas', async () => {
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/hub.html`)).text();
    for (const link of ['organizer.html', 'staff-portal.html', 'speaker.html', 'platform.html']) {
      assert.ok(html.includes(link), `hub.html must link ${link}`);
    }
    for (const link of ['map3d.html', 'trip.html', 'replay.html', 'transcribe.html']) {
      assert.ok(html.includes(link), `hub.html must link ${link} (tasks 28-30)`);
    }
  });
});

test('unauthenticated platform access stays 401, attendee gets 403 on admin APIs', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/api/platform/overview`)).status, 401);
    const login = await fetch(`${base}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `smoke-${process.pid}@example.com`, role: 'attendee' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith('evvy_sid='))?.split(';')[0];
    assert.ok(cookie, 'dev-login must set a session cookie');
    const stats = await fetch(`${base}/api/events/tech-forward/stats`, { headers: { cookie } });
    assert.equal(stats.status, 403);
  });
});

test('the seeded demo event answers the representative APIs', async () => {
  await withServer(async (base, pool) => {
    // Refresh the demo layer on the test DB too (idempotent), so the smoke
    // covers what a fresh `docker compose up` actually serves.
    process.env.AUTH_DEV_LOGIN = '1';
    const demo = await refreshDemoData(pool);
    assert.equal(demo.seeded, true, `demo refresh must run on the test DB: ${demo.reason}`);
    for (const [path, expect] of [
      ['/api/health', 200],
      ['/api/events', 200],
      ['/api/events/tech-forward/config', 200],
      ['/api/events/tech-forward/map/v2', 200],
      ['/api/events/tech-forward/map/3d', 200],
      ['/api/events/tech-forward/meetups', 200],
      ['/api/events/tech-forward/photos', 200],
      ['/api/events/tech-forward/pages/faq', 200],
      ['/api/events/tech-forward/sessions/b1/recording-state', 200],
    ]) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, expect, `${path} must answer ${expect}`);
    }
  });
});

test('DELETE /api/admin/events/:slug deletes scratch events, protects the demo event', async () => {
  await withServer(async (base) => {
    process.env.AUTH_DEV_LOGIN = '1';
    // anonymous -> 401 (role wall)
    assert.equal((await fetch(`${base}/api/admin/events/tech-forward`, { method: 'DELETE' })).status, 401);
    const login = await fetch(`${base}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `smoke-admin-${process.pid}@example.com`, role: 'admin' }),
    });
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith('evvy_sid='))?.split(';')[0];
    assert.ok(cookie, 'dev-login must set a session cookie');
    // the default demo event is protected (it re-seeds from public/event.js)
    assert.equal(
      (await fetch(`${base}/api/admin/events/tech-forward`, { method: 'DELETE', headers: { cookie } })).status,
      409
    );
    // a scratch event can be created and removed again
    const slug = `scratch-${process.pid}-${Date.now()}`;
    const create = await fetch(`${base}/api/admin/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Scratch Event', slug, date: '2027-03-01' }),
    });
    assert.ok([200, 201].includes(create.status), `scratch event must be creatable: ${create.status}`);
    assert.equal(
      (await fetch(`${base}/api/admin/events/${slug}`, { method: 'DELETE', headers: { cookie } })).status,
      200
    );
    assert.equal((await fetch(`${base}/api/events/${slug}/config`)).status, 404, 'event must be gone');
  });
});
