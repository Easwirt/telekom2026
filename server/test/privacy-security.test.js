// Privacy, retention & platform security (task 26) — security-critical suite.
// Covers: export, self-service deletion (+ last-admin guard, confirm +
// session-freshness), the admin deletion-request queue, retention purge
// (dry + real), audit log, session revocation, per-event backups, security
// headers and both in-memory rate limiters. The shared test DB outlives runs,
// so every test wipes its own `privacy-26-` fixtures in a finally.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { parseTrustProxy } from '../middleware/security.js';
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

async function login(base, role, tag = 'u') {
  const email = `privacy-26-${tag}-${role}-${randomUUID().slice(0, 8)}@test.example`;
  const j = jar();
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200);
  const { user } = await res.json();
  return { email, j, user };
}

function recordingMailer() {
  const sent = [];
  return {
    sent,
    transport: 'test',
    async sendMail(mail) {
      sent.push(mail);
      return { accepted: [mail.to], rejected: [] };
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Anonymized accounts get deleted-<uuid>@invalid emails; the shared
// "Deleted user" placeholder (deleted-user@invalid) must survive cleanup.
async function cleanup() {
  await pool.query(`delete from users where email like 'privacy-26-%'`);
  await pool.query(
    `delete from users where email like 'deleted-%@invalid' and email <> 'deleted-user@invalid'`
  );
  await pool.query(`delete from login_tokens where email like 'privacy-26-%'`);
  await pool.query(`delete from events where slug like 'privacy-26-%'`);
}

// ---- fixture: one event, two users, shared + personal rows -----------------

async function seedEvent(slug, { daysAgo = null } = {}) {
  const date = daysAgo == null
    ? '2027-05-12'
    : new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  const { rows: [event] } = await pool.query(
    `insert into events (slug, name, date, status, config) values ($1, $2, $3, 'published', '{}') returning id, slug, date`,
    [slug, `Privacy 26 ${slug}`, date]
  );
  await pool.query(
    `insert into sessions (event_id, id, ordinal, title, "start", "end") values ($1, 's1', 0, 'Session 1', '09:00', '17:00')`,
    [event.id]
  );
  await pool.query(`insert into checkpoints (event_id, name, kind) values ($1, 'Entrance', 'entrance') on conflict do nothing`, [event.id]);
  return event;
}

async function seedUserContent(event, email, { old = false, withCheckin = false } = {}) {
  const created = old ? `now() - interval '20 days'` : 'now()';
  const marker = randomUUID();
  // dev-login may already have created this account — reuse it in that case
  const { rows: [user] } = await pool.query(
    `insert into users (email) values ($1)
     on conflict (email) do update set email = excluded.email
     returning id`,
    [email]
  );
  const { rows: [reg] } = await pool.query(
    `insert into registrations (event_id, user_id, ticket_code, created_at) values ($1, $2, $3, ${created}) returning id`,
    [event.id, user.id, `t26-${randomUUID()}`]
  );
  if (withCheckin) {
    const { rows: [cp] } = await pool.query(
      `select id from checkpoints where event_id = $1 limit 1`,
      [event.id]
    );
    await pool.query(
      `insert into checkins (registration_id, checkpoint_id, created_at) values ($1, $2, ${created})`,
      [reg.id, cp.id]
    );
  }
  await pool.query(
    `insert into messages (event_id, channel, user_id, "text", created_at) values ($1, 'general', $2, $3, ${created})`,
    [event.id, user.id, `m-${marker}`]
  );
  await pool.query(
    `insert into questions (event_id, user_id, "text", created_at) values ($1, $2, $3, ${created})`,
    [event.id, user.id, `q-${marker}`]
  );
  await pool.query(
    `insert into agenda_items (user_id, event_id, session_id) values ($1, $2, 's1')`,
    [user.id, event.id]
  );
  await pool.query(
    `insert into photos (event_id, user_id, file_path, status, created_at) values ($1, $2, $3, 'approved', ${created})`,
    [event.id, user.id, `p26-${marker}.jpg`]
  );
  return { user, marker };
}

test('security headers on API and pages', async () => {
  const app = createApp({ pool });
  await withServer(app, async (base) => {
    for (const path of ['/api/health', '/privacy.html']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `nosniff on ${path}`);
      assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN', `frame-options on ${path}`);
      assert.match(res.headers.get('referrer-policy') ?? '', /strict-origin/i, `referrer-policy on ${path}`);
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /script-src[^;]*'self'/, `script-src 'self' on ${path}`);
      assert.match(csp, /style-src[^;]*fonts\.googleapis\.com/, `fonts allowed on ${path}`);
    }
  });
});

test('export: own account + every user-linked table; role-gated', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const slug = `privacy-26-exp-${randomUUID().slice(0, 8)}`;
      const event = await seedEvent(slug);
      const owner = await login(base, 'attendee', 'exp');
      const stranger = await login(base, 'attendee', 'exp2');
      await seedUserContent(event, owner.email);
      await seedUserContent(event, stranger.email);
      try {
        // unauthenticated = 401
        assert.equal((await call(base, '/api/me/export')).status, 401);

        const res = await call(base, '/api/me/export', { jar: owner.j });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-disposition') ?? '', /attachment/);
        const data = await res.json();
        assert.equal(data.user.email, owner.email);
        assert.equal(data.tables.registrations.length, 1);
        assert.equal(data.tables.questions.length, 1);
        assert.equal(data.tables.messages.length, 1);
        assert.equal(data.tables.agenda_items.length, 1);
        assert.equal(data.tables.photos.length, 1);
        // the stranger's rows are NOT in this export
        for (const rows of Object.values(data.tables)) {
          assert.ok(rows.every((r) => !JSON.stringify(r).includes(stranger.email)), 'no stranger data');
        }

        // audit: export actions are recorded (best-effort insert — poll briefly)
        let exported = null;
        for (let i = 0; i < 60 && !exported; i++) {
          await sleep(100);
          const { rows } = await pool.query(
            `select * from audit_log where action = 'export' and target = $1 order by id desc limit 1`,
            [owner.user.id]
          );
          exported = rows[0] ?? null;
        }
        assert.ok(exported, 'export is audited');
        assert.match(exported.ip_hash ?? '', /^[0-9a-f]+$/, 'ip stored hashed');
      } finally {
        await cleanup();
      }
    });
  } finally {
    await cleanup();
  }
});

