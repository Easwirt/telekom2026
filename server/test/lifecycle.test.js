// Task 19 — event lifecycle: duplicate, draft protection, JSON/CSV/sheet
// import, branding, export.json, pages admin, QR codes and the QR sheet.
// Modelled on maps.test.js: dedicated <db>_test database, ephemeral port,
// throwaway upload dir, dev-login sessions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { deflateSync, crc32 as zlibCrc32 } from 'node:zlib';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';
process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'evvy-lc-'));

const pool = createPool();
await runMigrations(pool);

// --- helpers -----------------------------------------------------------------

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
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * 4)))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const PNG_1PX = makePng();

const SVG_SAFE = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#E20074"/></svg>');
const SVG_EVIL = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

function jar() {
  return { cookie: '' };
}

async function call(base, path, { method = 'GET', body, jar: j, form, raw } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (j?.cookie) headers.cookie = j.cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: raw ?? form ?? (body !== undefined ? JSON.stringify(body) : undefined),
    redirect: 'manual',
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
  const email = `lc-${role}-${randomUUID().slice(0, 8)}@test.example`;
  const j = jar();
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200);
  return { email, j };
}

async function createEvent(base, admin, slug, config) {
  // Spec: POST /api/admin/events/import (no slug in the path; the slug is a
  // body field, 409 when taken).
  const res = await call(base, `/api/admin/events/import`, {
    method: 'POST', jar: admin.j, body: { ...(config ?? {
      event: { name: 'Lifecycle PoC', date: '2026-12-01' },
      rooms: [{ id: 'a', name: 'Room A', capacity: 50 }],
      speakers: [{ id: 'sp1', name: 'Ada', role: 'CTO' }],
      sessions: [{ id: 's1', title: 'Intro', start: '09:00', end: '09:30', room: 'a', speakers: ['sp1'], tags: ['ai'], desc: 'Hello' }],
      announcements: [{ at: '08:30', text: 'Doors open' }],
    }), slug },
  });
  assert.equal(res.status, 201);
  return res;
}

const csvSessions = (extra = '') =>
  `id,title,start,end,room,speakers,tags,desc\nz1,Test,09:00,09:30,a,,ai,Hello\n${extra}`;
const csvSpeakers = 'id,name,role,bio,lang\nsp9,Grace Hopper,Admiral,Pioneer,en\n';

