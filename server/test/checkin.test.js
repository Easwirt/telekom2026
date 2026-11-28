// Check-in API tests (task 05): registration + QR ticket, checkpoints,
// staff check-ins with duplicates, and per-checkpoint summary counts.
// Other test files run in parallel and wipe users/events, so every test
// creates its own event and users up front and removes them at the end.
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

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function fakeMailer() {
  const outbox = [];
  return {
    outbox,
    async sendMail(mail) {
      outbox.push(mail);
      return { accepted: [mail.to], rejected: [] };
    },
  };
}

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

// Per-test fixtures: a dedicated published event plus admin/staff/attendee
// users with unique emails, all cleaned up in the returned disposer.
async function makeFixture() {
  const id = randomUUID().slice(0, 8);
  const slug = `t05-${id}`;
  const { rows: [event] } = await pool.query(
    `insert into events (slug, name, date, status) values ($1, 'Task 05 Test', '2026-06-01', 'published')
     returning id, slug, name`,
    [slug]
  );
  const emails = {
    admin: `t05.admin.${id}@example.com`,
    staff: `t05.staff.${id}@example.com`,
    attendee: `t05.att.${id}@example.com`,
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

async function openApp(mailer) {
  const fx = await makeFixture();
  const app = createApp({ pool, ...(mailer ? { mailer } : {}) });
  return { fx, app };
}

test('register is idempotent: 201 + ticket_code first, 200 + same code on repeat', async () => {
  const { fx, app } = await openApp();
  try {
    await withServer(app, async (base) => {
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      const unauth = await call(base, `/api/events/${fx.slug}/register`, { method: 'POST' });
      assert.equal(unauth.status, 401, 'register requires a session');

      const missing = await call(base, '/api/events/nope/register', { method: 'POST', jar: attendee });
      assert.equal(missing.status, 404);

      const first = await call(base, `/api/events/${fx.slug}/register`, { method: 'POST', jar: attendee });
      assert.equal(first.status, 201);
      const firstBody = await first.json();
      assert.ok(firstBody.ticket_code, 'first call returns a ticket_code');
      assert.equal(firstBody.registered, true);

      const repeat = await call(base, `/api/events/${fx.slug}/register`, { method: 'POST', jar: attendee });
      assert.equal(repeat.status, 200);
      const repeatBody = await repeat.json();
      assert.equal(repeatBody.ticket_code, firstBody.ticket_code, 'repeating returns the same code');
      assert.equal(repeatBody.registered, false);
    });
  } finally {
    await fx.dispose();
  }
});

test('ticket.png serves a PNG QR for the caller; 404 before registering', async () => {
  const { fx, app } = await openApp();
  try {
    await withServer(app, async (base) => {
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      const before = await call(base, `/api/events/${fx.slug}/ticket.png`, { jar: attendee });
      assert.equal(before.status, 404, 'no ticket before registering');
      const anon = await call(base, `/api/events/${fx.slug}/ticket.png`);
      assert.equal(anon.status, 401, 'ticket.png requires a session');

      await call(base, `/api/events/${fx.slug}/register`, { method: 'POST', jar: attendee });
      const res = await call(base, `/api/events/${fx.slug}/ticket.png`, { jar: attendee });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /image\/png/);
      const bytes = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(
        bytes.subarray(0, PNG_SIGNATURE.length),
        PNG_SIGNATURE,
        'response starts with the PNG signature'
      );
      assert.ok(bytes.length > 1000, 'QR PNG has real content');
    });
  } finally {
    await fx.dispose();
  }
});

test('checkpoints: Entrance is seeded, admin creates 201, attendee 403, duplicate 409', async () => {
  const { fx, app } = await openApp();
  try {
    await withServer(app, async (base) => {
      const admin = jar();
      await devLogin(base, fx.emails.admin, admin, 'admin');
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      assert.equal((await call(base, `/api/events/${fx.slug}/checkpoints`)).status, 401);

      const list = await call(base, `/api/events/${fx.slug}/checkpoints`, { jar: attendee });
      assert.equal(list.status, 200);
      const listed = await list.json();
      assert.equal(listed.length, 1, 'Entrance is seeded on first use');
      assert.equal(listed[0].name, 'Entrance');
      assert.equal(listed[0].kind, 'entrance');

      const anonPost = await call(base, `/api/events/${fx.slug}/checkpoints`, {
        method: 'POST',
        body: { name: 'Nope' },
      });
      assert.equal(anonPost.status, 401);

      const attendeePost = await call(base, `/api/events/${fx.slug}/checkpoints`, {
        method: 'POST',
        body: { name: 'Nope' },
        jar: attendee,
      });
      assert.equal(attendeePost.status, 403, 'attendees cannot create checkpoints');

      const badName = await call(base, `/api/events/${fx.slug}/checkpoints`, {
        method: 'POST',
        body: { name: '   ' },
        jar: admin,
      });
      assert.equal(badName.status, 400);

      const created = await call(base, `/api/events/${fx.slug}/checkpoints`, {
        method: 'POST',
        body: { name: 'Lunch' },
        jar: admin,
      });
      assert.equal(created.status, 201);
      const checkpoint = await created.json();
      assert.equal(checkpoint.name, 'Lunch');
      assert.equal(checkpoint.kind, 'custom');

      const duplicate = await call(base, `/api/events/${fx.slug}/checkpoints`, {
        method: 'POST',
        body: { name: 'Lunch' },
        jar: admin,
      });
      assert.equal(duplicate.status, 409);
    });
  } finally {
    await fx.dispose();
  }
});

test('checkins: first scan 200 ok, replay duplicate:true, unknown ticket/checkpoint 404', async () => {
  const { fx, app } = await openApp();
  try {
    await withServer(app, async (base) => {
      const admin = jar();
      await devLogin(base, fx.emails.admin, admin, 'admin');
      const staff = jar();
      await devLogin(base, fx.emails.staff, staff, 'staff');
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      const reg = await call(base, `/api/events/${fx.slug}/register`, { method: 'POST', jar: attendee });
      const { ticket_code: code } = await reg.json();

      const cp = await call(base, `/api/events/${fx.slug}/checkpoints`, {
        method: 'POST',
        body: { name: 'Workshop' },
        jar: admin,
      });
      const checkpoint = await cp.json();

      const attendeeScan = await call(base, `/api/events/${fx.slug}/checkins`, {
        method: 'POST',
        body: { ticket_code: code, checkpoint_id: checkpoint.id },
        jar: attendee,
      });
      assert.equal(attendeeScan.status, 403, 'only staff/admin can scan');

      const badBody = await call(base, `/api/events/${fx.slug}/checkins`, {
        method: 'POST',
        body: { checkpoint_id: checkpoint.id },
        jar: admin,
      });
      assert.equal(badBody.status, 400);

      const unknownTicket = await call(base, `/api/events/${fx.slug}/checkins`, {
        method: 'POST',
        body: { ticket_code: 'not-a-code', checkpoint_id: checkpoint.id },
        jar: admin,
      });
      assert.equal(unknownTicket.status, 404);

      const scan = await call(base, `/api/events/${fx.slug}/checkins`, {
        method: 'POST',
        body: { ticket_code: code, checkpoint_id: checkpoint.id },
        jar: admin,
      });
      assert.equal(scan.status, 200);
      const scanBody = await scan.json();
      assert.equal(scanBody.ok, true);
      assert.equal(scanBody.count, 1);

      const replay = await call(base, `/api/events/${fx.slug}/checkins`, {
        method: 'POST',
        body: { ticket_code: code, checkpoint_id: checkpoint.id },
        jar: admin,
      });
      assert.equal(replay.status, 200);
      assert.equal((await replay.json()).duplicate, true, 'second identical scan reports duplicate');
    });
  } finally {
    await fx.dispose();
  }
});

test('summary: per-checkpoint counts for staff only; tickets are scoped per event', async () => {
  const { fx, app } = await openApp();
  try {
    await withServer(app, async (base) => {
      const admin = jar();
      await devLogin(base, fx.emails.admin, admin, 'admin');
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      const reg = await call(base, `/api/events/${fx.slug}/register`, { method: 'POST', jar: attendee });
      const { ticket_code: code } = await reg.json();

      const lunch = await call(base, `/api/events/${fx.slug}/checkpoints`, {
        method: 'POST',
        body: { name: 'Lunch' },
        jar: admin,
      });
      const lunchCheckpoint = await lunch.json();

      assert.equal(
        (await call(base, `/api/events/${fx.slug}/checkins/summary`, { jar: attendee })).status,
        403,
        'summary is staff/admin only'
      );

      // A ticket from another event must not check in here.
      const other = await makeFixture();
      try {
        const otherAdmin = jar();
        await devLogin(base, other.emails.admin, otherAdmin, 'admin');
        const otherReg = await call(base, `/api/events/${other.slug}/register`, { method: 'POST', jar: otherAdmin });
        const otherCode = (await otherReg.json()).ticket_code;

        const crossEvent = await call(base, `/api/events/${fx.slug}/checkins`, {
          method: 'POST',
          body: { ticket_code: otherCode, checkpoint_id: lunchCheckpoint.id },
          jar: admin,
        });
        assert.equal(crossEvent.status, 404, 'ticket of another event is rejected');
      } finally {
        await other.dispose();
      }

      const scan = await call(base, `/api/events/${fx.slug}/checkins`, {
        method: 'POST',
        body: { ticket_code: code, checkpoint_id: lunchCheckpoint.id },
        jar: admin,
      });
      assert.equal(scan.status, 200);

      const summary = await call(base, `/api/events/${fx.slug}/checkins/summary`, { jar: admin });
      assert.equal(summary.status, 200);
      const rows = await summary.json();
      const lunchRow = rows.find((r) => r.name === 'Lunch');
      const entranceRow = rows.find((r) => r.name === 'Entrance');
      assert.ok(lunchRow, 'Lunch appears in the summary');
      assert.equal(lunchRow.count, 1);
      assert.ok(entranceRow, 'Entrance appears in the summary');
      assert.equal(entranceRow.count, 0);

      assert.equal(
        (await call(base, '/api/events/nope/checkins/summary', { jar: admin })).status,
        404
      );
    });
  } finally {
    await fx.dispose();
  }
});

test('registration emails the ticket link once (first registration only)', async () => {
  const mailer = fakeMailer();
  const { fx, app } = await openApp(mailer);
  try {
    await withServer(app, async (base) => {
      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');

      const first = await call(base, `/api/events/${fx.slug}/register`, { method: 'POST', jar: attendee });
      const { ticket_code: code } = await first.json();
      assert.equal(mailer.outbox.length, 1);
      assert.equal(mailer.outbox[0].to, fx.emails.attendee);
      assert.match(mailer.outbox[0].text, /register\.html\?event=/);
      assert.ok(
        mailer.outbox[0].text.includes(`event=${fx.slug}`),
        'mail links to the ticket page of the event'
      );
      assert.ok(mailer.outbox[0].text.includes(code), 'mail contains the ticket code');

      await call(base, `/api/events/${fx.slug}/register`, { method: 'POST', jar: attendee });
      assert.equal(mailer.outbox.length, 1, 'no duplicate email on repeat registration');
    });
  } finally {
    await fx.dispose();
  }
});