test('self-delete: confirm + fresh session required; rows gone, shared content anonymized, others untouched', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const slug = `privacy-26-del-${randomUUID().slice(0, 8)}`;
      const event = await seedEvent(slug);
      const victim = await login(base, 'attendee', 'del');
      const survivor = await login(base, 'attendee', 'sur');
      const victimContent = await seedUserContent(event, victim.email, { withCheckin: true });
      await seedUserContent(event, survivor.email);
      try {
        // wrong confirm -> 400, nothing deleted
        assert.equal(
          (await call(base, '/api/me', { method: 'DELETE', jar: victim.j, body: { confirm: 'nope' } })).status,
          400
        );
        let { rows: [stillThere] } = await pool.query('select deleted_at from users where id = $1', [victim.user.id]);
        assert.ok(stillThere && stillThere.deleted_at === null);

        // correct confirm + fresh session -> 200
        const del = await call(base, '/api/me', { method: 'DELETE', jar: victim.j, body: { confirm: 'DELETE' } });
        assert.equal(del.status, 200);
        const body = await del.json();
        assert.equal(body.deleted, true);

        // session gone -> 401 on /api/auth/me
        assert.equal((await call(base, '/api/auth/me', { jar: victim.j })).status, 401);

        // the account is anonymized in place
        ({ rows: [stillThere] } = await pool.query(
          'select email::text as email, name, role, deleted_at from users where id = $1',
          [victim.user.id]
        ));
        assert.equal(stillThere.email, `deleted-${victim.user.id}@invalid`);
        assert.equal(stillThere.name, '');
        assert.equal(stillThere.role, 'attendee');
        assert.ok(stillThere.deleted_at);

        // personal rows are gone
        assert.equal((await pool.query('select count(*)::int as n from registrations where user_id = $1', [victim.user.id])).rows[0].n, 0);
        assert.equal((await pool.query('select count(*)::int as n from agenda_items where user_id = $1', [victim.user.id])).rows[0].n, 0);
        assert.equal((await pool.query('select count(*)::int as n from auth_sessions where user_id = $1', [victim.user.id])).rows[0].n, 0);
        assert.equal((await pool.query(`select count(*)::int as n from login_tokens where email = $1`, [victim.email])).rows[0].n, 0);

        // shared content kept, author = placeholder, text untouched
        const { rows: [q] } = await pool.query(
          `select q."text", u.email::text as author from questions q join users u on u.id = q.user_id where q.event_id = $1 and q."text" = $2`,
          [event.id, `q-${victimContent.marker}`]
        );
        assert.ok(q, 'question kept');
        assert.equal(q.author, 'deleted-user@invalid');
        const { rows: [m] } = await pool.query(
          `select u.email::text as author from messages m join users u on u.id = m.user_id where m.event_id = $1 and m."text" = $2`,
          [event.id, `m-${victimContent.marker}`]
        );
        assert.ok(m, 'message kept');
        assert.equal(m.author, 'deleted-user@invalid');

        // other users untouched
        const { rows: [survivorRow] } = await pool.query(
          'select email::text as email, deleted_at from users where id = $1',
          [survivor.user.id]
        );
        assert.equal(survivorRow.email, survivor.email);
        assert.equal(survivorRow.deleted_at, null);
        assert.equal((await pool.query('select count(*)::int as n from registrations where user_id = $1', [survivor.user.id])).rows[0].n, 1);

        // stale session (>10 min) must not be able to self-delete
        const stale = await login(base, 'attendee', 'stale');
        await pool.query(`update auth_sessions set created_at = now() - interval '11 minutes' where user_id = $1`, [stale.user.id]);
        const staleRes = await call(base, '/api/me', { method: 'DELETE', jar: stale.j, body: { confirm: 'DELETE' } });
        assert.equal(staleRes.status, 401);
        assert.equal((await pool.query('select deleted_at from users where id = $1', [stale.user.id])).rows[0].deleted_at, null);
      } finally {
        await cleanup();
      }
    });
  } finally {
    await cleanup();
  }
});