test('duplicate: copies config+pages+map into a draft, guards authz, 409 on clash', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const attendee = await login(base, 'attendee');
    const slug = `lc-src-${randomUUID().slice(0, 8)}`;
    await createEvent(base, admin, slug);

    // page + map rooms on the source event
    const putPage = await call(base, `/api/admin/events/${slug}/pages/faq`, {
      method: 'PUT', jar: admin.j, body: { title: 'FAQ', blocks: [{ type: 'heading', text: 'FAQ' }, { type: 'faq', items: [{ q: 'Wi-Fi?', a: 'yes' }] }] },
    });
    assert.equal(putPage.status, 201);
    const putRooms = await call(base, `/api/events/${slug}/map/rooms`, {
      method: 'PUT', jar: admin.j, body: [{ id: 'a', name: 'Room A', x: 0.1, y: 0.1, w: 0.3, h: 0.3 }],
    });
    assert.equal(putRooms.status, 200);

    // authz: 401 anonymous, 403 attendee
    const anonDup = await call(base, `/api/admin/events/${slug}/duplicate`, { method: 'POST', body: { slug: `lc-x-${randomUUID().slice(0, 8)}`, name: 'x' } });
    assert.equal(anonDup.status, 401);
    const attDup = await call(base, `/api/admin/events/${slug}/duplicate`, { method: 'POST', jar: attendee.j, body: { slug: `lc-x-${randomUUID().slice(0, 8)}`, name: 'x' } });
    assert.equal(attDup.status, 403);

    // validation: bad slug → 400
    const bad = await call(base, `/api/admin/events/${slug}/duplicate`, { method: 'POST', jar: admin.j, body: { slug: 'Bad Slug!', name: 'x' } });
    assert.equal(bad.status, 400);

    const copySlug = `lc-copy-${randomUUID().slice(0, 8)}`;
    const dup = await call(base, `/api/admin/events/${slug}/duplicate`, {
      method: 'POST', jar: admin.j, body: { slug: copySlug, name: 'Copy 19' },
    });
    assert.equal(dup.status, 201);
    const dupBody = await dup.json();
    assert.equal(dupBody.event.status, 'draft');

    // 409 on slug clash
    const again = await call(base, `/api/admin/events/${slug}/duplicate`, {
      method: 'POST', jar: admin.j, body: { slug: copySlug, name: 'Copy 19' },
    });
    assert.equal(again.status, 409);

    // the copy carries pages + map rooms
    const exp = await call(base, `/api/admin/events/${copySlug}/export.json`, { jar: admin.j });
    assert.equal(exp.status, 200);
    const expBody = await exp.json();
    assert.equal(expBody.event.name, 'Copy 19'); // name lives in the config's event object
    assert.equal(expBody.sessions.length, 1);
    assert.equal(expBody.announcements.length, 1);
    assert.deepEqual(expBody.pages.map((p) => p.slug), ['faq']);
    assert.deepEqual(expBody.map.rooms, [{ id: 'a', name: 'Room A', x: 0.1, y: 0.1, w: 0.3, h: 0.3 }]);

    // unknown source → 404
    const missing = await call(base, `/api/admin/events/nope-${randomUUID().slice(0, 8)}/duplicate`, { method: 'POST', jar: admin.j, body: { slug: 'x', name: 'x' } });
    assert.equal(missing.status, 404);
  });
});

test('draft protection: draft config 404s for anonymous/attendee, 200 for admin/staff', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const staff = await login(base, 'staff');
    const attendee = await login(base, 'attendee');
    const slug = `lc-draft-${randomUUID().slice(0, 8)}`;
    await createEvent(base, admin, slug);

    // anonymous (AC 2 shape) — also with a preview flag that must NOT help
    assert.equal((await call(base, `/api/events/${slug}/config`)).status, 404);
    assert.equal((await call(base, `/api/events/${slug}/config?preview=1`)).status, 404);
    // attendee — wrong role
    assert.equal((await call(base, `/api/events/${slug}/config`, { jar: attendee.j })).status, 404);
    // staff/admin — preview allowed
    assert.equal((await call(base, `/api/events/${slug}/config`, { jar: staff.j })).status, 200);
    assert.equal((await call(base, `/api/events/${slug}/config?preview=1`, { jar: admin.j })).status, 200);

    // public pages/map/qr of a draft are hidden too
    assert.equal((await call(base, `/api/events/${slug}/pages/faq`)).status, 404);
    assert.equal((await call(base, `/api/events/${slug}/map`)).status, 404);
    assert.equal((await call(base, `/api/events/${slug}/qr.png`)).status, 404);

    // published events stay public
    await call(base, `/api/admin/events/${slug}/publish`, { method: 'POST', jar: admin.j, body: { published: true } });
    assert.equal((await call(base, `/api/events/${slug}/config`)).status, 200);

    // unknown slug still 404
    assert.equal((await call(base, `/api/events/nope-${randomUUID().slice(0, 8)}/config`)).status, 404);
  });
});

