// Editor tests (task 31): form-editor endpoints (basics, entrance,
// registration, announcements, people), event templates (list + create from
// template) and the AI edit assistant (draft-only /edit, validating /apply,
// metering + 503 without a key). LLM calls run against a local fake
// OpenAI-compatible server, like server/test/ai-studio.test.js.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

const realFetch = globalThis.fetch;
const envSnapshot = { ...process.env };
after(async () => {
  globalThis.fetch = realFetch;
  process.env = envSnapshot;
});

const pool = createPool();
await runMigrations(pool);
await pool.query('delete from ai_usage');

const rand = randomUUID().slice(0, 8);
const ADMIN = `admin-${rand}@editor.test`;
const STAFF = `staff-${rand}@editor.test`;
const ATT = `att-${rand}@editor.test`;

// Seed event (same shape as public/event.js): used for editor writes + AI.
const slug = `edit-${rand}`;
await pool.query(
  `insert into events (slug, name, date, status, config) values ($1, $2, $3, 'draft', $4)`,
  [
    slug,
    'Editor Test Event',
    '2027-05-12',
    JSON.stringify({
      event: {
        name: 'Editor Test Event',
        date: '2027-05-12',
        tagline: 'Before',
        venue: { name: 'Old Hall', address: 'Old Street 1' },
        attendees: 100,
        wifi: { ssid: 'OLD', password: 'old-pw' },
        languages: ['en'],
      },
      entrance: { x: 50, y: 50, label: 'Old entrance' },
      registration: { requireName: false, requireEmail: false, inviteOnlyCodes: [] },
    }),
  ]
);
await pool.query(
  `insert into rooms (event_id, id, ordinal, name, capacity)
   select id, 'r1', 0, 'Room One', 50 from events where slug = $1`,
  [slug]
);
await pool.query(
  `insert into sessions (event_id, id, ordinal, title, "start", "end", room)
   select id, 's1', 0, 'Keynote', '09:00', '10:00', 'r1' from events where slug = $1`,
  [slug]
);

// ---- fake OpenAI-compatible LLM ---------------------------------------------

let llmCalls = 0;
const fake = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    llmCalls += 1;
    const reply = (content) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      }));
    };
    if (raw.includes('You edit event configs')) {
      if (raw.includes('op_reply')) {
        return reply(JSON.stringify({
          summary: 'Move the keynote and rename room one.',
          ops: [
            { op: 'update', entity: 'session', id: 's1', fields: { start: '10:00', end: '11:00' } },
            { op: 'update', entity: 'room', id: 'r1', fields: { name: 'Renamed Room' } },
          ],
        }));
      }
      if (raw.includes('bad_ops')) {
        // Malformed shapes must fail normalization -> 502, DB untouched.
        return reply(JSON.stringify({ summary: 'nonsense', ops: [{ op: 'explode' }] }));
      }
      if (raw.includes('no_ops_array')) {
        return reply(JSON.stringify({ summary: 'nonsense', ops: 'nope' }));
      }
      return reply(JSON.stringify({ summary: 'nothing to do', ops: [] }));
    }
    if (raw.includes('You design events for Evvy')) {
      return reply(JSON.stringify({
        summary: 'A meetup fits an evening event.',
        templateId: 'meetup',
        event: {
          name: 'AI Draft Meetup',
          slug: 'ai-draft-meetup',
          date: '2027-06-01',
          tagline: 'Evening of talks',
          venueName: 'Draft Hall',
          venueAddress: 'Draft Street 2',
          attendees: 70,
        },
      }));
    }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no prompt match' }));
  });
});
await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
const fakeLlmUrl = `http://127.0.0.1:${fake.address().port}`;

