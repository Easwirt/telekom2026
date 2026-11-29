// Registration operations tests (task 18): walk-in registration, manual
// search + status changes, CSV export, session signup with capacity ->
// waitlist -> promotion on cancel, invite codes, per-session check-in with
// auto-created checkpoints and checkpoint capacity monitoring.
// Every test creates its own event and users up front and removes them at
// the end (other test files run in parallel and wipe shared tables).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { resolveTestDbUrl } from './db-url.js';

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

async function devLogin(base, email, jarHandle, role) {
  const res = await call(base, '/api/auth/dev-login', {
    method: 'POST',
    body: { email, ...(role ? { role } : {}) },
    jar: jarHandle,
  });
  assert.equal(res.status, 200, `dev-login for ${email} succeeded`);
  return (await res.json()).user;
}

// Fixture: published event with the given config sessions (also inserted into
// the sessions table) plus admin/staff/attendee users, all cleaned up after.
async function makeFixture({ sessions = [], registration = null } = {}) {
  const id = randomUUID().slice(0, 8);
  const slug = `t18-${id}`;
  const config = {
    event: { name: 'Task 18 Test' },
    sessions: sessions.map((s) => ({ id: s.id, title: s.title ?? `Session ${s.id}`, ...s })),
    ...(registration ? { registration } : {}),
  };
  const { rows: [event] } = await pool.query(
    `insert into events (slug, name, date, status, config)
     values ($1, 'Task 18 Test', '2026-06-01', 'published', $2)
     returning id, slug`,
    [slug, JSON.stringify(config)]
  );
  for (const [ordinal, s] of sessions.entries()) {
    await pool.query(
      `insert into sessions (event_id, id, ordinal, title, "start", "end")
       values ($1, $2, $3, $4, '11:00', '12:00')`,
      [event.id, s.id, ordinal, s.title ?? `Session ${s.id}`]
    );
  }
  const emails = {
    admin: `t18.admin.${id}@example.com`,
    staff: `t18.staff.${id}@example.com`,
    attendee: `t18.att.${id}@example.com`,
    attendee2: `t18.att2.${id}@example.com`,
    attendee3: `t18.att3.${id}@example.com`,
  };
  return {
    id,
    slug,
    event,
    emails,
    async dispose() {
      await pool.query('delete from events where id = $1', [event.id]);
      await pool.query('delete from users where email = any($1)', [Object.values(emails)]);
    },
  };
}

async function openApp(fixtureOptions = {}) {
  const fx = await makeFixture(fixtureOptions);
  const app = createApp({ pool });
  return { fx, app };
}

test('walk-in: staff creates 201 with ticket_code, repeat 200 same code, roles enforced', async () => {
  const { fx, app } = await openApp();
  try {
    await withServer(app, async (base) => {
      const admin = jar();
      await devLogin(base, fx.emails.admin, admin, 'admin');
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      const anon = await call(base, `/api/events/${fx.slug}/registrations/walk-in`, {
        method: 'POST',
        body: { name: 'Nope', email: 'nope@example.com' },
      });
      assert.equal(anon.status, 401, 'walk-in requires a session');

      const forbidden = await call(base, `/api/events/${fx.slug}/registrations/walk-in`, {
        method: 'POST',
        body: { name: 'Nope', email: 'nope@example.com' },
        jar: attendee,
      });
      assert.equal(forbidden.status, 403, 'attendees cannot register walk-ins');

      const walkIn = await call(base, `/api/events/${fx.slug}/registrations/walk-in`, {
        method: 'POST',
        body: { name: 'Walk In', email: 'walkin18@example.com' },
        jar: admin,
      });
      assert.equal(walkIn.status, 201);
      const body = await walkIn.json();
      assert.ok(body.ticket_code, 'walk-in returns a ticket_code');
      assert.equal(body.created, true);
      assert.equal(body.walk_in, true);
      assert.equal(body.email, 'walkin18@example.com');

      const repeat = await call(base, `/api/events/${fx.slug}/registrations/walk-in`, {
        method: 'POST',
        body: { name: 'Walk In', email: 'WALKIN18@example.com' },
        jar: admin,
      });
      assert.equal(repeat.status, 200, 'repeat walk-in is idempotent');
      const repeatBody = await repeat.json();
      assert.equal(repeatBody.ticket_code, body.ticket_code, 'same ticket code handed out');

      const badEmail = await call(base, `/api/events/${fx.slug}/registrations/walk-in`, {
        method: 'POST',
        body: { name: 'X', email: 'not-an-email' },
        jar: admin,
      });
      assert.equal(badEmail.status, 400);
      const noName = await call(base, `/api/events/${fx.slug}/registrations/walk-in`, {
        method: 'POST',
        body: { name: '  ', email: 'x@example.com' },
        jar: admin,
      });
      assert.equal(noName.status, 400);
    });
  } finally {
    await fx.dispose();
  }
});

