// Builder tests (task 13): admin-only CRUD for sessions/rooms/speakers/tracks,
// field validation (invalid_*), settings, config_changed WS broadcast and the
// export → re-import round-trip of the new fields.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { attachWs } from '../ws.js';
import { importEventConfig } from '../services/eventConfig.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:<DB_PORT>.
process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

const pool = createPool();
await runMigrations(pool);

const rand = randomUUID().slice(0, 8);
const slug = `builder-${rand}`;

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

async function login(base, role) {
  const email = `builder-${role}-${rand}@test.example`;
  const j = jar();
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200, `dev-login for ${role}`);
  return { j };
}

function wsConnect(base, cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws', { headers: { cookie } });
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
    ws.on('open', () => {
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
      resolve(ws);
    });
    ws.on('error', reject);
  });
}

test('builder: authz, validation, CRUD, settings, WS broadcast, round-trip', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const attendee = await login(base, 'attendee');
    const A = `/api/admin/events/${slug}`;

    await importEventConfig(pool, { event: { name: 'Builder PoC', date: '2027-05-12' } }, { slug, status: 'published' });

    // --- authorization: unauthenticated = 401, wrong role = 403 ---
    assert.equal((await call(base, `${A}/rooms`)).status, 401);
    assert.equal(
      (await call(base, `${A}/rooms`, { method: 'POST', jar: attendee.j, body: { id: 'r1', name: 'X' } })).status,
      403
    );
    assert.equal((await call(base, `${A}/rooms`, { jar: admin.j })).status, 200);

    // --- rooms ---
    assert.equal((await call(base, `${A}/rooms`, { method: 'POST', jar: admin.j, body: {} })).status, 400); // no id
    assert.equal(
      (await call(base, `${A}/rooms`, { method: 'POST', jar: admin.j, body: { id: 'r1' } })).status,
      400
    ); // no name
    let res = await call(base, `${A}/rooms`, { method: 'POST', jar: admin.j, body: { id: 'r1', name: 'Main Hall', capacity: 100, x: 1, y: 2, w: 3, h: 4 } });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).name, 'Main Hall');
    assert.equal(
      (await call(base, `${A}/rooms`, { method: 'POST', jar: admin.j, body: { id: 'r1', name: 'Dup' } })).status,
      409
    );
    assert.equal(
      (await call(base, `${A}/rooms`, { method: 'POST', jar: admin.j, body: { id: 'r2', name: 'Bad', capacity: 'lots' } })).status,
      400
    );
    assert.equal(
      (await call(base, `${A}/rooms/r1`, { method: 'PUT', jar: admin.j, body: { capacity: 120 } })).status,
      200
    );
    assert.equal((await call(base, `${A}/rooms/r1`, { method: 'PUT', jar: admin.j, body: {} })).status, 200); // no-op partial
    assert.equal((await call(base, `${A}/rooms/ghost`, { method: 'PUT', jar: admin.j, body: { name: 'x' } })).status, 404);

    // --- speakers ---
    res = await call(base, `${A}/speakers`, {
      method: 'POST',
      jar: admin.j,
      body: { id: 's1', name: 'Ada', role: 'CTO', bio: 'Hi', lang: 'en', photo_url: 'https://example.com/ada.png', links: [{ label: 'Web', url: 'https://ada.example' }] },
    });
    assert.equal(res.status, 201);
    const speaker = await res.json();
    assert.equal(speaker.photo_url, 'https://example.com/ada.png');
    assert.deepEqual(speaker.links, [{ label: 'Web', url: 'https://ada.example' }]);
    assert.equal(
      (await call(base, `${A}/speakers`, { method: 'POST', jar: admin.j, body: { id: 's2', name: 'X', lang: 'fr' } })).status,
      400
    );
    assert.equal(
      (await call(base, `${A}/speakers`, { method: 'POST', jar: admin.j, body: { id: 's2', name: 'X', links: 'nope' } })).status,
      400
    );
    assert.equal(
      (await call(base, `${A}/speakers`, { method: 'POST', jar: admin.j, body: { id: 's2', name: 'X', links: [{ url: '' }] } })).status,
      400
    );
    await call(base, `${A}/speakers`, { method: 'POST', jar: admin.j, body: { id: 's2', name: 'Bob', lang: 'sk' } });

    // --- tracks ---
    res = await call(base, `${A}/tracks`, { method: 'POST', jar: admin.j, body: { id: 't1', name: 'AI', color: '#e20074' } });
    assert.equal(res.status, 201);
    assert.equal(
      (await call(base, `${A}/tracks`, { method: 'POST', jar: admin.j, body: { id: 't2', name: 'Bad', color: 'pink' } })).status,
      400
    );

    // --- sessions: validation ---
    assert.equal(
      (await call(base, `${A}/sessions`, { method: 'POST', jar: admin.j, body: { id: 'b1', start: '11:00', end: '12:00' } })).status,
      400
    ); // no title
    assert.equal(
      (await call(base, `${A}/sessions`, { method: 'POST', jar: admin.j, body: { id: 'b1', title: 'Talk', start: '11:00', end: '12:00', room: 'ghost' } })).status,
      400
    ); // unknown room
    assert.equal(
      (await call(base, `${A}/sessions`, { method: 'POST', jar: admin.j, body: { id: 'b1', title: 'Talk', start: '11:00', end: '12:00', speakers: ['ghost'] } })).status,
      400
    ); // unknown speaker
    assert.equal(
      (await call(base, `${A}/sessions`, { method: 'POST', jar: admin.j, body: { id: 'b1', title: 'Talk', start: '11:00', end: '12:00', track: 'ghost' } })).status,
      400
    ); // unknown track
    assert.equal(
      (await call(base, `${A}/sessions`, { method: 'POST', jar: admin.j, body: { id: 'b1', title: 'Talk', start: '11:00', end: '12:00', access: 'vip' } })).status,
      400
    );

    // --- sessions: create with everything ---
    res = await call(base, `${A}/sessions`, {
      method: 'POST',
      jar: admin.j,
      body: {
        id: 'b1', title: 'Builder talk', start: '11:00', end: '12:00',
        room: 'r1', speakers: ['s1'], tags: ['ai'], desc: 'Hello',
        track: 't1', capacity: 30, access: 'open',
      },
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.equal(created.track, 't1');
    assert.equal(created.capacity, 30);

    // end before start on an existing session (acceptance #2 shape)
    assert.equal(
      (await call(base, `${A}/sessions/b1`, { method: 'PUT', jar: admin.j, body: { start: '13:30', end: '13:10' } })).status,
      400
    );

    // --- sessions: partial PUT keeps untouched fields ---
    res = await call(base, `${A}/sessions/b1`, { method: 'PUT', jar: admin.j, body: { track: 't1', capacity: 40, access: 'optional' } });
    assert.equal(res.status, 200);
    const patched = await res.json();
    assert.equal(patched.title, 'Builder talk');
    assert.equal(patched.start, '11:00');
    assert.equal(patched.capacity, 40);
    assert.equal(patched.access, 'optional');

    // public config exposes the change (acceptance #3 shape)
    let cfg = await (await call(base, `/api/events/${slug}/config`)).json();
    assert.equal(cfg.sessions[0].access, 'optional');
    assert.equal(cfg.sessions[0].track, 't1');
    assert.deepEqual(cfg.tracks, [{ id: 't1', name: 'AI', color: '#e20074' }]);
    assert.equal(cfg.speakers[0].photo_url, 'https://example.com/ada.png');

    // --- settings ---
    assert.equal(
      (await call(base, `${A}/settings`, { method: 'PUT', jar: admin.j, body: { timezone: 'Mars/Olympus' } })).status,
      400
    );
    assert.equal(
      (await call(base, `${A}/settings`, { method: 'PUT', jar: admin.j, body: { languages: ['xx'] } })).status,
      400
    );
    assert.equal(
      (await call(base, `${A}/settings`, { method: 'PUT', jar: admin.j, body: { accent: 'pink' } })).status,
      400
    );
    assert.equal((await call(base, `${A}/settings`, { method: 'PUT', jar: admin.j, body: { name: '' } })).status, 400);
    res = await call(base, `${A}/settings`, {
      method: 'PUT',
      jar: admin.j,
      body: {
        name: 'Builder PoC v2', date: '2027-05-13', venue: 'Bratislava',
        timezone: 'Europe/Bratislava', languages: ['en', 'sk'], accent: '#00ff88',
      },
    });
    assert.equal(res.status, 200);
    cfg = await (await call(base, `/api/events/${slug}/config`)).json();
    assert.equal(cfg.event.name, 'Builder PoC v2');
    assert.equal(cfg.event.date, '2027-05-13');
    assert.equal(cfg.event.venue, 'Bratislava');
    assert.equal(cfg.event.timezone, 'Europe/Bratislava');
    assert.deepEqual(cfg.event.languages, ['en', 'sk']);
    assert.equal(cfg.event.accent, '#00ff88');

    // --- WS broadcast on write ---
    const ws = await wsConnect(base, attendee.j.cookie);
    ws.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
    await ws.waitFor((m) => m.type === 'joined');
    await call(base, `${A}/tracks`, { method: 'POST', jar: admin.j, body: { id: 't2', name: 'Cloud', color: '#0aa' } });
    const changed = await ws.waitFor((m) => m.type === 'config_changed');
    assert.equal(changed.payload.slug, slug);
    ws.close();

    // --- round-trip: export → re-import keeps the new fields ---
    const before = await (await call(base, `/api/events/${slug}/config`)).json();
    res = await call(base, `/api/admin/events/${slug}/config`, { method: 'PUT', jar: admin.j, body: before });
    assert.equal(res.status, 200);
    const afterImport = await (await call(base, `/api/events/${slug}/config`)).json();
    assert.deepEqual(afterImport.sessions, before.sessions);
    assert.deepEqual(afterImport.speakers, before.speakers);
    assert.deepEqual(afterImport.tracks, before.tracks);
    assert.equal(afterImport.event.venue, before.event.venue);

    // --- FK cleanups on delete ---
    await call(base, `${A}/sessions`, { method: 'POST', jar: admin.j, body: { id: 'b2', title: 'Room FK', start: '13:00', end: '14:00', room: 'r1', speakers: ['s2'] } });
    res = await call(base, `${A}/rooms/r1`, { method: 'DELETE', jar: admin.j });
    assert.equal(res.status, 200);
    let sessions = await (await call(base, `${A}/sessions`, { jar: admin.j })).json();
    assert.equal(sessions.find((s) => s.id === 'b2').room, null); // FK on delete set null

    res = await call(base, `${A}/speakers/s2`, { method: 'DELETE', jar: admin.j });
    assert.equal(res.status, 200);
    sessions = await (await call(base, `${A}/sessions`, { jar: admin.j })).json();
    assert.deepEqual(sessions.find((s) => s.id === 'b2').speakers, []); // pulled from the array

    res = await call(base, `${A}/sessions/b2`, { method: 'DELETE', jar: admin.j });
    assert.equal(res.status, 200);
    assert.equal((await call(base, `${A}/sessions/ghost`, { method: 'DELETE', jar: admin.j })).status, 404);

    // unknown event slug is 404 everywhere
    assert.equal((await call(base, `/api/admin/events/ghost-${rand}/sessions`, { jar: admin.j })).status, 404);
  });
});

after(async () => {
  await pool.query('delete from events where slug like $1', ['builder-%']);
  await pool.query('delete from users where email like $1', ['builder-%@test.example']);
  await pool.end();
});