test('last admin cannot self-delete (409); deletion-request queue: create, list, execute, reject', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin', 'adm');
      const attendee = await login(base, 'attendee', 'req');
      try {
        // make sure the tested admin is the ONLY admin, then restore
        const { rows: demoted } = await pool.query(
          `update users set role = 'attendee' where role = 'admin' and id <> $1 returning id`,
          [admin.user.id]
        );
        try {
          // 409 for the self-service route...
          const self = await call(base, '/api/me', { method: 'DELETE', jar: admin.j, body: { confirm: 'DELETE' } });
          assert.equal(self.status, 409);
          assert.equal((await self.json()).error, 'last_admin');
          assert.equal((await pool.query('select deleted_at from users where id = $1', [admin.user.id])).rows[0].deleted_at, null);

          // ...and for the admin-executed erasure of the last admin
          const req = await call(base, '/api/me/deletion-request', { method: 'POST', jar: admin.j, body: {} });
          assert.equal(req.status, 201);
          assert.equal((await req.json()).status, 'pending');
          const list = await call(base, '/api/admin/deletion-requests', { jar: admin.j });
          const pending = (await list.json()).find((r) => r.user_id === admin.user.id);
          assert.ok(pending);
          const exec = await call(base, `/api/admin/deletion-requests/${pending.id}/execute`, { method: 'POST', jar: admin.j, body: {} });
          assert.equal(exec.status, 409);
          assert.equal((await exec.json()).error, 'last_admin');
          // clean up the request so the role restore below cannot violate the queue
          await call(base, `/api/admin/deletion-requests/${pending.id}/reject`, { method: 'POST', jar: admin.j, body: {} });
        } finally {
          if (demoted.length) {
            await pool.query(`update users set role = 'admin' where id = any($1::uuid[])`, [demoted.map((r) => r.id)]);
          }
        }

        // normal queue flow on a regular attendee
        const created = await call(base, '/api/me/deletion-request', { method: 'POST', jar: attendee.j, body: {} });
        assert.equal(created.status, 201);
        // idempotent: second request returns the same pending row
        const again = await call(base, '/api/me/deletion-request', { method: 'POST', jar: attendee.j, body: {} });
        assert.equal(again.status, 200);
        assert.equal((await again.json()).id, (await created.json()).id);

        // admin list + execute
        const list = await call(base, '/api/admin/deletion-requests', { jar: admin.j });
        assert.equal(list.status, 200);
        const row = (await list.json()).find((r) => r.user_id === attendee.user.id);
        assert.equal(row.status, 'pending');
        const exec = await call(base, `/api/admin/deletion-requests/${row.id}/execute`, { method: 'POST', jar: admin.j, body: {} });
        assert.equal(exec.status, 200);
        assert.equal((await pool.query('select deleted_at from users where id = $1', [attendee.user.id])).rows[0].deleted_at !== null, true);
        assert.equal((await pool.query(`select status from deletion_requests where id = $1`, [row.id])).rows[0].status, 'done');
        // executing again -> 409 already handled
        assert.equal((await call(base, `/api/admin/deletion-requests/${row.id}/execute`, { method: 'POST', jar: admin.j, body: {} })).status, 409);

        // reject flow
        const victim2 = await login(base, 'attendee', 'rej');
        await call(base, '/api/me/deletion-request', { method: 'POST', jar: victim2.j, body: {} });
        const list2 = await call(base, '/api/admin/deletion-requests', { jar: admin.j });
        const row2 = (await list2.json()).find((r) => r.user_id === victim2.user.id);
        const rejected = await call(base, `/api/admin/deletion-requests/${row2.id}/reject`, { method: 'POST', jar: admin.j, body: {} });
        assert.equal(rejected.status, 200);
        assert.equal((await rejected.json()).status, 'rejected');
        assert.equal((await pool.query('select deleted_at from users where id = $1', [victim2.user.id])).rows[0].deleted_at, null);

        // unknown ids + role gates
        assert.equal((await call(base, `/api/admin/deletion-requests/${randomUUID()}/execute`, { method: 'POST', jar: admin.j, body: {} })).status, 404);
        assert.equal((await call(base, '/api/admin/deletion-requests')).status, 401);
        assert.equal((await call(base, '/api/admin/deletion-requests', { jar: victim2.j })).status, 403);
      } finally {
        await cleanup();
      }
    });
  } finally {
    await cleanup();
  }
});

