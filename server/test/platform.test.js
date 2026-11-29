import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { trimMetrics } from '../middleware/metrics.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:<DB_PORT>.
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

// dev-login accepts an explicit role, so these tests never depend on
// "first user becomes admin" ordering with other test files.
async function login(base, role) {
  const email = `platform-25-${role}-${randomUUID().slice(0, 8)}@test.example`;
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

// The test DB is shared by every suite (and outlives runs), so every test
// below wipes its own fixtures in a finally — a failing assertion must never
// leak users/events into other files (speaker.test.js asserts an empty table).
async function cleanupUsers() {
  await pool.query('delete from users where email like $1', ['platform-25-%@test.example']);
}
async function cleanupEvents() {
  await pool.query('delete from events where slug like $1', ['platform-25-%']);
}

test('platform API: authz (401/403) and events overview', async () => {
  const mailer = recordingMailer();
  const app = createApp({ pool, mailer });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin');
      const attendee = await login(base, 'attendee');
      const staff = await login(base, 'staff');

      // unauthenticated -> 401, wrong role -> 403 (also for the other routes)
      for (const path of ['/api/platform/overview', '/api/platform/organizers', '/api/platform/plans', '/api/platform/usage', '/api/platform/ai-usage', '/api/platform/performance']) {
        assert.equal((await call(base, path)).status, 401, `anon ${path}`);
        assert.equal((await call(base, path, { jar: attendee.j })).status, 403, `attendee ${path}`);
        assert.equal((await call(base, path, { jar: staff.j })).status, 403, `staff ${path}`);
      }
      assert.equal(mailer.sent.length, 0); // no mail side effects from read routes

      const ok = await call(base, '/api/platform/overview', { jar: admin.j });
      assert.equal(ok.status, 200);
      const rows = await ok.json();
      assert.ok(Array.isArray(rows));
      assert.ok(rows.some((r) => r.slug === 'tech-forward'), 'seeded event is listed');
      for (const row of rows) {
        for (const key of ['id', 'slug', 'name', 'status', 'plan_id', 'plan_name', 'registrations', 'attendees', 'last_activity']) {
          assert.ok(key in row, `overview row has ${key}`);
        }
        assert.ok(['free', 'pro', 'enterprise'].includes(row.plan_id));
        assert.equal(typeof row.registrations, 'number');
        assert.equal(typeof row.attendees, 'number');
      }
    });
  } finally {
    await cleanupUsers();
  }
});

test('platform plans: seeded ladder, validation, update and event assignment', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin');
      try {
        const list = await call(base, '/api/platform/plans', { jar: admin.j });
        assert.equal(list.status, 200);
        const plans = await list.json();
        assert.deepEqual(plans.map((p) => p.id).sort(), ['enterprise', 'free', 'pro']);
        for (const plan of plans) {
          assert.equal(typeof plan.name, 'string');
          assert.equal(typeof plan.price_eur, 'number');
          for (const key of ['max_events', 'max_attendees', 'ai_daily_calls']) {
            assert.ok(Number.isInteger(plan[key]), `${plan.id}.${key} is an int`);
          }
        }

        // PUT validation: bad limits / name / price / unknown id
        const pro = plans.find((p) => p.id === 'pro');
        const putBody = { ...pro };
        assert.equal((await call(base, '/api/platform/plans', { method: 'PUT', jar: admin.j, body: { ...putBody, max_events: -2 } })).status, 400);
        assert.equal((await call(base, '/api/platform/plans', { method: 'PUT', jar: admin.j, body: { ...putBody, name: '' } })).status, 400);
        assert.equal((await call(base, '/api/platform/plans', { method: 'PUT', jar: admin.j, body: { ...putBody, price_eur: -1 } })).status, 400);
        assert.equal((await call(base, '/api/platform/plans', { method: 'PUT', jar: admin.j, body: { ...putBody, id: 'nope' } })).status, 404);
        assert.equal((await call(base, '/api/platform/plans', { method: 'PUT', jar: admin.j, body: { ...putBody, max_events: 1.5 } })).status, 400);

        const put = await call(base, '/api/platform/plans', {
          method: 'PUT', jar: admin.j,
          body: { id: 'pro', name: 'Pro', max_events: 1, max_attendees: 2000, ai_daily_calls: 300, price_eur: 49 },
        });
        assert.equal(put.status, 200);
        assert.equal((await put.json()).plan.max_events, 1);

        // event plan assignment
        assert.equal((await call(base, '/api/platform/events/platform-25-missing/plan', { method: 'PUT', jar: admin.j, body: { plan_id: 'pro' } })).status, 404);
        assert.equal((await call(base, '/api/platform/events/tech-forward/plan', { method: 'PUT', jar: admin.j, body: { plan_id: 'nope' } })).status, 400);
        const assign = await call(base, '/api/platform/events/tech-forward/plan', { method: 'PUT', jar: admin.j, body: { plan_id: 'pro' } });
        assert.equal(assign.status, 200);
        assert.equal((await assign.json()).event.plan_id, 'pro');

        const overview = await (await call(base, '/api/platform/overview', { jar: admin.j })).json();
        assert.equal(overview.find((r) => r.slug === 'tech-forward').plan_id, 'pro');

        // restore the demo default
        const reset = await call(base, '/api/platform/events/tech-forward/plan', { method: 'PUT', jar: admin.j, body: { plan_id: 'free' } });
        assert.equal(reset.status, 200);
      } finally {
        await pool.query(`update plans set max_events = 5, max_attendees = 2000, ai_daily_calls = 300 where id = 'pro'`);
      }
    });
  } finally {
    await cleanupUsers();
  }
});