beforeEach(() => {
  globalThis.fetch = realFetch;
  process.env.LLM_BASE_URL = fakeLlmUrl;
  process.env.LLM_API_KEY = 'test-key';
  process.env.LLM_MODEL = 'fake-model';
  llmCalls = 0;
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

const admin = jar();
const staff = jar();
const att = jar();

test('editor: roles enforced (401 anon, 403 attendee, staff allowed on nothing)', async () => {
  await withServer(createApp({ pool }), async (base) => {
    await devLogin(base, ADMIN, 'admin', admin);
    await devLogin(base, STAFF, 'staff', staff);
    await devLogin(base, ATT, 'attendee', att);

    const anon = await call(base, `/api/admin/events/${slug}/registration`, { method: 'PUT', body: { requireName: true } });
    assert.equal(anon.status, 401);

    const denied = await call(base, `/api/admin/events/${slug}/registration`, { method: 'PUT', body: { requireName: true }, jar: att });
    assert.equal(denied.status, 403);

    // Editor endpoints are admin-only (builder contract), staff included.
    const staffDenied = await call(base, `/api/admin/events/${slug}/basics`, { method: 'PUT', body: { tagline: 'x' }, jar: staff });
    assert.equal(staffDenied.status, 403);

    const tplAnon = await call(base, '/api/admin/templates');
    assert.equal(tplAnon.status, 401);
    const tplDenied = await call(base, '/api/admin/templates', { jar: att });
    assert.equal(tplDenied.status, 403);
  });
});

test('templates: list has at least 5 with counts', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const res = await call(base, '/api/admin/templates', { jar: admin });
    assert.equal(res.status, 200);
    const templates = await res.json();
    assert.ok(Array.isArray(templates));
    assert.ok(templates.length >= 5, 'at least 5 templates');
    const ids = new Set(templates.map((t) => t.id));
    for (const want of ['conference', 'meetup', 'workshop', 'hackathon', 'blank']) {
      assert.ok(ids.has(want), `template ${want} present`);
    }
    for (const t of templates) {
      assert.equal(typeof t.name, 'string');
      assert.equal(typeof t.description, 'string');
      assert.ok(Number.isInteger(t.counts.sessions));
      assert.ok(Number.isInteger(t.counts.rooms));
      assert.ok(Number.isInteger(t.counts.speakers));
    }
  });
});

test('from-template: meetup returns 201 and the event shows up in the admin list', async () => {
  const meetupSlug = `meetup-${rand}`;
  try {
    await withServer(createApp({ pool }), async (base) => {
      const res = await call(base, '/api/admin/events/from-template', {
        method: 'POST',
        body: { templateId: 'meetup', name: 'Meetup from template', slug: meetupSlug, date: '2027-07-01' },
        jar: admin,
      });
      assert.equal(res.status, 201);
      const data = await res.json();
      assert.equal(data.event.slug, meetupSlug);
      assert.equal(data.event.status, 'draft');

      const list = await (await call(base, '/api/admin/events', { jar: admin })).json();
      assert.ok(list.some((e) => e.slug === meetupSlug), 'created event listed');

      // The template content landed: a room and sessions exist, name/date set.
      const config = await (await call(base, `/api/events/${meetupSlug}/config`, { jar: admin })).json();
      assert.equal(config.event.name, 'Meetup from template');
      assert.equal(config.event.date, '2027-07-01');
      assert.ok(config.rooms.length >= 1);
      assert.ok(config.sessions.length >= 1);

      // validation + clashes
      const badSlug = await call(base, '/api/admin/events/from-template', {
        method: 'POST', body: { templateId: 'meetup', name: 'x', slug: 'Bad_Slug' }, jar: admin,
      });
      assert.equal(badSlug.status, 400);
      const badTpl = await call(base, '/api/admin/events/from-template', {
        method: 'POST', body: { templateId: 'nope', name: 'x', slug: `x-${rand}` }, jar: admin,
      });
      assert.equal(badTpl.status, 400);
      const dup = await call(base, '/api/admin/events/from-template', {
        method: 'POST', body: { templateId: 'blank', name: 'dup', slug: meetupSlug }, jar: admin,
      });
      assert.equal(dup.status, 409);

      // overrides go through the basics validator
      const badOverride = await call(base, '/api/admin/events/from-template', {
        method: 'POST',
        body: { templateId: 'blank', name: 'ov', slug: `ov-${rand}`, overrides: { attendees: -5 } },
        jar: admin,
      });
      assert.equal(badOverride.status, 400);
    });
  } finally {
    await pool.query('delete from events where slug = $1', [meetupSlug]);
  }
});