test('retention: PUT validation, dry run counts without deleting, real run purges', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin', 'ret');
      const slug = `privacy-26-ret-${randomUUID().slice(0, 8)}`;
      // event ended 20 days ago, retention 10 -> 20-day-old rows must purge
      const event = await seedEvent(slug, { daysAgo: 20 });
      const oldUser = (await seedUserContent(event, `privacy-26-old-${randomUUID().slice(0, 8)}@test.example`, { old: true, withCheckin: true })).user;
      const newUser = (await seedUserContent(event, `privacy-26-new-${randomUUID().slice(0, 8)}@test.example`)).user;
      try {
        // PUT validation
        assert.equal((await call(base, `/api/admin/events/${slug}/retention`, { method: 'PUT', jar: admin.j, body: { retention_days: 0 } })).status, 400);
        assert.equal((await call(base, `/api/admin/events/${slug}/retention`, { method: 'PUT', jar: admin.j, body: { retention_days: 1.5 } })).status, 400);
        assert.equal((await call(base, `/api/admin/events/${slug}/retention`, { method: 'PUT', jar: admin.j, body: { retention_days: 'ten' } })).status, 400);
        assert.equal((await call(base, '/api/admin/events/nope-26/retention', { method: 'PUT', jar: admin.j, body: { retention_days: 30 } })).status, 404);
        const put = await call(base, `/api/admin/events/${slug}/retention`, { method: 'PUT', jar: admin.j, body: { retention_days: 10 } });
        assert.equal(put.status, 200);
        assert.equal((await put.json()).retention_days, 10);
        // role gates
        assert.equal((await call(base, `/api/admin/events/${slug}/retention`, { method: 'PUT', body: { retention_days: 10 } })).status, 401);
        assert.equal((await call(base, `/api/admin/events/${slug}/retention`, { method: 'PUT', jar: { cookie: '' }, body: { retention_days: 10 } })).status, 401);

        // dry run: counts the old rows, deletes nothing
        const dry = await call(base, '/api/admin/retention/run?dry=1', { method: 'POST', jar: admin.j, body: {} });
        assert.equal(dry.status, 200);
        const dryBody = await dry.json();
        assert.equal(dryBody.dry, true);
        const dryRow = dryBody.purged.find((r) => r.slug === slug);
        assert.ok(dryRow, 'event listed in dry run');
        assert.equal(dryRow.registrations, 1);
        assert.equal(dryRow.checkins, 1);
        assert.equal(dryRow.messages, 1);
        assert.equal(dryRow.questions, 1);
        assert.equal(dryRow.photos, 1);
        assert.equal((await pool.query('select count(*)::int as n from registrations where user_id = $1', [oldUser.id])).rows[0].n, 1);

        // real run deletes exactly the old rows
        const run = await call(base, '/api/admin/retention/run', { method: 'POST', jar: admin.j, body: {} });
        assert.equal(run.status, 200);
        const runRow = (await run.json()).purged.find((r) => r.slug === slug);
        assert.ok(runRow);
        assert.equal(runRow.registrations, 1);
        assert.equal((await pool.query('select count(*)::int as n from registrations where user_id = $1', [oldUser.id])).rows[0].n, 0);
        assert.equal((await pool.query('select count(*)::int as n from checkins c join registrations r on r.id = c.registration_id where r.user_id = $1', [oldUser.id])).rows[0].n, 0);
        assert.equal((await pool.query('select count(*)::int as n from messages where user_id = $1', [oldUser.id])).rows[0].n, 0);
        // fresh rows survive
        assert.equal((await pool.query('select count(*)::int as n from registrations where user_id = $1', [newUser.id])).rows[0].n, 1);
        assert.equal((await pool.query('select count(*)::int as n from messages where user_id = $1', [newUser.id])).rows[0].n, 1);
        // role gates
        assert.equal((await call(base, '/api/admin/retention/run', { method: 'POST', body: {} })).status, 401);
      } finally {
        await cleanup();
      }
    });
  } finally {
    await cleanup();
  }
});