test('plan limits are enforced on POST /api/admin/events', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin');
      const s1 = `platform-25-${randomUUID().slice(0, 8)}`;
      const s2 = `platform-25-${randomUUID().slice(0, 8)}`;
      const s3 = `platform-25-${randomUUID().slice(0, 8)}`;
      try {
        // pro allows exactly 1 event (set above, restored in the plans test)
        await pool.query(`update plans set max_events = 1 where id = 'pro'`);

        const first = await call(base, '/api/admin/events', { method: 'POST', jar: admin.j, body: { name: 'Pro PoC', slug: s1, plan_id: 'pro' } });
        assert.equal(first.status, 201);

        const second = await call(base, '/api/admin/events', { method: 'POST', jar: admin.j, body: { name: 'Pro PoC 2', slug: s2, plan_id: 'pro' } });
        assert.equal(second.status, 403);
        assert.equal((await second.json()).error, 'plan_event_limit');

        // unknown plan id is rejected
        const badPlan = await call(base, '/api/admin/events', { method: 'POST', jar: admin.j, body: { name: 'Nope', slug: s3, plan_id: 'nope' } });
        assert.equal(badPlan.status, 400);
        assert.equal((await badPlan.json()).error, 'invalid_plan');

        // free (default) is unlimited — creation without plan_id still works
        const free = await call(base, '/api/admin/events', { method: 'POST', jar: admin.j, body: { name: 'Free PoC', slug: s3 } });
        assert.equal(free.status, 201);
        const row = (await (await call(base, '/api/platform/overview', { jar: admin.j })).json()).find((r) => r.slug === s3);
        assert.equal(row.plan_id, 'free');
      } finally {
        await pool.query(`update plans set max_events = 5 where id = 'pro'`);
        await cleanupEvents();
      }
    });
  } finally {
    await cleanupUsers();
  }
});