test('basics/entrance/registration: 200 writes land in config, export round-trips', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const basics = await call(base, `/api/admin/events/${slug}/basics`, {
      method: 'PUT',
      body: {
        tagline: 'After', venueName: 'New Hall', venueAddress: 'New Street 9',
        attendees: 250, wifiSsid: 'NEW', wifiPassword: 'new-pw', helpdesk: '+421 900 000',
      },
      jar: admin,
    });
    assert.equal(basics.status, 200);

    const entrance = await call(base, `/api/admin/events/${slug}/entrance`, {
      method: 'PUT', body: { x: 10, y: 20, label: 'North door' }, jar: admin,
    });
    assert.equal(entrance.status, 200);

    const registration = await call(base, `/api/admin/events/${slug}/registration`, {
      method: 'PUT', body: { requireName: true, requireEmail: true, inviteOnlyCodes: ['VIP-1', 'VIP-2'] }, jar: admin,
    });
    assert.equal(registration.status, 200);

    // visible through the public config
    const config = await (await call(base, `/api/events/${slug}/config`, { jar: admin })).json();
    assert.equal(config.event.tagline, 'After');
    assert.equal(config.event.venue.name, 'New Hall');
    assert.equal(config.event.attendees, 250);
    assert.equal(config.event.wifi.ssid, 'NEW');
    assert.equal(config.event.helpdesk, '+421 900 000');
    assert.deepEqual(config.entrance, { x: 10, y: 20, label: 'North door' });
    assert.deepEqual(config.registration, { requireName: true, requireEmail: true, inviteOnlyCodes: ['VIP-1', 'VIP-2'] });

    // export.json round trip
    const exported = await (await call(base, `/api/admin/events/${slug}/export.json`, { jar: admin })).json();
    assert.equal(exported.event.wifi.ssid, 'NEW');
    assert.deepEqual(exported.registration.inviteOnlyCodes, ['VIP-1', 'VIP-2']);

    // 400s: bad timezone, bad attendees, bad codes, empty entrance
    const badTz = await call(base, `/api/admin/events/${slug}/basics`, { method: 'PUT', body: { timezone: 'Mars/Olympus' }, jar: admin });
    assert.equal(badTz.status, 400);
    const badAtt = await call(base, `/api/admin/events/${slug}/basics`, { method: 'PUT', body: { attendees: -1 }, jar: admin });
    assert.equal(badAtt.status, 400);
    const badCodes = await call(base, `/api/admin/events/${slug}/registration`, { method: 'PUT', body: { inviteOnlyCodes: [''] }, jar: admin });
    assert.equal(badCodes.status, 400);
    const badReg = await call(base, `/api/admin/events/${slug}/registration`, { method: 'PUT', body: { requireName: 'yes' }, jar: admin });
    assert.equal(badReg.status, 400);
    const badEntrance = await call(base, `/api/admin/events/${slug}/entrance`, { method: 'PUT', body: { x: 200 }, jar: admin });
    assert.equal(badEntrance.status, 400);
    const empty = await call(base, `/api/admin/events/${slug}/registration`, { method: 'PUT', body: {}, jar: admin });
    assert.equal(empty.status, 400);

    // unknown event 404
    const missing = await call(base, '/api/admin/events/nope/basics', { method: 'PUT', body: { tagline: 'x' }, jar: admin });
    assert.equal(missing.status, 404);
  });
});

