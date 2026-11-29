import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { deflateSync, crc32 as zlibCrc32 } from 'node:zlib';
import { Buffer } from 'node:buffer';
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
// Uploaded floor images go to a throwaway dir so tests never touch ./uploads.
process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'evvy-mapv2-'));

const pool = createPool();
await runMigrations(pool);

// A real 1px PNG (floor image upload re-checks magic bytes server-side).
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlibCrc32(Buffer.concat([typeBuf, data])) >>> 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.alloc(1 + 1 * 4))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_1PX = makePng();

after(async () => {
  await rm(process.env.UPLOAD_DIR, { recursive: true, force: true });
  await pool.end();
});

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
  const email = `mapv2-${role}-${randomUUID().slice(0, 8)}@test.example`;
  const j = jar();
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200);
  return { email, j };
}

async function createEvent(base, admin) {
  const slug = `mapv2-${randomUUID().slice(0, 8)}`;
  const res = await call(base, '/api/admin/events', {
    method: 'POST', jar: admin.j, body: { name: 'Map v2 PoC', slug },
  });
  assert.equal(res.status, 201);
  // New events start as drafts (task 19) and drafts are not public: publish
  // so the anonymous /map/v2 and /map/route reads below see the event.
  const pub = await call(base, `/api/admin/events/${slug}/publish`, {
    method: 'POST', jar: admin.j, body: { published: true },
  });
  assert.equal(pub.status, 200);
  return slug;
}

function pngForm() {
  const form = new FormData();
  form.append('file', new Blob([PNG_1PX], { type: 'image/png' }), 'floor.png');
  return form;
}