test('platform organizers: list, invite (magic link mail), role change, last-admin guard', async () => {
  const mailer = recordingMailer();
  const app = createApp({ pool, mailer });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin');

      // list contains only admin/staff accounts
      const list = await call(base, '/api/platform/organizers', { jar: admin.j });
      assert.equal(list.status, 200);
      const organizers = await list.json();
      assert.ok(organizers.some((u) => u.id === admin.user.id));
      for (const u of organizers) assert.ok(['admin', 'staff'].includes(u.role));

      // invite: creates the account and mails a single-use magic link
      const email = `platform-25-org-${randomUUID().slice(0, 8)}@test.example`;
      const invite = await call(base, '/api/platform/organizers', {
        method: 'POST', jar: admin.j, body: { email, role: 'staff', name: 'Org One' },
      });
      assert.equal(invite.status, 201);
      const invitedBody = await invite.json();
      assert.equal(invitedBody.created, true);
      assert.equal(invitedBody.user.role, 'staff');
      assert.equal(invitedBody.user.name, 'Org One');
      assert.equal(mailer.sent.length, 1);
      assert.equal(mailer.sent[0].to, email);
      assert.match(mailer.sent[0].text, /api\/auth\/verify\?token=/);

      // re-inviting the same address resends the link (200, no new account)
      const again = await call(base, '/api/platform/organizers', { method: 'POST', jar: admin.j, body: { email, role: 'staff' } });
      assert.equal(again.status, 200);
      assert.equal((await again.json()).created, false);
      assert.equal(mailer.sent.length, 2);

      // validation
      assert.equal((await call(base, '/api/platform/organizers', { method: 'POST', jar: admin.j, body: { email: 'not-an-email', role: 'staff' } })).status, 400);
      assert.equal((await call(base, '/api/platform/organizers', { method: 'POST', jar: admin.j, body: { email: `platform-25-x-${randomUUID().slice(0, 8)}@test.example`, role: 'attendee' } })).status, 400);

      // role change: promote an attendee, reject junk
      const attendee = await login(base, 'attendee');
      const promote = await call(base, `/api/platform/organizers/${attendee.user.id}`, { method: 'PATCH', jar: admin.j, body: { role: 'staff' } });
      assert.equal(promote.status, 200);
      assert.equal((await promote.json()).user.role, 'staff');
      assert.equal((await call(base, `/api/platform/organizers/${attendee.user.id}`, { method: 'PATCH', jar: admin.j, body: { role: 'wizard' } })).status, 400);
      assert.equal((await call(base, `/api/platform/organizers/${randomUUID()}`, { method: 'PATCH', jar: admin.j, body: { role: 'staff' } })).status, 404);
      assert.equal((await call(base, '/api/platform/organizers/not-a-uuid', { method: 'PATCH', jar: admin.j, body: { role: 'staff' } })).status, 404);

      // last admin can never be demoted (409) — demote everyone else first,
      // then restore exactly the accounts this test touched.
      const { rows: demoted } = await pool.query(
        `update users set role = 'attendee' where role = 'admin' and id <> $1 returning id`,
        [admin.user.id]
      );
      try {
        const demoteSelf = await call(base, `/api/platform/organizers/${admin.user.id}`, { method: 'PATCH', jar: admin.j, body: { role: 'attendee' } });
        assert.equal(demoteSelf.status, 409);
        assert.equal((await demoteSelf.json()).error, 'last_admin');
        assert.equal((await call(base, `/api/platform/organizers/${admin.user.id}`, { method: 'PATCH', jar: admin.j, body: { role: 'staff' } })).status, 409);
      } finally {
        if (demoted.length) {
          await pool.query(`update users set role = 'admin' where id = any($1::uuid[])`, [demoted.map((r) => r.id)]);
        }
      }
    });
  } finally {
    await cleanupUsers();
  }
});

test('usage dashboard: 14-day daily counts', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin');
      await cleanupEvents();
      const { rows: [event] } = await pool.query(
        `insert into events (slug, name) values ('platform-25-usage', 'Usage PoC') returning id`
      );
      const { rows: [user] } = await pool.query(
        `insert into users (email) values ($1) returning id`,
        [`platform-25-usage-${randomUUID().slice(0, 8)}@test.example`]
      );
      await pool.query(
        `insert into registrations (event_id, user_id, ticket_code) values ($1, $2, $3)`,
        [event.id, user.id, `t25-${randomUUID()}`]
      );
      try {
        const res = await call(base, '/api/platform/usage', { jar: admin.j });
        assert.equal(res.status, 200);
        const { days } = await res.json();
        assert.equal(days.length, 14);
        const today = days[days.length - 1];
        const expectedDate = new Date().toISOString().slice(0, 10);
        assert.equal(today.date, expectedDate);
        for (const day of days) {
          assert.match(day.date, /^\d{4}-\d{2}-\d{2}$/);
          for (const key of ['registrations', 'checkins', 'questions', 'messages', 'sessions']) {
            assert.ok(Number.isInteger(day[key]) && day[key] >= 0, `${key} is a count`);
          }
        }
        assert.ok(today.registrations >= 1, 'today counts the new registration');
      } finally {
        await cleanupEvents();
      }
    });
  } finally {
    await cleanupUsers();
  }
});