test('announcements + people: full CRUD with 400/404 paths', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const add = await call(base, `/api/admin/events/${slug}/announcements`, {
      method: 'POST', body: { at: '08:00', text: 'Doors open' }, jar: admin,
    });
    assert.equal(add.status, 201);
    const a1 = await add.json();

    const add2 = await call(base, `/api/admin/events/${slug}/announcements`, {
      method: 'POST', body: { text: 'Lunch soon' }, jar: admin,
    });
    assert.equal(add2.status, 201);
    const a2 = await add2.json();
    assert.ok(a2.ordinal > a1.ordinal);

    const upd = await call(base, `/api/admin/events/${slug}/announcements/${a1.ordinal}`, {
      method: 'PUT', body: { at: '08:30' }, jar: admin,
    });
    assert.equal(upd.status, 200);
    assert.equal((await upd.json()).at, '08:30');

    const badAt = await call(base, `/api/admin/events/${slug}/announcements`, {
      method: 'POST', body: { at: '25:99', text: 'x' }, jar: admin,
    });
    assert.equal(badAt.status, 400);
    const noText = await call(base, `/api/admin/events/${slug}/announcements`, {
      method: 'POST', body: { at: '08:00' }, jar: admin,
    });
    assert.equal(noText.status, 400);

    const list = await (await call(base, `/api/admin/events/${slug}/announcements`, { jar: admin })).json();
    assert.equal(list.length, 2);

    const del = await call(base, `/api/admin/events/${slug}/announcements/${a2.ordinal}`, { method: 'DELETE', jar: admin });
    assert.equal(del.status, 200);
    const gone = await call(base, `/api/admin/events/${slug}/announcements/${a2.ordinal}`, { method: 'DELETE', jar: admin });
    assert.equal(gone.status, 404);

    // people
    const person = await call(base, `/api/admin/events/${slug}/people`, {
      method: 'POST', body: { name: 'Lena K.', from: 'Germany', role: 'Cloud architect', tags: ['cloud'], langs: ['de', 'en'] },
      jar: admin,
    });
    assert.equal(person.status, 201);
    const p1 = await person.json();

    const badLang = await call(base, `/api/admin/events/${slug}/people`, {
      method: 'POST', body: { name: 'X', langs: ['xx'] }, jar: admin,
    });
    assert.equal(badLang.status, 400);
    const noName = await call(base, `/api/admin/events/${slug}/people`, {
      method: 'POST', body: { from: 'Nowhere' }, jar: admin,
    });
    assert.equal(noName.status, 400);

    const updPerson = await call(base, `/api/admin/events/${slug}/people/${p1.ordinal}`, {
      method: 'PUT', body: { role: 'Security lead' }, jar: admin,
    });
    assert.equal(updPerson.status, 200);
    assert.equal((await updPerson.json()).role, 'Security lead');

    const delPerson = await call(base, `/api/admin/events/${slug}/people/${p1.ordinal}`, { method: 'DELETE', jar: admin });
    assert.equal(delPerson.status, 200);

    // announcements + people mirrored into the raw config (round trip)
    const exported = await (await call(base, `/api/admin/events/${slug}/export.json`, { jar: admin })).json();
    assert.equal(exported.announcements[0].at, '08:30');
    assert.ok(!exported.announcements.some((a) => a.ordinal !== undefined), 'ordinal is not part of the export shape');
  });
});

