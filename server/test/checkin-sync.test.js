// Offline check-in sync tests (task 17): staff-only roster download and the
// idempotent batch endpoint that replays offline-queued scans. Other test
// files run in parallel and wipe users/events, so every test creates its own
// event and users up front and removes them at the end.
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

async function makeFixture() {
  const id = randomUUID().slice(0, 8);
  const slug = `t17-${id}`;
  const { rows: [event] } = await pool.query(
    `insert into events (slug, name, date, status) values ($1, 'Task 17 Test', '2026-06-01', 'published')
     returning id, slug, name`,
    [slug]
  );
  const emails = {
    admin: `t17.admin.${id}@example.com`,
    staff: `t17.staff.${id}@example.com`,
    attendee: `t17.att.${id}@example.com`,
    attendee2: `t17.att2.${id}@example.com`,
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

// Registers two attendees and returns their ticket codes plus the Entrance
// checkpoint id (seeded on first use).
async function seedScans(base, fx) {
  const codes = [];
  for (const email of [fx.emails.attendee, fx.emails.attendee2]) {
    const j = jar();
    await devLogin(base, email, j, 'attendee');
    const res = await call(base, `/api/events/${fx.slug}/register`, { method: 'POST', jar: j });
    codes.push((await res.json()).ticket_code);
  }
  const admin = jar();
  await devLogin(base, fx.emails.admin, admin, 'admin');
  const cps = await call(base, `/api/events/${fx.slug}/checkpoints`, { jar: admin });
  const entrance = (await cps.json()).find((c) => c.kind === 'entrance');
  return { codes, entranceId: entrance.id };
}

test('roster: 401 anonymous, 403 attendee, staff gets [{ticket_code,name}]', async () => {
  const fx = await makeFixture();
  try {
    const app = createApp({ pool });
    await withServer(app, async (base) => {
      const { codes } = await seedScans(base, fx);

      const anon = await call(base, `/api/events/${fx.slug}/checkins/roster`);
      assert.equal(anon.status, 401, 'roster requires a session');

      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');
      assert.equal(
        (await call(base, `/api/events/${fx.slug}/checkins/roster`, { jar: attendee })).status,
        403,
        'attendees cannot download the roster'
      );

      const staff = jar();
      await devLogin(base, fx.emails.staff, staff, 'staff');
      const res = await call(base, `/api/events/${fx.slug}/checkins/roster`, { jar: staff });
      assert.equal(res.status, 200);
      const roster = await res.json();
      assert.equal(roster.length, 2, 'one roster entry per registration');
      assert.deepEqual(
        roster.map((r) => r.ticket_code).sort(),
        codes.slice().sort(),
        'roster contains the registered ticket codes'
      );
      for (const row of roster) {
        assert.equal(typeof row.name, 'string');
        assert.ok(row.name.length > 0, 'roster rows carry a display name');
      }

      assert.equal(
        (await call(base, '/api/events/nope/checkins/roster', { jar: staff })).status,
        404
      );
    });
  } finally {
    await fx.dispose();
  }
});

test('batch: 401 anonymous, 403 attendee, empty items 200, unknown items 200 with status', async () => {
  const fx = await makeFixture();
  try {
    const app = createApp({ pool });
    await withServer(app, async (base) => {
      await seedScans(base, fx);

      const anon = await call(base, `/api/events/${fx.slug}/checkins/batch`, {
        method: 'POST',
        body: { items: [] },
      });
      assert.equal(anon.status, 401, 'batch requires a session');

      const attendee = jar();
      await devLogin(base, fx.emails.attendee, attendee, 'attendee');
      assert.equal(
        (
          await call(base, `/api/events/${fx.slug}/checkins/batch`, {
            method: 'POST',
            body: { items: [] },
            jar: attendee,
          })
        ).status,
        403,
        'attendees cannot sync batches'
      );

      const staff = jar();
      await devLogin(base, fx.emails.staff, staff, 'staff');

      const empty = await call(base, `/api/events/${fx.slug}/checkins/batch`, {
        method: 'POST',
        body: { items: [] },
        jar: staff,
      });
      assert.equal(empty.status, 200);
      assert.deepEqual((await empty.json()).results, []);

      const badBody = await call(base, `/api/events/${fx.slug}/checkins/batch`, {
        method: 'POST',
        body: { items: 'nope' },
        jar: staff,
      });
      assert.equal(badBody.status, 400);

      const unknown = await call(base, `/api/events/${fx.slug}/checkins/batch`, {
        method: 'POST',
        body: {
          items: [
            { ticketCode: 'NOPE', checkpointId: '00000000-0000-0000-0000-000000000000' },
          ],
        },
        jar: staff,
      });
      assert.equal(unknown.status, 200, 'unknown items do not fail the request');
      const body = await unknown.json();
      assert.equal(body.results.length, 1);
      assert.ok(
        body.results[0].status === 'unknown_ticket' || body.results[0].status === 'unknown_checkpoint',
        `unexpected status ${body.results[0].status}`
      );

      const tooMany = await call(base, `/api/events/${fx.slug}/checkins/batch`, {
        method: 'POST',
        body: { items: Array.from({ length: 501 }, () => ({ ticketCode: 'x', checkpointId: 'y' })) },
        jar: staff,
      });
      assert.equal(tooMany.status, 400, 'batches above 500 items are rejected');
    });
  } finally {
    await fx.dispose();
  }
});

test('batch: ok then duplicate on replay, per-item statuses, works alongside single checkins', async () => {
  const fx = await makeFixture();
  try {
    const app = createApp({ pool });
    await withServer(app, async (base) => {
      const { codes, entranceId } = await seedScans(base, fx);
      const staff = jar();
      await devLogin(base, fx.emails.staff, staff, 'staff');

      const scannedAt = new Date(Date.now() - 60_000).toISOString();
      const items = [
        { ticketCode: codes[0], checkpointId: entranceId, scannedAt },
        { ticketCode: codes[1], checkpointId: entranceId, scannedAt },
      ];

      const first = await call(base, `/api/events/${fx.slug}/checkins/batch`, {
        method: 'POST',
        body: { items },
        jar: staff,
      });
      assert.equal(first.status, 200);
      const firstBody = await first.json();
      assert.deepEqual(
        firstBody.results.map((r) => r.status),
        ['ok', 'ok'],
        'both offline scans check in'
      );

      const replay = await call(base, `/api/events/${fx.slug}/checkins/batch`, {
        method: 'POST',
        body: { items },
        jar: staff,
      });
      assert.equal(replay.status, 200);
      assert.deepEqual(
        (await replay.json()).results.map((r) => r.status),
        ['duplicate', 'duplicate'],
        'replaying the batch is idempotent'
      );

      // Mixed batch: one fresh scan, one replay of a single-scan check-in.
      const single = await call(base, `/api/events/${fx.slug}/checkins`, {
        method: 'POST',
        body: { ticket_code: codes[0], checkpoint_id: entranceId },
        jar: staff,
      });
      assert.equal(single.status, 200);

      const mixed = await call(base, `/api/events/${fx.slug}/checkins/batch`, {
        method: 'POST',
        body: {
          items: [
            { ticketCode: codes[0], checkpointId: entranceId },
            { ticketCode: codes[1], checkpointId: entranceId },
            { ticketCode: 'ghost-ticket', checkpointId: entranceId },
          ],
        },
        jar: staff,
      });
      assert.equal(mixed.status, 200);
      assert.deepEqual(
        (await mixed.json()).results.map((r) => r.status),
        ['duplicate', 'duplicate', 'unknown_ticket'],
        'per-item statuses mix ok/duplicate/unknown correctly'
      );

      // A ticket from another event is unknown here (event scoping).
      const other = await makeFixture();
      try {
        const otherAdmin = jar();
        await devLogin(base, other.emails.admin, otherAdmin, 'admin');
        const otherReg = await call(base, `/api/events/${other.slug}/register`, { method: 'POST', jar: otherAdmin });
        const otherCode = (await otherReg.json()).ticket_code;

        const crossEvent = await call(base, `/api/events/${fx.slug}/checkins/batch`, {
          method: 'POST',
          body: { items: [{ ticketCode: otherCode, checkpointId: entranceId }] },
          jar: staff,
        });
        assert.equal((await crossEvent.json()).results[0].status, 'unknown_ticket');
      } finally {
        await other.dispose();
      }

      // The batch really wrote check-ins (summary counts them).
      const summary = await call(base, `/api/events/${fx.slug}/checkins/summary`, { jar: staff });
      const entranceRow = (await summary.json()).find((c) => c.id === entranceId);
      assert.equal(entranceRow.count, 2, 'summary counts the batch-inserted check-ins');
    });
  } finally {
    await fx.dispose();
  }
});
