import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { seedMap3d } from '../seed-map3d.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:<DB_PORT>.
process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

const pool = createPool();
await runMigrations(pool);
// The 3D demo seed targets the default event ("tech-forward", seeded from
// public/event.js by db-url.js). It is idempotent: calling it here and on
// every app start must never duplicate floors/rooms/graph.
await seedMap3d(pool);

after(async () => {
  await pool.end();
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
  const email = `map3d-${role}-${randomUUID().slice(0, 8)}@test.example`;
  const j = jar();
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200);
  return { email, j };
}

async function createEvent(base, admin) {
  const slug = `map3d-${randomUUID().slice(0, 8)}`;
  const res = await call(base, '/api/admin/events', {
    method: 'POST', jar: admin.j, body: { name: 'Map 3D PoC', slug },
  });
  assert.equal(res.status, 201);
  // New events are drafts (task 19) and drafts are not public: publish so the
  // anonymous /map/3d reads below see the event.
  const pub = await call(base, `/api/admin/events/${slug}/publish`, {
    method: 'POST', jar: admin.j, body: { published: true },
  });
  assert.equal(pub.status, 200);
  return slug;
}

test('vendor/three serves the ES module build and addons locally', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const mod = await fetch(`${base}/vendor/three/three.module.js`);
    assert.equal(mod.status, 200);
    assert.match(mod.headers.get('content-type') ?? '', /javascript|text\/plain/);
    assert.match(await mod.text(), /three\.core\.js|THREE/);

    const controls = await fetch(`${base}/vendor/three/controls/OrbitControls.js`);
    assert.equal(controls.status, 200);
    assert.match(await controls.text(), /OrbitControls/);

    const css2d = await fetch(`${base}/vendor/three/renderers/CSS2DRenderer.js`);
    assert.equal(css2d.status, 200);
  });
});

test('map 3d: seed builds a 2-floor demo scene with stairs + elevator', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    // idempotency: a second run must not duplicate anything
    const again = await seedMap3d(pool);
    assert.equal(again.seeded, false);
    assert.match(again.reason, /floors|rooms/);

    const res = await call(base, '/api/events/tech-forward/map/3d');
    assert.equal(res.status, 200);
    const scene = await res.json();

    assert.ok(scene.floors.length >= 2, 'at least 2 floors after seed');
    const [ground, upper] = scene.floors;
    assert.equal(ground.level, '0');
    assert.equal(ground.elevation, 0); // default: ordinal * 4
    assert.equal(upper.elevation, 4);
    assert.equal(ground.height, 3);
    assert.equal(ground.width, 100);
    assert.equal(ground.depth, 100);

    const groundRooms = ground.rooms.map((r) => r.id);
    for (const expected of ['entrance', 'congress', 'g031']) {
      assert.ok(groundRooms.includes(expected), `ground has ${expected}`);
      assert.ok(typeof ground.rooms.find((r) => r.id === expected).color === 'string');
    }
    const upperRooms = upper.rooms.map((r) => r.id);
    assert.ok(upperRooms.includes('w101'), 'workshop room on floor 1');

    // connectors: stairs (not step-free) + elevator (step-free)
    const kinds = scene.connectors.map((c) => c.kind);
    assert.ok(kinds.includes('stairs'), 'stairs connector');
    assert.ok(kinds.includes('elevator'), 'elevator connector');
    const stairs = scene.connectors.find((c) => c.kind === 'stairs');
    assert.equal(stairs.accessible, false);
    const lift = scene.connectors.find((c) => c.kind === 'elevator');
    assert.equal(lift.accessible, true);

    // the map3d page itself is served
    const page = await fetch(`${base}/map3d.html?e=tech-forward`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /js\/map3d\.js/);
    assert.match(html, /importmap/);
  });
});