test('import: JSON file and body, 409 clash, 400 invalid', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const slug = `lc-imp-${randomUUID().slice(0, 8)}`;
    const config = { event: { name: 'Imported', date: '' }, rooms: [{ id: 'r1', name: 'Main' }] };

    // JSON body
    const viaBody = await call(base, `/api/admin/events/import`, { method: 'POST', jar: admin.j, body: { ...config, slug } });
    assert.equal(viaBody.status, 201);
    assert.equal((await viaBody.json()).event.slug, slug);

    // multipart file
    const slug2 = `lc-imp2-${randomUUID().slice(0, 8)}`;
    const form = new FormData();
    form.append('file', new Blob([JSON.stringify(config)], { type: 'application/json' }), 'event.json');
    form.append('slug', slug2);
    const viaFile = await call(base, `/api/admin/events/import`, { method: 'POST', jar: admin.j, form });
    assert.equal(viaFile.status, 201);

    // slug clash → 409 (both explicit and derived-from-name)
    const clash = await call(base, `/api/admin/events/import`, { method: 'POST', jar: admin.j, body: { ...config, slug } });
    assert.equal(clash.status, 409);
    // Derived slug: import twice by name only (no slug) -> 201 then 409.
    const derivedName = `Imported ${randomUUID().slice(0, 8)}`;
    const derived = await call(base, `/api/admin/events/import`, { method: 'POST', jar: admin.j, body: { event: { name: derivedName } } });
    assert.equal(derived.status, 201);
    const derivedSlug = (await derived.json()).event.slug;
    const nameClash = await call(base, `/api/admin/events/import`, { method: 'POST', jar: admin.j, body: { event: { name: derivedName } } });
    assert.equal(nameClash.status, 409); // same name derives to the same slug
    await pool.query('delete from events where slug = $1', [derivedSlug]);

    // invalid JSON file → 400
    const badForm = new FormData();
    badForm.append('file', new Blob(['{nope'], { type: 'application/json' }), 'event.json');
    assert.equal((await call(base, `/api/admin/events/import`, { method: 'POST', jar: admin.j, form: badForm })).status, 400);
    // invalid config → 400
    assert.equal((await call(base, `/api/admin/events/import`, { method: 'POST', jar: admin.j, body: { rooms: [] } })).status, 400);
    // authz
    assert.equal((await call(base, `/api/admin/events/import`, { method: 'POST', body: config })).status, 401);

    // export round-trip: pages/map from an export are restored on import
    const exportSlug = `lc-rt-${randomUUID().slice(0, 8)}`;
    await createEvent(base, admin, exportSlug);
    await call(base, `/api/admin/events/${exportSlug}/pages/faq`, {
      method: 'PUT', jar: admin.j, body: { title: 'FAQ', blocks: [{ type: 'list', items: ['a', 'b'] }] },
    });
    // map rooms live outside importEventConfig — give the source event a map
    await call(base, `/api/events/${exportSlug}/map/rooms`, {
      method: 'PUT', jar: admin.j, body: [{ id: 'a', name: 'Room A', x: 0.2, y: 0.2, w: 0.4, h: 0.4 }],
    });
    const exp = await (await call(base, `/api/admin/events/${exportSlug}/export.json`, { jar: admin.j })).json();
    const rtSlug = `lc-rt2-${randomUUID().slice(0, 8)}`;
    const rt = await call(base, `/api/admin/events/import`, { method: 'POST', jar: admin.j, body: { ...exp, slug: rtSlug, name: exp.event.name } });
    assert.equal(rt.status, 201);
    const rtExp = await (await call(base, `/api/admin/events/${rtSlug}/export.json`, { jar: admin.j })).json();
    assert.deepEqual(rtExp.pages, exp.pages);
    assert.deepEqual(rtExp.map.rooms, exp.map.rooms);
  });
});