test('ai-usage dashboard and ai-limits guardrails', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin');
      await pool.query(
        `insert into ai_usage (event_id, user_id, feature, model, prompt_tokens, completion_tokens, ok)
         values (null, $1, 'platform-25-test', 'test-model', 10, 5, true)`,
        [admin.user.id]
      );
      try {
        const res = await call(base, '/api/platform/ai-usage', { jar: admin.j });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.ok(body.limits && Number.isInteger(body.limits.daily_calls) && Number.isInteger(body.limits.per_user_daily));
        assert.ok(Number.isInteger(body.today.calls) && Number.isInteger(body.today.tokens));
        assert.equal(body.byDay.length, 14);
        const feature = body.byFeature.find((f) => f.feature === 'platform-25-test');
        assert.ok(feature, 'metered test feature is listed');
        assert.equal(feature.calls, 1);
        assert.equal(feature.tokens, 15);
        assert.ok(body.topUsers.some((u) => u.id === admin.user.id && u.calls === 1));

        // PUT /ai-limits validation: -1 and missing fields are rejected (>= 0)
        assert.equal((await call(base, '/api/platform/ai-limits', { method: 'PUT', jar: admin.j, body: { daily_calls: -1, per_user_daily: 10 } })).status, 400);
        assert.equal((await call(base, '/api/platform/ai-limits', { method: 'PUT', jar: admin.j, body: { daily_calls: 100 } })).status, 400);
        assert.equal((await call(base, '/api/platform/ai-limits', { method: 'PUT', jar: admin.j, body: { daily_calls: 10.5, per_user_daily: 10 } })).status, 400);

        const put = await call(base, '/api/platform/ai-limits', { method: 'PUT', jar: admin.j, body: { daily_calls: 100, per_user_daily: 10 } });
        assert.equal(put.status, 200);
        assert.deepEqual((await put.json()).limits, { scope: 'global', daily_calls: 100, per_user_daily: 10 });
        const after = await (await call(base, '/api/platform/ai-usage', { jar: admin.j })).json();
        assert.deepEqual(after.limits, { daily_calls: 100, per_user_daily: 10 });
      } finally {
        await pool.query(`delete from ai_usage where feature = 'platform-25-test'`);
        await pool.query(`update ai_limits set daily_calls = 500, per_user_daily = 30 where scope = 'global'`);
      }
    });
  } finally {
    await cleanupUsers();
  }
});

test('performance: uptime, db latency, per-route p50/p95, error rate', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin');
      // Seed a dominant route so it survives the dashboard's top-25 cut even
      // after the whole suite ran: 500 rows @4ms + one @16ms + one @100ms/500.
      // Expected aggregates: n=502, errors=1, p50=p95=4 (500/502 rows are 4ms),
      // max_ms=100 — fully deterministic.
      await pool.query(
        `insert into request_metrics (route, status, ms)
         select '/api/test/p25', 200, 4 from generate_series(1, 500)`
      );
      await pool.query(
        `insert into request_metrics (route, status, ms) values
           ('/api/test/p25', 200, 16), ('/api/test/p25', 500, 100)`
      );
      try {
        const res = await call(base, '/api/platform/performance', { jar: admin.j });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.ok(body.uptime_s >= 0);
        assert.ok(body.db_latency_ms >= 0);
        assert.ok(body.memory.rss_mb > 0);
        assert.ok(body.requests >= 500);
        assert.ok(body.error_rate >= 0 && body.error_rate <= 1);
        assert.ok(Number.isFinite(body.latency.p50) && Number.isFinite(body.latency.p95));

        const row = body.routes.find((r) => r.route === '/api/test/p25');
        assert.ok(row, 'seeded route is aggregated');
        assert.equal(row.n, 502);
        assert.equal(row.errors, 1);
        assert.ok(Math.abs(row.p50 - 4) < 0.01, `p50 of the seeded mix is 4 (got ${row.p50})`);
        assert.ok(Math.abs(row.p95 - 4) < 0.01, `p95 of the seeded mix is 4 (got ${row.p95})`);
        assert.equal(row.max_ms, 100);
      } finally {
        await pool.query(`delete from request_metrics where route = '/api/test/p25'`);
      }
    });
  } finally {
    await cleanupUsers();
  }
});

test('metrics middleware records /api requests and the ring buffer trims', async () => {
  const app = createApp({ pool });
  try {
    await withServer(app, async (base) => {
      const admin = await login(base, 'admin');
      assert.equal((await call(base, '/api/platform/plans', { jar: admin.j })).status, 200);
      // The middleware inserts on response finish (fire-and-forget): poll
      // briefly so a loaded machine cannot turn a fast insert into a flake.
      let recorded = null;
      for (let i = 0; i < 40 && !recorded; i++) {
        await sleep(50);
        const { rows } = await pool.query(
          `select status, ms from request_metrics where route = '/api/platform/plans' order by id desc limit 1`
        );
        recorded = rows[0] ?? null;
      }
      assert.ok(recorded, 'middleware recorded the request');
      assert.equal(recorded.status, 200);
      assert.ok(recorded.ms >= 0);

      // ring buffer: trimMetrics keeps exactly the newest 20k rows
      await pool.query(
        `insert into request_metrics (route, status, ms)
         select 'platform-25-trim', 200, 1 from generate_series(1, 20050)`
      );
      await trimMetrics(pool);
      const after = (await pool.query('select count(*)::int as n from request_metrics')).rows[0].n;
      assert.ok(after <= 20_000, `ring buffer trimmed to <= 20000 rows (got ${after})`);
      await pool.query(`delete from request_metrics where route = 'platform-25-trim'`);
    });
  } finally {
    await cleanupUsers();
  }
});