test('search + status: q matches email/name/ticket, roles enforced, PATCH updates status, CSV header', async () => {
  const { fx, app } = await openApp();
  try {
    await withServer(app, async (base) => {
      const admin = jar();
      await devLogin(base, fx.emails.admin, admin, 'admin');
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      assert.equal(
        (await call(base, `/api/events/${fx.slug}/registrations?q=a`)).status,
        401,
        'search requires a session'
      );
      assert.equal(
        (await call(base, `/api/events/${fx.slug}/registrations?q=a`, { jar: attendee })).status,
        403,
        'attendees cannot search registrations'
      );

      const walkIn = await call(base, `/api/events/${fx.slug}/registrations/walk-in`, {
        method: 'POST',
        body: { name: 'Nora Query', email: 'nora18@example.com' },
        jar: admin,
      });
      const { ticket_code: code } = await walkIn.json();

      const byEmail = await call(base, `/api/events/${fx.slug}/registrations?q=nora18`, { jar: admin });
      assert.equal(byEmail.status, 200);
      const byEmailRows = await byEmail.json();
      assert.equal(byEmailRows.length, 1);
      assert.equal(byEmailRows[0].email, 'nora18@example.com');

      const byName = await call(base, `/api/events/${fx.slug}/registrations?q=nora`, { jar: admin });
      assert.equal((await byName.json()).length, 1, 'search matches by name');

      const byTicket = await call(base, `/api/events/${fx.slug}/registrations?q=${code.slice(0, 6)}`, { jar: admin });
      assert.equal((await byTicket.json()).length, 1, 'search matches by ticket code');

      // PATCH status checked_in / invalid status
      const registrationId = byEmailRows[0].id;
      const patched = await call(base, `/api/events/${fx.slug}/registrations/${registrationId}`, {
        method: 'PATCH',
        body: { status: 'checked_in' },
        jar: admin,
      });
      assert.equal(patched.status, 200);
      assert.equal((await patched.json()).status, 'checked_in');

      const attendeePatch = await call(base, `/api/events/${fx.slug}/registrations/${registrationId}`, {
        method: 'PATCH',
        body: { status: 'cancelled' },
        jar: attendee,
      });
      assert.equal(attendeePatch.status, 403);

      const badStatus = await call(base, `/api/events/${fx.slug}/registrations/${registrationId}`, {
        method: 'PATCH',
        body: { status: 'vip' },
        jar: admin,
      });
      assert.equal(badStatus.status, 400);

      const searchAfter = await call(base, `/api/events/${fx.slug}/registrations?q=nora`, { jar: admin });
      assert.equal((await searchAfter.json())[0].status, 'checked_in', 'status change is visible in search');

      // CSV export: header row + the walk-in row, staff/admin only.
      const anonCsv = await call(base, `/api/events/${fx.slug}/registrations.csv`);
      assert.equal(anonCsv.status, 401);
      const attCsv = await call(base, `/api/events/${fx.slug}/registrations.csv`, { jar: attendee });
      assert.equal(attCsv.status, 403);

      const csv = await call(base, `/api/events/${fx.slug}/registrations.csv`, { jar: admin });
      assert.equal(csv.status, 200);
      assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
      const text = await csv.text();
      const lines = text.trim().split(/\r?\n/);
      assert.equal(lines[0], 'ticket_code,name,email,status,walk_in,registered_at');
      assert.ok(lines[1].includes('nora18@example.com'), 'CSV contains the registration');
      assert.ok(lines[1].includes(code), 'CSV contains the ticket code');
      assert.ok(lines[1].includes('checked_in'));
    });
  } finally {
    await fx.dispose();
  }
});