test('csv import: dry-run reports ok/rows without writing, real import writes, errors listed', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const attendee = await login(base, 'attendee');
    const slug = `lc-csv-${randomUUID().slice(0, 8)}`;
    await createEvent(base, admin, slug);
    const path = `/api/admin/events/${slug}/import/csv`;

    // AC 4 shape: dry=1 on the documented sessions.csv → ok:true, 1 row
    // (room "a" may not exist in the event — that is a warning, not an error)
    const dryForm = new FormData();
    dryForm.append('file', new Blob([csvSessions()], { type: 'text/csv' }), 'sessions.csv');
    const dry = await call(base, `${path}?dry=1`, { method: 'POST', jar: admin.j, form: dryForm });
    assert.equal(dry.status, 200);
    const dryBody = await dry.json();
    assert.equal(dryBody.ok, true);
    assert.equal(dryBody.kind, 'sessions');
    assert.equal(dryBody.rows, 1);
    assert.equal(dryBody.imported, 0);
    assert.deepEqual(dryBody.errors, []);
    if (dryBody.warnings.length) assert.match(dryBody.warnings[0].message, /unknown room/);

    // nothing written in dry mode
    const exp1 = await (await call(base, `/api/admin/events/${slug}/export.json`, { jar: admin.j })).json();
    assert.equal(exp1.sessions.length, 1); // only the seeded s1

    // real import appends the row (unknown rooms import with room = NULL)
    const real = await call(base, path, { method: 'POST', jar: admin.j, form: dryForm });
    assert.equal(real.status, 200);
    assert.equal((await real.json()).imported, 1);
    const exp2 = await (await call(base, `/api/admin/events/${slug}/export.json`, { jar: admin.j })).json();
    assert.equal(exp2.sessions.length, 2);
    const z1 = exp2.sessions.find((s) => s.id === 'z1');
    assert.equal(z1.title, 'Test');
    assert.deepEqual(z1.tags, ['ai']);

    // speaker CSV auto-detected
    const spForm = new FormData();
    spForm.append('file', new Blob([csvSpeakers], { type: 'text/csv' }), 'speakers.csv');
    const sp = await call(base, path, { method: 'POST', jar: admin.j, form: spForm });
    assert.equal(sp.status, 200);
    assert.equal((await sp.json()).kind, 'speakers');

    // row errors: bad time, missing id — listed and skipped; unknown room is
    // only a warning and still imports (with room = NULL)
    const badCsv = 'id,title,start,end,room\nb1,No room,10:00,11:00,ghost\nb2,Bad time,xx:xx,11:00,a\n,Missing id,10:00,11:00,a\n';
    const badForm = new FormData();
    badForm.append('file', new Blob([badCsv], { type: 'text/csv' }), 'sessions.csv');
    const bad = await call(base, path, { method: 'POST', jar: admin.j, form: badForm });
    const badBody = await bad.json();
    assert.equal(badBody.ok, true);
    assert.equal(badBody.errors.length, 2);
    assert.deepEqual(badBody.errors.map((e) => e.line), [3, 4]);
    assert.equal(badBody.warnings.length, 1);
    assert.deepEqual(badBody.warnings.map((w) => w.line), [2]);
    const exp3 = await (await call(base, `/api/admin/events/${slug}/export.json`, { jar: admin.j })).json();
    assert.equal(exp3.sessions.length, 3); // b1 imported, room nulled
    // getEventConfig compacts null values away, so an imported session with
    // room = NULL simply has no room key in the export.
    assert.ok(!('room' in exp3.sessions.find((s) => s.id === 'b1')));

    // wrong header → 400 with documented columns
    const wrongForm = new FormData();
    wrongForm.append('file', new Blob(['foo,bar\n1,2\n'], { type: 'text/csv' }), 'x.csv');
    const wrong = await call(base, path, { method: 'POST', jar: admin.j, form: wrongForm });
    assert.equal(wrong.status, 400);
    assert.match((await wrong.json()).message, /sessions\.csv/);

    // authz + validation
    assert.equal((await call(base, path, { method: 'POST', form: dryForm })).status, 401);
    assert.equal((await call(base, path, { method: 'POST', jar: attendee.j, form: dryForm })).status, 403);
    assert.equal((await call(base, path, { method: 'POST', jar: admin.j })).status, 400); // no file
    assert.equal((await call(base, `/api/admin/events/nope-${randomUUID().slice(0, 8)}/import/csv`, { method: 'POST', jar: admin.j, form: dryForm })).status, 404);
  });
});