test('map v2: floors, POIs, graph admin + authz, v2 payload, legacy compat', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const attendee = await login(base, 'attendee');
    const slug = await createEvent(base, admin);
    const S = (p) => `/api/events/${slug}${p}`;

    try {
      // --- v2 payload before anything is stored: empty arrays, 200, public ---
      const empty = await call(base, S('/map/v2'));
      assert.equal(empty.status, 200);
      const emptyBody = await empty.json();
      assert.deepEqual(emptyBody, { floors: [], rooms: [], pois: [], graph: { nodes: [], edges: [] } });

      // --- authz: graph/pois/floors admin-only ---
      assert.equal((await call(base, S('/map/graph'), { method: 'PUT', body: { nodes: [], edges: [] } })).status, 401);
      assert.equal((await call(base, S('/map/graph'), { method: 'PUT', jar: attendee.j, body: { nodes: [], edges: [] } })).status, 403);
      assert.equal((await call(base, S('/map/pois'), { method: 'PUT', body: [] })).status, 401);
      assert.equal((await call(base, S('/map/pois'), { method: 'PUT', jar: attendee.j, body: [] })).status, 403);
      assert.equal((await call(base, S('/map/floors'), { method: 'POST', body: { name: 'X', level: '0' } })).status, 401);
      assert.equal((await call(base, S('/map/floors'), { method: 'POST', jar: attendee.j, body: { name: 'X', level: '0' } })).status, 403);

      // --- graph validation: {} is invalid for a signed-in admin ---
      assert.equal((await call(base, S('/map/graph'), { method: 'PUT', jar: admin.j, body: {} })).status, 400);
      assert.equal((await call(base, S('/map/graph'), { method: 'PUT', jar: admin.j, body: { nodes: 'x', edges: [] } })).status, 400);
      assert.equal((await call(base, S('/map/graph'), { method: 'PUT', jar: admin.j, body: { nodes: [{ floor: 'nope', x: 1, y: 1 }], edges: [] } })).status, 400);
      assert.equal((await call(base, S('/map/graph'), { method: 'PUT', jar: admin.j, body: { nodes: [{ floor: '0', x: 999, y: 1 }], edges: [] } })).status, 400);
      assert.equal((await call(base, S('/map/graph'), { method: 'PUT', jar: admin.j, body: { nodes: [], edges: [{ a: 'x', b: 'y' }] } })).status, 400);

      // --- floors CRUD ---
      const f1 = await call(base, S('/map/floors'), { method: 'POST', jar: admin.j, body: { name: 'Level 1', level: '1' } });
      assert.equal(f1.status, 201);
      const floor1 = (await f1.json()).floor;
      assert.match(floor1.id, /^[0-9a-f-]{36}$/);
      assert.equal(floor1.ordinal, 0);

      const f2 = await call(base, S('/map/floors'), { method: 'POST', jar: admin.j, body: { name: 'Level 2', level: '2' } });
      assert.equal(f2.status, 201);
      assert.equal((await f2.json()).floor.ordinal, 1);

      const badFloor = await call(base, S('/map/floors'), { method: 'POST', jar: admin.j, body: { name: '', level: 'x' } });
      assert.equal(badFloor.status, 400);

      const renamed = await call(base, S(`/map/floors/${floor1.id}`), { method: 'PUT', jar: admin.j, body: { name: 'First floor' } });
      assert.equal(renamed.status, 200);
      assert.equal((await renamed.json()).floor.name, 'First floor');

      // floor image upload
      const up = await call(base, S(`/map/floors/${floor1.id}/image`), { method: 'POST', jar: admin.j, form: pngForm() });
      assert.equal(up.status, 200);
      const upBody = await up.json();
      assert.match(upBody.floor.image_url, /^\/uploads\/map-[0-9a-f]+\.png$/);
      assert.equal(upBody.floor.width, 1);

      // --- graph with explicit node ids (acceptance-criteria shape) ---
      const N1 = '00000000-0000-0000-0000-000000000001';
      const N2 = '00000000-0000-0000-0000-000000000002';
      const N3 = randomUUID();
      const graphPut = await call(base, S('/map/graph'), {
        method: 'PUT', jar: admin.j,
        body: {
          nodes: [
            { id: N1, floor: '0', x: 10, y: 10 },
            { id: N2, floor: '0', x: 50, y: 10 },
            { id: N3, floor: floor1.id, x: 50, y: 50, kind: 'elevator' },
          ],
          edges: [
            { a: N1, b: N2, accessible: true },
            { a: N2, b: N3, accessible: true }, // cross-floor: joins floor 0 with floor 1
          ],
        },
      });
      assert.equal(graphPut.status, 200);

      const v2 = await call(base, S('/map/v2'));
      assert.equal(v2.status, 200);
      const v2Body = await v2.json();
      assert.equal(v2Body.floors.length, 2); // real floors — no legacy floor
      const legacy = v2Body.graph.nodes.find((n) => n.id === N1);
      assert.equal(legacy.floor, '0'); // null floor_id reads back as legacy floor "0"
      assert.equal(v2Body.graph.nodes.find((n) => n.id === N3).floor, floor1.id);
      assert.equal(v2Body.graph.edges.length, 2);
      const edgeN1N2 = v2Body.graph.edges.find((e) => e.a === N1 && e.b === N2);
      assert.deepEqual(edgeN1N2, { a: N1, b: N2, accessible: true });

      // --- rooms: legacy endpoint still works and takes floor_id (AC: legacy 200) ---
      const roomsPut = await call(base, S('/map/rooms'), {
        method: 'PUT', jar: admin.j,
        body: [
          { id: 'r1', name: 'Hall A', x: 0.1, y: 0.1, w: 0.3, h: 0.2 },
          { id: 'r2', name: 'Room upstairs', x: 0.4, y: 0.4, w: 0.2, h: 0.2, floor_id: floor1.id },
        ],
      });
      assert.equal(roomsPut.status, 200);

      const legacyMap = await call(base, S('/map'));
      assert.equal(legacyMap.status, 200);
      const legacyBody = await legacyMap.json();
      assert.equal(legacyBody.rooms.find((r) => r.id === 'r2').floor_id, floor1.id);

      const v2Rooms = (await (await call(base, S('/map/v2'))).json()).rooms;
      assert.equal(v2Rooms.find((r) => r.id === 'r1').floor_id, '0');
      assert.equal(v2Rooms.find((r) => r.id === 'r2').floor_id, floor1.id);

      // --- POIs ---
      const P1 = randomUUID();
      const poisPut = await call(base, S('/map/pois'), {
        method: 'PUT', jar: admin.j,
        body: { pois: [
          { id: P1, floor_id: floor1.id, kind: 'toilet', name: 'WC Level 1', x: 20, y: 30 },
          { kind: 'stairs', name: 'Main stairs', x: 5, y: 5 }, // legacy floor
        ] },
      });
      assert.equal(poisPut.status, 200);
      const poisBody = await poisPut.json();
      assert.equal(poisBody.pois.length, 2);
      assert.equal(poisBody.pois.find((p) => p.id === P1).floor_id, floor1.id);
      assert.equal(poisBody.pois.find((p) => p.name === 'Main stairs').floor_id, '0');

      assert.equal((await call(base, S('/map/pois'), { method: 'PUT', jar: admin.j, body: [{ kind: 'sauna', name: 'X', x: 1, y: 1 }] })).status, 400);
      const DUP = randomUUID();
      assert.equal((await call(base, S('/map/pois'), { method: 'PUT', jar: admin.j, body: [{ id: DUP, kind: 'toilet', name: 'X', x: 1, y: 1, floor_id: floor1.id }, { id: DUP, kind: 'toilet', name: 'X', x: 1, y: 1, floor_id: floor1.id }] })).status, 400);

      // --- room page served (target of room QR codes) ---
      const roomPage = await call(base, `/room.html?e=${slug}&r=a`);
      assert.equal(roomPage.status, 200);
      assert.match(await roomPage.text(), /js\/room\.js/);

      // --- delete floor cascades its POIs and nodes ---
      const del = await call(base, S(`/map/floors/${floor1.id}`), { method: 'DELETE', jar: admin.j });
      assert.equal(del.status, 200);
      const after = await (await call(base, S('/map/v2'))).json();
      assert.equal(after.floors.length, 1);
      assert.equal(after.pois.length, 1); // only the legacy-floor POI remains
      assert.equal(after.graph.nodes.length, 2); // only floor "0" nodes remain
      assert.deepEqual(after.graph.edges, [{ a: N1, b: N2, accessible: true }]);
      // the room keeps a dangling floor_id but reads back as legacy "0"
      assert.equal(after.rooms.find((r) => r.id === 'r2').floor_id, '0');
    } finally {
      await pool.query('delete from events where slug = $1', [slug]);
      await pool.query('delete from users where email like $1', ['mapv2-%@test.example']);
    }
  });
});