test('audit log: login/role-change/delete recorded, admin-only, limit clamp', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const since = new Date(Date.now() - 5_000); // window for 'login' rows (target-less)
      const admin = await login(base, 'admin', 'aud'); // audited as 'login'
      const attendee = await login(base, 'attendee', 'aud'); // audited as 'login'
      const target = await login(base, 'attendee', 'aud2');
      try {
        // role change via the users router -> audited without touching that router
        const patch = await call(base, `/api/users/${target.user.id}/role`, { method: 'PATCH', jar: admin.j, body: { role: 'staff' } });
        assert.equal(patch.status, 200);

        // export + delete produce audit rows
        await call(base, '/api/me/export', { jar: target.j });
        await call(base, '/api/me', { method: 'DELETE', jar: target.j, body: { confirm: 'DELETE' } });

        let rows = [];
        for (let i = 0; i < 60 && rows.length < 5; i++) {
          await sleep(100);
          ({ rows } = await pool.query(
            `select action, target, actor_id from audit_log where ts > $1 order by id desc limit 200`,
            [since]
          ));
        }
        const actions = rows.map((r) => r.action);
        for (const expected of ['login', 'role_change', 'export', 'user_delete']) {
          assert.ok(actions.includes(expected), `audit has ${expected} (got ${actions.join(',')})`);
        }
        const roleChange = rows.find((r) => r.action === 'role_change');
        assert.equal(roleChange.actor_id, admin.user.id, 'role change actor recorded');
        assert.equal(roleChange.target, target.user.id, 'role change target recorded');

        // GET /api/admin/audit lists them; role-gated; limit clamped
        const list = await call(base, '/api/admin/audit?limit=2', { jar: admin.j });
        assert.equal(list.status, 200);
        assert.equal((await list.json()).length, 2);
        assert.equal((await call(base, '/api/admin/audit')).status, 401);
        assert.equal((await call(base, '/api/admin/audit', { jar: attendee.j })).status, 403);
      } finally {
        await cleanup();
      }
    });
  } finally {
    await cleanup();
  }
});