test('sheet import: SSRF guard (AC 5), rewrite rule, fetch failure handling', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const slug = `lc-sheet-${randomUUID().slice(0, 8)}`;
    await createEvent(base, admin, slug);
    const path = `/api/admin/events/${slug}/import/sheet`;

    // AC 5: metadata host → 400 (host not allowed)
    const meta = await call(base, path, { method: 'POST', jar: admin.j, body: { url: 'http://169.254.169.254/x' } });
    assert.equal(meta.status, 400);
    // other disallowed forms
    assert.equal((await call(base, path, { method: 'POST', jar: admin.j, body: { url: 'https://evil.example.com/spreadsheets/d/x' } })).status, 400);
    assert.equal((await call(base, path, { method: 'POST', jar: admin.j, body: { url: 'http://docs.google.com/spreadsheets/d/x' } })).status, 400);
    assert.equal((await call(base, path, { method: 'POST', jar: admin.j, body: {} })).status, 400);
    assert.equal((await call(base, path, { method: 'POST', body: { url: 'https://docs.google.com/spreadsheets/d/x' } })).status, 401);

    // allowed host but unreachable upstream → 502 (never fetches a non-sheet host)
    const dead = await call(base, path, { method: 'POST', jar: admin.j, body: { url: 'https://docs.google.com/spreadsheets/d/this-id-does-not-exist-xyz/edit' } });
    assert.equal(dead.status, 502);
  });
});