test('ai/edit: returns {summary, ops} as a draft and persists nothing', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const res = await call(base, '/api/admin/ai/edit', {
      method: 'POST', body: { eventSlug: slug, instruction: 'op_reply' }, jar: admin,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.summary, 'Move the keynote and rename room one.');
    assert.equal(data.ops.length, 2);
    assert.deepEqual(data.ops[0], { op: 'update', entity: 'session', id: 's1', fields: { start: '10:00', end: '11:00' } });
    assert.equal(llmCalls, 1, 'one LLM call');

    // DB unchanged
    const { rows: [session] } = await pool.query(
      `select "start", "end" from sessions where event_id = (select id from events where slug = $1) and id = 's1'`,
      [slug]
    );
    assert.equal(session.start, '09:00');
    const { rows: [room] } = await pool.query(
      `select name from rooms where event_id = (select id from events where slug = $1) and id = 'r1'`,
      [slug]
    );
    assert.equal(room.name, 'Room One');

    // malformed LLM output -> 502
    const bad = await call(base, '/api/admin/ai/edit', {
      method: 'POST', body: { eventSlug: slug, instruction: 'bad_ops' }, jar: admin,
    });
    assert.equal(bad.status, 502);
    const noArr = await call(base, '/api/admin/ai/edit', {
      method: 'POST', body: { eventSlug: slug, instruction: 'no_ops_array' }, jar: admin,
    });
    assert.equal(noArr.status, 502);

    // validation
    const blank = await call(base, '/api/admin/ai/edit', { method: 'POST', body: { eventSlug: slug, instruction: '  ' }, jar: admin });
    assert.equal(blank.status, 400);
    const missing = await call(base, '/api/admin/ai/edit', { method: 'POST', body: { eventSlug: 'nope', instruction: 'x' }, jar: admin });
    assert.equal(missing.status, 404);
    const denied = await call(base, '/api/admin/ai/edit', { method: 'POST', body: { eventSlug: slug, instruction: 'x' }, jar: att });
    assert.equal(denied.status, 403);
  });
});

test('ai/edit/apply: valid ops applied in one transaction, invalid reported', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const res = await call(base, '/api/admin/ai/edit/apply', {
      method: 'POST',
      jar: admin,
      body: {
        eventSlug: slug,
        ops: [
          { op: 'update', entity: 'session', id: 's1', fields: { start: '10:00', end: '11:00' } }, // valid
          { op: 'update', entity: 'session', id: 's1', fields: { start: 'not-a-time' } },          // bad time -> reported
          { op: 'update', entity: 'session', id: 'ghost', fields: { title: 'x' } },                // not found -> reported
          { op: 'update', entity: 'room', id: 'r1', fields: { name: 'Renamed' } },                 // valid
          { op: 'settings', entity: 'settings', fields: { tagline: 'From AI', attendees: 300 } },  // valid
        ],
      },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.applied.map((a) => a.index), [0, 3, 4]);
    assert.deepEqual(data.failed.map((f) => f.index), [1, 2]);
    assert.equal(data.failed[0].error, 'invalid_start');
    assert.equal(data.failed[1].error, 'not_found');

    const { rows: [session] } = await pool.query(
      `select "start", "end" from sessions where event_id = (select id from events where slug = $1) and id = 's1'`,
      [slug]
    );
    assert.equal(session.start, '10:00');
    assert.equal(session.end, '11:00');
    const { rows: [ev] } = await pool.query('select name, config from events where slug = $1', [slug]);
    assert.equal(ev.name, 'Editor Test Event');
    assert.equal(ev.config.event.tagline, 'From AI');
    assert.equal(ev.config.event.attendees, 300);

    // raw config mirrors the tables (round trip)
    const exported = await (await call(base, `/api/admin/events/${slug}/export.json`, { jar: admin })).json();
    assert.equal(exported.sessions.find((s) => s.id === 's1').start, '10:00');
    assert.equal(exported.rooms.find((r) => r.id === 'r1').name, 'Renamed');

    // invalid ops payload -> 400
    const badBody = await call(base, '/api/admin/ai/edit/apply', {
      method: 'POST', body: { eventSlug: slug, ops: 'nope' }, jar: admin,
    });
    assert.equal(badBody.status, 400);

    // add + delete via ops
    const addDel = await call(base, '/api/admin/ai/edit/apply', {
      method: 'POST',
      jar: admin,
      body: {
        eventSlug: slug,
        ops: [
          { op: 'add', entity: 'session', fields: { title: 'Coffee break', start: '11:15', end: '11:30', room: 'r1' } },
          { op: 'delete', entity: 'session', id: 'coffeebreak' },
        ],
      },
    });
    assert.equal(addDel.status, 200);
    const addDelData = await addDel.json();
    assert.equal(addDelData.failed.length, 0);
    assert.equal(addDelData.applied.length, 2, 'add then delete both applied');
    const { rowCount } = await pool.query(
      `select 1 from sessions where event_id = (select id from events where slug = $1) and title = 'Coffee break'`,
      [slug]
    );
    assert.equal(rowCount, 0, 'session deleted again');
  });
});

