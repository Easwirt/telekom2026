import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID, randomBytes } from 'node:crypto';
import { deflateSync, crc32 as zlibCrc32 } from 'node:zlib';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:<DB_PORT>.
process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';
// Uploaded floor plans go to a throwaway dir so tests never touch ./uploads.
process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'evvy-maps-'));

const pool = createPool();
await runMigrations(pool);

// A real PNG built byte-by-byte (magic bytes are re-checked server-side).
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlibCrc32(Buffer.concat([typeBuf, data])) >>> 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(width = 1, height = 1) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * 4)))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_1PX = makePng();

function jar() {
  return { cookie: '' };
}

async function call(base, path, { method = 'GET', body, jar: j, form } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (j?.cookie) headers.cookie = j.cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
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

function pngForm(buffer = PNG_1PX, name = 'plan.png', type = 'image/png') {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type }), name);
  return form;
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

async function login(base, role) {
  const email = `maps-${role}-${randomUUID().slice(0, 8)}@test.example`;
  const j = jar();
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200);
  return { email, j };
}

test('maps API: image upload authz + validation, rooms validation, public map', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const attendee = await login(base, 'attendee');
    const slug = `map-${randomUUID().slice(0, 8)}`;

    try {
      // event to attach the map to. It is published immediately: since task
      // 19 a DRAFT hides every public route (404 for anonymous/attendee),
      // which would mask the map router's own 401/403 semantics under test.
      const created = await call(base, '/api/admin/events', {
        method: 'POST', jar: admin.j, body: { name: 'Map PoC', slug },
      });
      assert.equal(created.status, 201);
      const pub = await call(base, `/api/admin/events/${slug}/publish`, { method: 'POST', jar: admin.j, body: { published: true } });
      assert.equal(pub.status, 200);

      // --- unknown event → 404 ---
      const missing = await call(base, `/api/events/nope-${randomUUID().slice(0, 8)}/map`, { method: 'GET' });
      assert.equal(missing.status, 404);
      const missingPut = await call(base, `/api/events/nope-${randomUUID().slice(0, 8)}/map/rooms`, { method: 'PUT', jar: admin.j, body: [] });
      assert.equal(missingPut.status, 404);
      const missingImg = await call(base, `/api/events/nope-${randomUUID().slice(0, 8)}/map/image`, { method: 'POST', jar: admin.j, form: pngForm() });
      assert.equal(missingImg.status, 404);

      // --- empty map before anything is stored ---
      const empty = await call(base, `/api/events/${slug}/map`);
      assert.equal(empty.status, 200);
      assert.deepEqual(await empty.json(), { image_url: null, width: null, height: null, rooms: [] });

      // --- authz: anonymous 401, attendee 403 ---
      const anon = await call(base, `/api/events/${slug}/map/image`, { method: 'POST', form: pngForm() });
      assert.equal(anon.status, 401);
      const att = await call(base, `/api/events/${slug}/map/image`, { method: 'POST', jar: attendee.j, form: pngForm() });
      assert.equal(att.status, 403);
      const attRooms = await call(base, `/api/events/${slug}/map/rooms`, { method: 'PUT', jar: attendee.j, body: [] });
      assert.equal(attRooms.status, 403);
      const anonRooms = await call(base, `/api/events/${slug}/map/rooms`, { method: 'PUT', body: [] });
      assert.equal(anonRooms.status, 401);

      // --- upload validation ---
      const noFile = await call(base, `/api/events/${slug}/map/image`, { method: 'POST', jar: admin.j });
      assert.equal(noFile.status, 400);

      const fake = await call(base, `/api/events/${slug}/map/image`, {
        method: 'POST', jar: admin.j,
        form: pngForm(Buffer.from('GIF89a not a png'), 'plan.png', 'image/png'),
      });
      assert.equal(fake.status, 400);

      const badType = await call(base, `/api/events/${slug}/map/image`, {
        method: 'POST', jar: admin.j,
        form: pngForm(PNG_1PX, 'plan.gif', 'image/gif'),
      });
      assert.equal(badType.status, 400);

      const tooBig = await call(base, `/api/events/${slug}/map/image`, {
        method: 'POST', jar: admin.j,
        form: pngForm(Buffer.concat([PNG_1PX, randomBytes(6 * 1024 * 1024)]), 'big.png', 'image/png'),
      });
      assert.equal(tooBig.status, 400);

      // --- upload success: 201 with the size parsed from the PNG header ---
      const up = await call(base, `/api/events/${slug}/map/image`, { method: 'POST', jar: admin.j, form: pngForm() });
      assert.equal(up.status, 201);
      const upBody = await up.json();
      assert.equal(upBody.ok, true);
      assert.match(upBody.image_url, /^\/uploads\/map-[0-9a-f]+\.png$/);
      assert.equal(upBody.width, 1);
      assert.equal(upBody.height, 1);
      const imagePath = upBody.image_url;

      // --- re-upload: 200, image_url changes ---
      const up2 = await call(base, `/api/events/${slug}/map/image`, { method: 'POST', jar: admin.j, form: pngForm() });
      assert.equal(up2.status, 200);
      const up2Body = await up2.json();
      assert.notEqual(up2Body.image_url, imagePath);

      // --- rooms validation ---
      const badBody = await call(base, `/api/events/${slug}/map/rooms`, { method: 'PUT', jar: admin.j, body: { rooms: [] } });
      assert.equal(badBody.status, 400);
      const notArray = await call(base, `/api/events/${slug}/map/rooms`, { method: 'PUT', jar: admin.j, body: 'rooms' });
      assert.equal(notArray.status, 400);
      const wTooBig = await call(base, `/api/events/${slug}/map/rooms`, {
        method: 'PUT', jar: admin.j,
        body: [{ id: 'r1', name: 'Hall A', x: 0.1, y: 0.1, w: 1.3, h: 0.2 }],
      });
      assert.equal(wTooBig.status, 400);
      const negative = await call(base, `/api/events/${slug}/map/rooms`, {
        method: 'PUT', jar: admin.j,
        body: [{ id: 'r1', name: 'Hall A', x: -0.2, y: 0.1, w: 0.3, h: 0.2 }],
      });
      assert.equal(negative.status, 400);
      const overflow = await call(base, `/api/events/${slug}/map/rooms`, {
        method: 'PUT', jar: admin.j,
        body: [{ id: 'r1', name: 'Hall A', x: 0.8, y: 0.1, w: 0.3, h: 0.2 }],
      });
      assert.equal(overflow.status, 400);
      const noName = await call(base, `/api/events/${slug}/map/rooms`, {
        method: 'PUT', jar: admin.j,
        body: [{ id: 'r1', name: '', x: 0.1, y: 0.1, w: 0.3, h: 0.2 }],
      });
      assert.equal(noName.status, 400);
      const dupId = await call(base, `/api/events/${slug}/map/rooms`, {
        method: 'PUT', jar: admin.j,
        body: [
          { id: 'r1', name: 'A', x: 0.1, y: 0.1, w: 0.3, h: 0.2 },
          { id: 'r1', name: 'B', x: 0.5, y: 0.5, w: 0.2, h: 0.2 },
        ],
      });
      assert.equal(dupId.status, 400);

      // --- rooms success (AC shape) ---
      const put = await call(base, `/api/events/${slug}/map/rooms`, {
        method: 'PUT', jar: admin.j,
        body: [{ id: 'r1', name: 'Hall A', x: 0.1, y: 0.1, w: 0.3, h: 0.2 }],
      });
      assert.equal(put.status, 200);
      const putBody = await put.json();
      assert.equal(putBody.rooms[0].name, 'Hall A');
      assert.equal(putBody.image_url, up2Body.image_url); // rooms PUT keeps the image

      // --- public GET map ---
      const map = await call(base, `/api/events/${slug}/map`);
      assert.equal(map.status, 200);
      const mapBody = await map.json();
      assert.equal(mapBody.rooms[0].name, 'Hall A');
      assert.equal(mapBody.rooms[0].id, 'r1');
      assert.equal(mapBody.width, 1);
      assert.equal(mapBody.height, 1);

      // --- image + viewer page are served ---
      const img = await fetch(`${base}${mapBody.image_url}`);
      assert.equal(img.status, 200);
      assert.equal(img.headers.get('content-type'), 'image/png');
      assert.deepEqual(new Uint8Array(await img.arrayBuffer()), new Uint8Array(PNG_1PX));

      const page = await fetch(`${base}/map.html`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /js\/map\.js/);

      // rooms replaced wholesale by the next PUT
      const put2 = await call(base, `/api/events/${slug}/map/rooms`, {
        method: 'PUT', jar: admin.j,
        body: [
          { id: 'r1', name: 'Hall A', x: 0.1, y: 0.1, w: 0.3, h: 0.2 },
          { id: 'r2', name: 'Lobby', x: 0, y: 0, w: 1, h: 0.1 },
        ],
      });
      assert.equal(put2.status, 200);
      assert.deepEqual((await (await call(base, `/api/events/${slug}/map`)).json()).rooms.map((r) => r.id), ['r1', 'r2']);
    } finally {
      await pool.query('delete from events where slug = $1', [slug]);
      await pool.query('delete from users where email like $1', ['maps-%@test.example']);
      await rm(process.env.UPLOAD_DIR, { recursive: true, force: true });
      await pool.end();
    }
  });
});