test('map 3d route: crosses floors via stairs, step-free uses the elevator', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const S = '/api/events/tech-forward';

    const route = await call(base, `${S}/map/3d/route?from=entrance&to=w101`);
    assert.equal(route.status, 200);
    const body = await route.json();
    assert.equal(body.from, 'entrance');
    assert.equal(body.to, 'w101');

    const actions = body.steps.map((s) => s.action);
    assert.ok(
      actions.includes('stairs_up') || actions.includes('elevator'),
      `cross-floor steps, got ${actions.join(',')}`
    );
    assert.ok(actions.includes('walk'));
    for (const step of body.steps) {
      assert.equal(typeof step.floor, 'string');
      assert.equal(typeof step.text, 'string');
      assert.ok(step.text.length > 0);
    }
    // 3D points carry a numeric elevation as z
    for (const seg of body.points) {
      for (const [x, y, z] of seg.points) {
        for (const n of [x, y, z]) assert.equal(typeof n, 'number');
      }
    }
    const zs = new Set(body.points.flatMap((p) => p.points.map(([, , z]) => z)));
    assert.ok(zs.size >= 2, 'route touches both elevations');

    // step-free: never stairs
    const free = await call(base, `${S}/map/3d/route?from=entrance&to=w101&accessible=1`);
    assert.equal(free.status, 200);
    const freeBody = await free.json();
    const freeActions = freeBody.steps.map((s) => s.action);
    assert.ok(freeActions.includes('elevator'), `elevator used, got ${freeActions.join(',')}`);
    assert.ok(!freeActions.some((a) => a.startsWith('stairs')), 'no stairs_* with accessible=1');

    // validation + unknown anchors
    assert.equal((await call(base, `${S}/map/3d/route?from=entrance`)).status, 400);
    const missing = await call(base, `${S}/map/3d/route?from=nope&to=nope2`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, 'no_route');
  });
});

test('map 3d: elevation endpoint is admin-only and updates the scene', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const attendee = await login(base, 'attendee');

    const scene = await (await call(base, '/api/events/tech-forward/map/3d')).json();
    const upper = scene.floors.find((f) => f.level === '1');
    assert.ok(upper, 'workshop floor exists');

    const S = `/api/events/tech-forward/map/floors/${upper.id}/elevation`;
    assert.equal((await call(base, S, { method: 'PUT', body: { elevation: 9 } })).status, 401);
    assert.equal((await call(base, S, { method: 'PUT', jar: attendee.j, body: { elevation: 9 } })).status, 403);

    const bad = await call(base, S, { method: 'PUT', jar: admin.j, body: { elevation: 'high' } });
    assert.equal(bad.status, 400);
    const empty = await call(base, S, { method: 'PUT', jar: admin.j, body: {} });
    assert.equal(empty.status, 400);
    const badHeight = await call(base, S, { method: 'PUT', jar: admin.j, body: { height: 0 } });
    assert.equal(badHeight.status, 400);
    const missingFloor = await call(base, `/api/events/tech-forward/map/floors/${randomUUID()}/elevation`, {
      method: 'PUT', jar: admin.j, body: { elevation: 5 },
    });
    assert.equal(missingFloor.status, 404);

    const put = await call(base, S, { method: 'PUT', jar: admin.j, body: { elevation: 9, height: 3.5 } });
    assert.equal(put.status, 200);
    const putBody = await put.json();
    assert.equal(putBody.floor.elevation, 9);
    assert.equal(putBody.floor.height, 3.5);

    const after = await (await call(base, '/api/events/tech-forward/map/3d')).json();
    const upper2 = after.floors.find((f) => f.id === upper.id);
    assert.equal(upper2.elevation, 9);
    assert.equal(upper2.height, 3.5);

    // elevation=null returns the floor to the automatic placement
    const reset = await call(base, S, { method: 'PUT', jar: admin.j, body: { elevation: null } });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).floor.elevation, 4); // ordinal 1 * 4
  });
});

test('map 3d: events without floors answer empty but valid, routes 404', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const slug = await createEvent(base, admin);

    const empty = await call(base, `/api/events/${slug}/map/3d`);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { floors: [], connectors: [] });

    const missing = await call(base, `/api/events/${slug}/map/3d/route?from=a&to=b`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, 'no_route');

    const noEvent = await call(base, `/api/events/nope-${randomUUID().slice(0, 8)}/map/3d`);
    assert.equal(noEvent.status, 404);
  });
});