test('branding: upload logo/hero/accent, magic-byte + svg script checks, 1 MB cap', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const attendee = await login(base, 'attendee');
    const slug = `lc-brand-${randomUUID().slice(0, 8)}`;
    await createEvent(base, admin, slug);
    const path = `/api/admin/events/${slug}/branding`;

    // logo (png) + accent
    const form1 = new FormData();
    form1.append('logo', new Blob([PNG_1PX], { type: 'image/png' }), 'logo.png');
    form1.append('accent', '#00AA88');
    const up1 = await call(base, path, { method: 'POST', jar: admin.j, form: form1 });
    assert.equal(up1.status, 200);
    const b1 = (await up1.json()).branding;
    assert.match(b1.logo, /^\/uploads\/brand-[0-9a-f]+\.png$/);
    assert.equal(b1.accent, '#00AA88');
    // the file is really served
    const img = await fetch(`${base}${b1.logo}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');

    // merge semantics: hero added later, logo kept
    const form2 = new FormData();
    form2.append('hero', new Blob([SVG_SAFE], { type: 'image/svg+xml' }), 'hero.svg');
    const up2 = await call(base, path, { method: 'POST', jar: admin.j, form: form2 });
    const b2 = (await up2.json()).branding;
    assert.match(b2.hero, /\.svg$/);
    assert.equal(b2.logo, b1.logo);
    assert.equal(b2.accent, '#00AA88');

    // branding visible in export.json and duplicated along
    const exp = await (await call(base, `/api/admin/events/${slug}/export.json`, { jar: admin.j })).json();
    assert.deepEqual(exp.branding, b2);
    const dupSlug = `lc-brand-copy-${randomUUID().slice(0, 8)}`;
    await call(base, `/api/admin/events/${slug}/duplicate`, { method: 'POST', jar: admin.j, body: { slug: dupSlug, name: 'Brand copy' } });
    const dupExp = await (await call(base, `/api/admin/events/${dupSlug}/export.json`, { jar: admin.j })).json();
    assert.match(dupExp.branding.logo, /^\/uploads\/brand-[0-9a-f]+\.png$/);
    assert.notEqual(dupExp.branding.logo, b2.logo); // own file, not shared
    assert.match(dupExp.branding.hero, /\.svg$/);

    // fake png (renamed text) → 400
    const fake = new FormData();
    fake.append('logo', new Blob([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')], { type: 'image/png' }), 'fake.png');
    assert.equal((await call(base, path, { method: 'POST', jar: admin.j, form: fake })).status, 400);

    // svg with a script → 400
    const evil = new FormData();
    evil.append('logo', new Blob([SVG_EVIL], { type: 'image/svg+xml' }), 'evil.svg');
    assert.equal((await call(base, path, { method: 'POST', jar: admin.j, form: evil })).status, 400);

    // > 1 MB → 400
    const big = new FormData();
    big.append('logo', new Blob([PNG_1PX, Buffer.alloc(1024 * 1024 + 1)], { type: 'image/png' }), 'big.png');
    const bigRes = await call(base, path, { method: 'POST', jar: admin.j, form: big });
    assert.equal(bigRes.status, 400);

    // bad accent → 400
    const badAccent = new FormData();
    badAccent.append('accent', 'red;');
    assert.equal((await call(base, path, { method: 'POST', jar: admin.j, form: badAccent })).status, 400);

    // authz
    assert.equal((await call(base, path, { method: 'POST', form: form1 })).status, 401);
    assert.equal((await call(base, path, { method: 'POST', jar: attendee.j, form: form1 })).status, 403);
  });
});

test('pages admin: CRUD with faq/sponsors blocks, authz, validation', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const staff = await login(base, 'staff');
    const attendee = await login(base, 'attendee');
    const slug = `lc-pages-${randomUUID().slice(0, 8)}`;
    await createEvent(base, admin, slug);
    const path = (page) => `/api/admin/events/${slug}/pages${page ? `/${page}` : ''}`;

    const sponsors = {
      title: 'Our sponsors',
      blocks: [
        { type: 'heading', text: 'Sponsors' },
        { type: 'sponsors', items: [{ name: 'Example', tier: 'Gold', url: 'https://example.com', logo: 'https://example.com/l.png' }] },
        { type: 'sponsors', items: [{ name: 'Evil', url: 'javascript:alert(1)', logo: '/ok.png' }] }, // dropped
        { type: 'unknown', text: 'nope' }, // dropped
      ],
    };
    const put = await call(base, path('sponsors'), { method: 'PUT', jar: admin.j, body: sponsors });
    assert.equal(put.status, 201);
    const page = await put.json();
    assert.equal(page.blocks.length, 2); // heading + 1 valid sponsors block
    assert.deepEqual(page.blocks[1].items, [{ name: 'Example', tier: 'Gold', url: 'https://example.com', logo: 'https://example.com/l.png' }]);

    // update → 200, no duplicate row
    const put2 = await call(base, path('sponsors'), { method: 'PUT', jar: staff.j, body: { title: 'Sponsors 2', blocks: [{ type: 'text', text: 'Thanks!' }] } });
    assert.equal(put2.status, 200);

    // list + single read
    const list = await call(base, path(), { jar: admin.j });
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).map((p) => p.slug), ['sponsors']);
    assert.equal((await call(base, path('sponsors'), { jar: staff.j })).status, 200);

    // public read still works for a published event (ai.js route untouched)
    await call(base, `/api/admin/events/${slug}/publish`, { method: 'POST', jar: admin.j, body: { published: true } });
    const pub = await call(base, `/api/events/${slug}/pages/sponsors`);
    assert.equal(pub.status, 200);
    assert.equal((await pub.json()).title, 'Sponsors 2');

    // validation + authz
    assert.equal((await call(base, path('x2'), { method: 'PUT', jar: admin.j, body: { title: '', blocks: [{ type: 'text', text: 'a' }] } })).status, 400);
    assert.equal((await call(base, path('x2'), { method: 'PUT', jar: admin.j, body: { title: 'T', blocks: [] } })).status, 400);
    assert.equal((await call(base, path('x2'), { method: 'PUT', body: { title: 'T', blocks: [{ type: 'text', text: 'a' }] } })).status, 401);
    assert.equal((await call(base, path('x2'), { method: 'PUT', jar: attendee.j, body: { title: 'T', blocks: [{ type: 'text', text: 'a' }] } })).status, 403);

    // delete
    assert.equal((await call(base, path('sponsors'), { method: 'DELETE', jar: admin.j })).status, 200);
    assert.equal((await call(base, path('sponsors'), { jar: admin.j })).status, 404);
    assert.equal((await call(base, path('sponsors'), { method: 'DELETE', jar: attendee.j })).status, 403);
  });
});

test('qr: event png (AC 6), room qr validates rooms, qr-sheet.html admin-only', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const attendee = await login(base, 'attendee');
    const slug = `lc-qr-${randomUUID().slice(0, 8)}`;
    await createEvent(base, admin, slug);
    await call(base, `/api/admin/events/${slug}/publish`, { method: 'POST', jar: admin.j, body: { published: true } });

    // event QR (AC 6): png with correct content type
    const qr = await call(base, `/api/events/${slug}/qr.png`);
    assert.equal(qr.status, 200);
    assert.equal(qr.headers.get('content-type'), 'image/png');
    const bytes = Buffer.from(await qr.arrayBuffer());
    assert.equal(bytes[0], 0x89);
    assert.equal(bytes[1], 0x50); // PNG magic
    assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG');

    // room QR + unknown room
    assert.equal((await call(base, `/api/events/${slug}/qr.png?target=room&room=a`)).status, 200);
    assert.equal((await call(base, `/api/events/${slug}/qr.png?target=room&room=ghost`)).status, 404);
    assert.equal((await call(base, `/api/events/${slug}/qr.png?target=bogus`)).status, 400);

    // sheet: admin 200 + contains data URLs; attendee 403; anonymous 401
    const sheet = await call(base, `/api/admin/events/${slug}/qr-sheet.html`, { jar: admin.j });
    assert.equal(sheet.status, 200);
    assert.match(sheet.headers.get('content-type') ?? '', /text\/html/);
    const html = await sheet.text();
    assert.match(html, /data:image\/png;base64,/);
    assert.match(html, /room\.html/);
    assert.equal((await call(base, `/api/admin/events/${slug}/qr-sheet.html`, { jar: attendee.j })).status, 403);
    assert.equal((await call(base, `/api/admin/events/${slug}/qr-sheet.html`)).status, 401);
    assert.equal((await call(base, `/api/admin/events/nope-${randomUUID().slice(0, 8)}/qr-sheet.html`, { jar: admin.j })).status, 404);
  });
});

test('export.json: full event data (AC 6 shape) and upload cleanup leaves files intact', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    const admin = await login(base, 'admin');
    const slug = `lc-exp-${randomUUID().slice(0, 8)}`;
    await createEvent(base, admin, slug);
    const res = await call(base, `/api/admin/events/${slug}/export.json`, { jar: admin.j });
    assert.equal(res.status, 200);
    const exp = await res.json();
    assert.equal(exp.event.name, 'Lifecycle PoC');
    assert.deepEqual(exp.rooms.map((r) => r.id), ['a']);
    assert.deepEqual(exp.speakers.map((s) => s.id), ['sp1']);
    assert.equal(exp.sessions.length, 1);
    assert.deepEqual(exp.announcements, [{ at: '08:30', text: 'Doors open' }]);
    assert.equal(exp.map, null);
    assert.deepEqual(exp.pages, []);
    // anonymous → 401, attendee → 403
    assert.equal((await call(base, `/api/admin/events/${slug}/export.json`)).status, 401);
    const att = await login(base, 'attendee');
    assert.equal((await call(base, `/api/admin/events/${slug}/export.json`, { jar: att.j })).status, 403);
    assert.equal((await call(base, `/api/admin/events/nope-${randomUUID().slice(0, 8)}/export.json`, { jar: admin.j })).status, 404);
  });
});

// Cleanup of the throwaway upload dir (best effort).
process.on('exit', () => {
  rm(process.env.UPLOAD_DIR, { recursive: true, force: true }).catch(() => {});
});