test('ai/edit without a key -> 503 ai_unavailable, draft-event too', async () => {
  const realKey = process.env.LLM_API_KEY;
  delete process.env.LLM_API_KEY;
  try {
    await withServer(createApp({ pool }), async (base) => {
      const before = await pool.query('select count(*)::int as n from ai_usage');
      const res = await call(base, '/api/admin/ai/edit', {
        method: 'POST', body: { eventSlug: slug, instruction: 'x' }, jar: admin,
      });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error, 'ai_unavailable');
      const draft = await call(base, '/api/admin/ai/draft-event', {
        method: 'POST', body: { description: 'A small meetup' }, jar: admin,
      });
      assert.equal(draft.status, 503);
      assert.equal((await draft.json()).error, 'ai_unavailable');
      const after = await pool.query('select count(*)::int as n from ai_usage');
      assert.equal(after.rows[0].n, before.rows[0].n, 'nothing metered when not configured');
    });
  } finally {
    process.env.LLM_API_KEY = realKey;
  }
});

test('ai/draft-event: returns a template + basics draft, persists nothing', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const res = await call(base, '/api/admin/ai/draft-event', {
      method: 'POST', body: { description: 'An evening meetup for developers' }, jar: admin,
    });
    assert.equal(res.status, 200);
    const { draft } = await res.json();
    assert.equal(draft.templateId, 'meetup');
    assert.equal(draft.event.name, 'AI Draft Meetup');
    assert.equal(draft.event.slug, 'ai-draft-meetup');
    assert.equal(draft.event.date, '2027-06-01');
    const { rowCount } = await pool.query('select 1 from events where slug = $1', ['ai-draft-meetup']);
    assert.equal(rowCount, 0, 'draft persisted nothing');
    const blank = await call(base, '/api/admin/ai/draft-event', { method: 'POST', body: { description: ' ' }, jar: admin });
    assert.equal(blank.status, 400);
  });
});

test('ai metering records editor features and caps apply (429)', async () => {
  await withServer(createApp({ pool }), async (base) => {
    await call(base, '/api/admin/ai/edit', { method: 'POST', body: { eventSlug: slug, instruction: 'op_reply' }, jar: admin });
    const { rows } = await pool.query(
      `select feature, model, ok from ai_usage where user_id = (select id from users where email = $1) and feature like 'editor%' order by created_at desc limit 1`,
      [ADMIN]
    );
    assert.equal(rows[0].feature, 'editor_ai_edit');
    assert.equal(rows[0].model, 'fake-model');
    assert.equal(rows[0].ok, true);

    await pool.query(`update ai_limits set per_user_daily = 1, daily_calls = 1000 where scope = 'global'`);
    try {
      const capped = await call(base, '/api/admin/ai/edit', {
        method: 'POST', body: { eventSlug: slug, instruction: 'op_reply' }, jar: admin,
      });
      assert.equal(capped.status, 429);
      assert.equal((await capped.json()).error, 'ai_limit_reached');
    } finally {
      await pool.query(`update ai_limits set per_user_daily = 30, daily_calls = 500 where scope = 'global'`);
    }
  });
});

test('static editor assets are served', async () => {
  await withServer(createApp({ pool }), async (base) => {
    for (const page of ['/admin.html', '/js/admin.js', '/organizer.html', '/js/organizer.js', '/js/i18n/editor.js']) {
      const res = await fetch(`${base}${page}`);
      assert.equal(res.status, 200, `${page} served`);
    }
  });
});

after(async () => {
  fake.closeAllConnections?.();
  await new Promise((resolve) => fake.close(resolve));
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, STAFF, ATT]]);
  await pool.query('delete from ai_usage');
  await pool.end();
});