test('capacity 1 -> second user waitlisted -> promoted on cancel; overview counts', async () => {
  const { fx, app } = await openApp({
    sessions: [{ id: 'w1', title: 'Capacity Workshop', access: 'optional', capacity: 1 }],
  });
  try {
    await withServer(app, async (base) => {
      const admin = jar();
      await devLogin(base, fx.emails.admin, admin, 'admin');
      const a1 = jar();
      await devLogin(base, fx.emails.attendee, a1, 'attendee');
      const a2 = jar();
      await devLogin(base, fx.emails.attendee2, a2, 'attendee');
      const a3 = jar();
      await devLogin(base, fx.emails.attendee3, a3, 'attendee');

      assert.equal(
        (await call(base, `/api/events/${fx.slug}/my-signups`)).status,
        401,
        'my-signups requires a session'
      );

      const signup = (j) => call(base, `/api/events/${fx.slug}/sessions/w1/signup`, { method: 'POST', jar: j });
      const mine = (j) => call(base, `/api/events/${fx.slug}/my-signups`, { jar: j });

      const first = await signup(a1);
      assert.equal(first.status, 201);
      assert.equal((await first.json()).status, 'confirmed');

      const second = await signup(a2);
      assert.equal(second.status, 201);
      const secondBody = await second.json();
      assert.equal(secondBody.status, 'waitlist', 'capacity 1 is full -> waitlist');
      assert.equal(secondBody.waitlist, true);

      const third = await signup(a3);
      assert.equal((await third.json()).status, 'waitlist');

      const mine2 = await mine(a2);
      const mine2Body = await mine2.json();
      const w1for2 = mine2Body.sessions.find((s) => s.id === 'w1');
      assert.equal(w1for2.my.status, 'waitlist');
      assert.equal(w1for2.my.position, 1, 'first in line');
      const w1for3 = (await (await mine(a3)).json()).sessions.find((s) => s.id === 'w1');
      assert.equal(w1for3.my.position, 2);

      const repeat = await signup(a2);
      assert.equal(repeat.status, 200, 'repeat signup is idempotent');
      assert.equal((await repeat.json()).status, 'waitlist');

      // Staff overview shows the counts.
      const overview = await call(base, `/api/events/${fx.slug}/sessions/signups`, { jar: admin });
      assert.equal(overview.status, 200);
      const overviewRow = (await overview.json()).find((s) => s.id === 'w1');
      assert.equal(overviewRow.capacity, 1);
      assert.equal(overviewRow.confirmed, 1);
      assert.equal(overviewRow.waitlist, 2);
      assert.equal(overviewRow.access, 'optional');

      // Cancel frees the seat; the first waitlisted user is promoted.
      const cancel = await call(base, `/api/events/${fx.slug}/sessions/w1/signup`, { method: 'DELETE', jar: a1 });
      assert.equal(cancel.status, 200);
      const cancelBody = await cancel.json();
      assert.equal(cancelBody.status, 'cancelled');
      assert.equal(cancelBody.promoted, true, 'first waitlisted user was promoted');

      const w1for2After = (await (await mine(a2)).json()).sessions.find((s) => s.id === 'w1');
      assert.equal(w1for2After.my.status, 'confirmed', 'waitlisted user moved up to confirmed');
      const w1for3After = (await (await mine(a3)).json()).sessions.find((s) => s.id === 'w1');
      assert.equal(w1for3After.my.status, 'waitlist');
      assert.equal(w1for3After.my.position, 1, 'queue moved up');

      // The cancelled user can sign up again — the seat is taken, so waitlist.
      // The row already exists, so this is a re-activation (200, not 201).
      const again = await signup(a1);
      assert.equal(again.status, 200);
      assert.equal((await again.json()).status, 'waitlist');

      const cancelNotSignedUp = await call(base, `/api/events/${fx.slug}/sessions/w1/signup`, {
        method: 'DELETE',
        jar: admin,
      });
      assert.equal(cancelNotSignedUp.status, 404);

      const attendeeOverview = await call(base, `/api/events/${fx.slug}/sessions/signups`, { jar: a1 });
      assert.equal(attendeeOverview.status, 403, 'overview is staff/admin only');
    });
  } finally {
    await fx.dispose();
  }
});