test('map v2 routing: 4-node graph, step-free avoids stairs, no_route', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const slug = await createEvent(base, admin);
    const S = (p) => `/api/events/${slug}${p}`;

    try {
      const floor1 = (await (await call(base, S('/map/floors'), {
        method: 'POST', jar: admin.j, body: { name: 'First floor', level: '1' },
      })).json()).floor;

      // Rooms: rA top-left (floor 0), rB top-right (floor 0), rD on floor 1.
      await call(base, S('/map/rooms'), {
        method: 'PUT', jar: admin.j,
        body: [
          { id: 'rA', name: 'Hall A', x: 0.05, y: 0.05, w: 0.1, h: 0.1 },
          { id: 'rB', name: 'Hall B', x: 0.85, y: 0.05, w: 0.1, h: 0.1 },
          { id: 'rD', name: 'Upstairs', x: 0.45, y: 0.45, w: 0.1, h: 0.1, floor_id: floor1.id },
        ],
      });

      // No corridor graph yet: same-floor routing falls back to a direct
      // walk (out-of-the-box routing for fresh events); cross-floor stays a
      // 404 because there is no stairs/elevator link to synthesize.
      const route = async (query) => call(base, S(`/map/route?${query}`));
      const r0 = await route('from=rA&to=rB');
      assert.equal(r0.status, 200);
      const r0Body = await r0.json();
      assert.equal(r0Body.from, 'rA');
      assert.equal(r0Body.to, 'rB');
      assert.deepEqual(r0Body.steps.map((s) => s.type), ['walk']);
      assert.equal(r0Body.points.length, 1);
      assert.equal(r0Body.points[0].floor, '0');
      assert.equal(r0Body.points[0].points.length, 2); // straight line
      assert.equal(r0Body.total, Math.round(Math.hypot(90 - 10, 10 - 10)));
      assert.equal((await route('from=rA&to=rD')).status, 404); // other floor

      // 4-node graph + two vertical links (stairs = not step-free, elevator).
      //   n1(10,10) - n2(50,10) - n3(90,10), n4(50,50)
      //   stairs pair: s0(95,15,f0) <-> s1(55,55,f1)  [accessible: false]
      //   elevator:    n4(50,50,f0) <-> k1(50,50,f1)  [accessible: true]
      const ids = {
        n1: '00000000-0000-0000-0000-0000000000a1',
        n2: '00000000-0000-0000-0000-0000000000a2',
        n3: '00000000-0000-0000-0000-0000000000a3',
        n4: '00000000-0000-0000-0000-0000000000a4',
        s0: '00000000-0000-0000-0000-0000000000a5',
        s1: '00000000-0000-0000-0000-0000000000a6',
        k1: '00000000-0000-0000-0000-0000000000a7',
        n9: '00000000-0000-0000-0000-0000000000a9',
      };
      const put = await call(base, S('/map/graph'), {
        method: 'PUT', jar: admin.j,
        body: {
          nodes: [
            { id: ids.n1, floor: '0', x: 10, y: 10 },
            { id: ids.n2, floor: '0', x: 50, y: 10 },
            { id: ids.n3, floor: '0', x: 90, y: 10 },
            { id: ids.n4, floor: '0', x: 50, y: 50 },
            { id: ids.s0, floor: '0', x: 95, y: 15, kind: 'stairs' },
            { id: ids.s1, floor: floor1.id, x: 55, y: 55, kind: 'stairs' },
            { id: ids.k1, floor: floor1.id, x: 50, y: 50, kind: 'elevator' },
            { id: ids.n9, floor: '0', x: 5, y: 95 }, // isolated on purpose
          ],
          edges: [
            { a: ids.n1, b: ids.n2, accessible: true },  // 40
            { a: ids.n2, b: ids.n3, accessible: false }, // 40, the "no step-free" corridor
            { a: ids.n1, b: ids.n4, accessible: true },  // 56.57
            { a: ids.n3, b: ids.n4, accessible: true },  // 56.57
            { a: ids.n3, b: ids.s0, accessible: true },  // 7.07
            { a: ids.s0, b: ids.s1, accessible: false }, // 8, cross-floor STAIRS
            { a: ids.s1, b: ids.k1, accessible: true },  // 7.07
            { a: ids.n4, b: ids.k1, accessible: true },  // 8, cross-floor ELEVATOR
          ],
        },
      });
      assert.equal(put.status, 200);

      // unknown anchors -> 404 no_route (acceptance criterion 4)
      assert.equal((await route('from=nope&to=nope2')).status, 404);
      const nopeBody = await (await route('from=nope&to=nope2')).json();
      assert.equal(nopeBody.error, 'no_route');

      // missing query params -> 400
      assert.equal((await route('from=rA')).status, 400);

      // room -> room on the same floor: shortest leg is n1-n2-n3 = 80 m
      const r1 = await route('from=rA&to=rB');
      assert.equal(r1.status, 200);
      const r1Body = await r1.json();
      assert.equal(r1Body.total, 80);
      assert.equal(r1Body.from, 'rA');
      assert.equal(r1Body.to, 'rB');
      assert.equal(r1Body.steps.length, 1);
      assert.equal(r1Body.steps[0].type, 'walk');
      assert.equal(r1Body.points.length, 1);
      assert.equal(r1Body.points[0].floor, '0');
      assert.equal(r1Body.points[0].points.length, 5); // anchor + 3 nodes + goal anchor

      // step-free: the hard corridor n2-n3 is avoided -> n1-n4-n3 = 113 m
      const r2 = await route('from=rA&to=rB&accessible=1');
      assert.equal(r2.status, 200);
      const r2Body = await r2.json();
      assert.equal(r2Body.total, 113);
      assert.equal(r2Body.accessible, true);

      // cross-floor default: takes the (shorter) stairs = 7 + 8 + 7 = 22 m
      const r3 = await route('from=rB&to=rD');
      assert.equal(r3.status, 200);
      const r3Body = await r3.json();
      assert.equal(r3Body.total, 22);
      assert.deepEqual(r3Body.steps.map((s) => s.type), ['walk', 'stairs', 'walk']);
      assert.deepEqual(r3Body.points.map((p) => p.floor), ['0', floor1.id]);

      // cross-floor step-free: stairs are skipped, elevator route = 57 + 8 m
      const r4 = await route('from=rB&to=rD&accessible=1');
      assert.equal(r4.status, 200);
      const r4Body = await r4.json();
      assert.equal(r4Body.total, 65);
      assert.deepEqual(r4Body.steps.map((s) => s.type), ['walk', 'elevator']);

      // POI anchor + unreachable target (isolated node) -> 404 no_route
      const P1 = randomUUID();
      await call(base, S('/map/pois'), {
        method: 'PUT', jar: admin.j,
        body: { pois: [{ id: P1, kind: 'info', name: 'Info desk (isolated)', x: 5, y: 95 }] },
      });
      const r5 = await route(`from=rA&to=${P1}`);
      assert.equal(r5.status, 404);
      assert.equal((await r5.json()).error, 'no_route');
    } finally {
      await pool.query('delete from events where slug = $1', [slug]);
      await pool.query('delete from users where email like $1', ['mapv2-%@test.example']);
    }
  });
});