test('sessions: list + revoke kicks the device out', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin', 'ses');
      const victim = await login(base, 'attendee', 'ses');
      try {
        const list = await call(base, '/api/admin/sessions', { jar: admin.j });
        assert.equal(list.status, 200);
        const sessions = await list.json();
        const victimSession = sessions.find((s) => s.user_id === victim.user.id);
        assert.ok(victimSession, 'victim session listed');
        assert.equal(victimSession.user_email, victim.email);

        // role gates first (the victim session is revoked below)
        assert.equal((await call(base, '/api/admin/sessions')).status, 401);
        assert.equal((await call(base, '/api/admin/sessions', { jar: victim.j })).status, 403);

        // revoke
        assert.equal((await call(base, `/api/admin/sessions/${victimSession.id}`, { method: 'DELETE', jar: admin.j })).status, 200);
        assert.equal((await call(base, '/api/auth/me', { jar: victim.j })).status, 401);
        // unknown session -> 404
        assert.equal((await call(base, `/api/admin/sessions/not-a-real-hash`, { method: 'DELETE', jar: admin.j })).status, 404);
      } finally {
        await cleanup();
      }
    });
  } finally {
    await cleanup();
  }
});

test('backup: one event JSON dump, user columns stripped unless include_users=1', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin', 'bak');
      const attendee = await login(base, 'attendee', 'bak');
      const slug = `privacy-26-bak-${randomUUID().slice(0, 8)}`;
      const event = await seedEvent(slug);
      const user = (await seedUserContent(event, attendee.email)).user;
      try {
        // role gates + unknown slug
        assert.equal((await call(base, `/api/admin/backup/${slug}`)).status, 401);
        assert.equal((await call(base, `/api/admin/backup/${slug}`, { jar: attendee.j })).status, 403);
        assert.equal((await call(base, '/api/admin/backup/nope-26', { jar: admin.j })).status, 404);

        const res = await call(base, `/api/admin/backup/${slug}`, { jar: admin.j });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-disposition') ?? '', /attachment/);
        const dump = await res.json();
        assert.equal(dump.event.slug, slug);
        assert.ok(dump.tables.registrations.length === 1);
        assert.ok(dump.tables.questions.length === 1);
        assert.ok(dump.tables.sessions.length === 1);
        assert.deepEqual(dump.users, []);
        assert.ok(!JSON.stringify(dump).includes(user.email), 'no emails without include_users');
        assert.ok(!('user_id' in dump.tables.registrations[0]), 'user columns stripped');

        const full = await (await call(base, `/api/admin/backup/${slug}?include_users=1`, { jar: admin.j })).json();
        assert.equal(full.tables.registrations[0].user_id, user.id);
        assert.ok(full.users.some((u) => u.email === attendee.email));
      } finally {
        await cleanup();
      }
    });
  } finally {
    await cleanup();
  }
});