test('invite code gates invite-only sessions; open sessions need no signup; requireName enforced', async () => {
  const fx = await makeFixture({
    sessions: [{ id: 'vip', title: 'VIP Roundtable', access: 'invite' }, { id: 'keynote' }],
    registration: { requireName: true, inviteOnlyCodes: ['GOLD-2026'] },
  });
  try {
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, fx.emails.admin, admin, 'admin');
      const a1 = jar();
      const user1 = await devLogin(base, fx.emails.attendee, a1, 'attendee');
      const a2 = jar();
      await devLogin(base, fx.emails.attendee2, a2, 'attendee');

      const signup = (j, body) =>
        call(base, `/api/events/${fx.slug}/sessions/vip/signup`, { method: 'POST', jar: j, body });

      // Open sessions (no access in config) need no signup.
      const openAttempt = await call(base, `/api/events/${fx.slug}/sessions/keynote/signup`, {
        method: 'POST',
        jar: a1,
      });
      assert.equal(openAttempt.status, 409, 'open sessions reject signup');

      // requireName is checked before anything else.
      const noName = await signup(a1, { inviteCode: 'gold-2026' });
      assert.equal(noName.status, 400);
      assert.equal((await noName.json()).error, 'name_required');

      const anon = await call(base, `/api/events/${fx.slug}/sessions/vip/signup`, { method: 'POST' });
      assert.equal(anon.status, 401);

      // Invite code required (case-insensitive against config codes).
      const user2 = await devLogin(base, fx.emails.attendee2, a2, 'attendee');
      assert.equal(user2.name, '', 'fixture user has no name yet');

      const noCode = await signup(a2, {});
      assert.equal(noCode.status, 403);
      const wrongCode = await signup(a2, { inviteCode: 'silver' });
      assert.equal(wrongCode.status, 403);

      await pool.query('update users set name = $2 where id = $1', [user2.id, 'With Name']);
      const goodCode = await signup(a2, { inviteCode: 'gold-2026' });
      assert.equal(goodCode.status, 201);
      assert.equal((await goodCode.json()).status, 'confirmed');

      const signups = await call(base, `/api/events/${fx.slug}/sessions/vip/signups`, { jar: admin });
      assert.equal(signups.status, 200);
      const signupsBody = await signups.json();
      assert.equal(signupsBody.counts.confirmed, 1);
      assert.equal(signupsBody.capacity, null, 'no capacity configured');
      assert.equal(signupsBody.signups[0].email, fx.emails.attendee2);

      const attendeeSignups = await call(base, `/api/events/${fx.slug}/sessions/vip/signups`, { jar: a2 });
      assert.equal(attendeeSignups.status, 403, 'per-session signups list is staff/admin only');
    });
  } finally {
    await fx.dispose();
  }
});

test('session check-in: auto-created checkpoint, duplicate flagged, checkpoint capacity monitor', async () => {
  const fx = await makeFixture({
    sessions: [{ id: 'w1', title: 'AI Workshop', access: 'optional', capacity: 20 }],
  });
  try {
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, fx.emails.admin, admin, 'admin');
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      const reg = await call(base, `/api/events/${fx.slug}/register`, { method: 'POST', jar: attendee });
      const { ticket_code: code } = await reg.json();

      assert.equal(
        (await call(base, `/api/events/${fx.slug}/checkins/session`, {
          method: 'POST',
          body: { ticket_code: code, session_id: 'w1' },
        })).status,
        401
      );
      assert.equal(
        (await call(base, `/api/events/${fx.slug}/checkins/session`, {
          method: 'POST',
          body: { ticket_code: code, session_id: 'w1' },
          jar: attendee,
        })).status,
        403
      );

      const unknownSession = await call(base, `/api/events/${fx.slug}/checkins/session`, {
        method: 'POST',
        body: { ticket_code: code, session_id: 'nope' },
        jar: admin,
      });
      assert.equal(unknownSession.status, 404);
      assert.equal((await unknownSession.json()).error, 'unknown_session');

      const unknownTicket = await call(base, `/api/events/${fx.slug}/checkins/session`, {
        method: 'POST',
        body: { ticket_code: 'not-a-code', session_id: 'w1' },
        jar: admin,
      });
      assert.equal(unknownTicket.status, 404);

      const scan = await call(base, `/api/events/${fx.slug}/checkins/session`, {
        method: 'POST',
        body: { ticket_code: code, session_id: 'w1' },
        jar: admin,
      });
      assert.equal(scan.status, 200);
      const scanBody = await scan.json();
      assert.equal(scanBody.ok, true);
      assert.equal(scanBody.count, 1);
      assert.equal(scanBody.session.id, 'w1');
      assert.ok(scanBody.checkpoint.id, 'auto-created checkpoint id returned');

      const replay = await call(base, `/api/events/${fx.slug}/checkins/session`, {
        method: 'POST',
        body: { ticket_code: code, session_id: 'w1' },
        jar: admin,
      });
      assert.equal(replay.status, 200);
      assert.equal((await replay.json()).duplicate, true, 'duplicate session check-in is flagged');

      // The auto-created checkpoint is named after the session and identity-tagged.
      const capacity = await call(base, `/api/events/${fx.slug}/checkpoints/capacity`, { jar: admin });
      assert.equal(capacity.status, 200);
      const capacityRows = await capacity.json();
      const sessionCp = capacityRows.find((c) => c.kind === 'session:w1');
      assert.ok(sessionCp, 'session checkpoint appears in capacity monitor');
      assert.equal(sessionCp.name, 'AI Workshop');
      assert.equal(sessionCp.count, 1);
      assert.equal(sessionCp.capacity, null, 'checkpoint capacity is null unless configured');
      assert.ok(capacityRows.some((c) => c.kind === 'entrance'), 'Entrance is listed too');

      assert.equal(
        (await call(base, `/api/events/${fx.slug}/checkpoints/capacity`, { jar: attendee })).status,
        403,
        'capacity monitor is staff/admin only'
      );

      // Entrance check-in flips the registration status (story 94).
      const checkpoints = await (await call(base, `/api/events/${fx.slug}/checkpoints`, { jar: admin })).json();
      const entrance = checkpoints.find((c) => c.kind === 'entrance');
      await call(base, `/api/events/${fx.slug}/checkins`, {
        method: 'POST',
        body: { ticket_code: code, checkpoint_id: entrance.id },
        jar: admin,
      });
      const search = await call(base, `/api/events/${fx.slug}/registrations?q=${fx.emails.attendee}`, { jar: admin });
      const rows = await search.json();
      assert.equal(rows[0].status, 'checked_in', 'entrance check-in updates registration status');
    });
  } finally {
    await fx.dispose();
  }
});

test('my-signups shape: sessions with access/capacity and my status', async () => {
  const fx = await makeFixture({
    sessions: [
      { id: 'opt', title: 'Optional Workshop', access: 'optional', capacity: 2 },
      { id: 'open', title: 'Main program' },
    ],
  });
  try {
    await withServer(createApp({ pool }), async (base) => {
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      await call(base, `/api/events/${fx.slug}/sessions/opt/signup`, { method: 'POST', jar: attendee });
      const res = await call(base, `/api/events/${fx.slug}/my-signups`, { jar: attendee });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body.registration, { requireName: false, requireEmail: false });

      const opt = body.sessions.find((s) => s.id === 'opt');
      assert.equal(opt.access, 'optional');
      assert.equal(opt.capacity, 2);
      assert.equal(opt.my.status, 'confirmed');
      assert.equal(opt.confirmed, 1);

      const open = body.sessions.find((s) => s.id === 'open');
      assert.equal(open.access, 'open', 'sessions default to open');
      assert.equal(open.my, null);
    });
  } finally {
    await fx.dispose();
  }
});