test('rate limiting: 10 magic links / 15 min, 120 writes / min, buckets independent', async () => {
  const mailer = recordingMailer();
  const app = createApp({ pool, mailer });
  await withServer(app, async (base) => {
    const admin = login(base, 'admin', 'rl');

    // magic-link bucket: 10 allowed, 11th+ -> 429 (distinct emails, so the
    // per-email limiter inside routes/auth.js cannot mask the middleware)
    const statuses = [];
    for (let i = 0; i < 12; i++) {
      const res = await call(base, '/api/auth/request', {
        method: 'POST',
        body: { email: `privacy-26-rl-${randomUUID().slice(0, 8)}@test.example` },
      });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(202));
    assert.equal(statuses[10], 429);
    assert.equal(statuses[11], 429);
    assert.ok(mailer.sent.length <= 10, 'no mail beyond the limit');
    const limited = await fetch(`${base}/api/auth/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'privacy-26-rl@test.example' }),
    });
    assert.equal(limited.headers.get('retry-after'), '900');

    // write bucket: 120/min (the dev-login above already used one slot) ->
    // 120 writes/min per signed-in user (logins are anonymous and count per
    // IP, not per user) -> PATCH #121 is the first 429
    const j = await admin;
    const writeStatuses = [];
    for (let i = 0; i < 125; i++) {
      const res = await call(base, '/api/auth/me', { method: 'PATCH', jar: j.j, body: { name: 'RL' } });
      writeStatuses.push(res.status);
    }
    assert.deepEqual(writeStatuses.slice(0, 120).filter((s) => s !== 200), []);
    assert.equal(writeStatuses[120], 429);
    assert.equal(writeStatuses[124], 429);

    // buckets are independent: the exhausted write bucket does not block reads
    assert.equal((await call(base, '/api/auth/me', { jar: j.j })).status, 200);
  });
});

test('rate limiting is per signed-in user: one user exhausting 120 writes/min does not throttle another behind the same IP', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const a = await login(base, 'attendee', 'rla');
      const b = await login(base, 'attendee', 'rlb');
      const statuses = [];
      for (let i = 0; i < 121; i++) {
        const res = await call(base, '/api/auth/me', { method: 'PATCH', jar: a.j, body: { name: 'RL-A' } });
        statuses.push(res.status);
      }
      assert.deepEqual(statuses.slice(0, 120).filter((s) => s !== 200), []);
      assert.equal(statuses[120], 429, 'user A: 121st write is limited');

      const other = await call(base, '/api/auth/me', { method: 'PATCH', jar: b.j, body: { name: 'RL-B' } });
      assert.ok(other.status >= 200 && other.status < 300, `user B is not throttled by user A (got ${other.status})`);
    });
  } finally {
    await cleanup();
  }
});

test('audit: login rows carry the logged-in user as actor and target', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const u = await login(base, 'attendee', 'lga');
      let rows = [];
      for (let i = 0; i < 60 && rows.length === 0; i++) {
        await sleep(100); // audit insert runs after the response finishes
        ({ rows } = await pool.query(
          `select actor_id, target from audit_log where action = 'login' and actor_id = $1`,
          [u.user.id]
        ));
      }
      assert.ok(rows.length >= 1, 'login is audited with the user as actor');
      assert.equal(rows[0].target, u.user.id, 'login target is the user');
    });
  } finally {
    await cleanup();
  }
});

test('audit: user_delete is written exactly once, with the real actor (self-delete and admin execute)', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin', 'udadm');
      const selfUser = await login(base, 'attendee', 'udself');
      const queued = await login(base, 'attendee', 'udqueued');

      // self-service erasure: actor is the user themself
      const self = await call(base, '/api/me', { method: 'DELETE', jar: selfUser.j, body: { confirm: 'DELETE' } });
      assert.equal(self.status, 200);

      // admin executes a queued deletion request: actor is the admin
      const reqRes = await call(base, '/api/me/deletion-request', { method: 'POST', jar: queued.j, body: {} });
      assert.ok(reqRes.status === 200 || reqRes.status === 201);
      const { id } = await reqRes.json();
      const exec = await call(base, `/api/admin/deletion-requests/${id}/execute`, { method: 'POST', jar: admin.j });
      assert.equal(exec.status, 200);

      const rowsFor = async (userId) => (await pool.query(
        `select actor_id, target from audit_log where action = 'user_delete' and target = $1`,
        [userId]
      )).rows;
      const selfRows = await rowsFor(selfUser.user.id);
      assert.equal(selfRows.length, 1, 'one user_delete row for the self-delete');
      assert.equal(selfRows[0].actor_id, selfUser.user.id);

      const queuedRows = await rowsFor(queued.user.id);
      assert.equal(queuedRows.length, 1, 'one user_delete row for the admin-executed erasure');
      assert.equal(queuedRows[0].actor_id, admin.user.id, 'actor is the admin, not the deleted user');
    });
  } finally {
    await cleanup();
  }
});

test('TRUST_PROXY parsing: off when unset, hop count, true/false, or a validated subnet list', () => {
  assert.equal(parseTrustProxy(undefined), false);
  assert.equal(parseTrustProxy(''), false);
  assert.equal(parseTrustProxy('false'), false);
  assert.equal(parseTrustProxy('true'), true);
  assert.equal(parseTrustProxy('1'), 1);
  assert.deepEqual(parseTrustProxy('10.0.0.0/8, 127.0.0.1'), ['10.0.0.0/8', '127.0.0.1']);
  assert.deepEqual(parseTrustProxy('loopback'), ['loopback']);
  assert.throws(() => parseTrustProxy('yes please'), /TRUST_PROXY/);
  assert.throws(() => parseTrustProxy('10.0.0.1, evil name'), /TRUST_PROXY/);
});
