import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { hashSecret, sessionCookieOptions } from '../auth.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:5432.
process.env.DATABASE_URL ||= resolveTestDbUrl();
// dev-login is exercised by these tests regardless of the host .env.
process.env.AUTH_DEV_LOGIN = '1';

const pool = createPool();
await runMigrations(pool);

// Fake mailer: records everything instead of talking SMTP.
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

function verifyToken(mailText) {
  const match = String(mailText).match(/\/api\/auth\/verify\?token=([A-Za-z0-9_-]+)/);
  assert.ok(match, 'mail text contains the verify link with a token');
  return match[1];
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

async function devLogin(base, email, jarHandle) {
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email }, jar: jarHandle });
  assert.equal(res.status, 200, `dev-login for ${email} succeeded`);
  return (await res.json()).user;
}

async function wipeUsers() {
  await pool.query('delete from users');
}

test('session cookie is Secure only when APP_BASE_URL is https', () => {
  const prev = process.env.APP_BASE_URL;
  try {
    process.env.APP_BASE_URL = 'https://evvy.example.com';
    assert.equal(sessionCookieOptions().secure, true);
    process.env.APP_BASE_URL = 'http://localhost:8080';
    assert.equal(sessionCookieOptions().secure, false);
    const opts = sessionCookieOptions();
    assert.equal(opts.httpOnly, true);
    assert.equal(opts.sameSite, 'lax');
  } finally {
    if (prev === undefined) delete process.env.APP_BASE_URL;
    else process.env.APP_BASE_URL = prev;
  }
});

test('magic link: first registered user becomes admin; token is single-use', async () => {
  const mailer = fakeMailer();
  try {
    await wipeUsers();
    await withServer(createApp({ pool, mailer }), async (base) => {
      const session = jar();
      const request = await call(base, '/api/auth/request', {
        method: 'POST',
        body: { email: 't03.first@example.com' },
        jar: session,
      });
      assert.equal(request.status, 202);
      assert.deepEqual(await request.json(), { ok: true });
      assert.equal(mailer.outbox.length, 1);
      assert.equal(mailer.outbox[0].to, 't03.first@example.com');

      const token = verifyToken(mailer.outbox[0].text);
      assert.notEqual(token, hashSecret(token), 'raw token is mailed, not the hash');

      const verify = await call(base, `/api/auth/verify?token=${token}`, { jar: session });
      assert.equal(verify.status, 302);
      assert.equal(verify.headers.get('location'), '/');
      const setCookie = verify.headers.getSetCookie()[0] ?? '';
      assert.match(setCookie, /evvy_sid=/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);

      const me = await call(base, '/api/auth/me', { jar: session });
      assert.equal(me.status, 200);
      const { user } = await me.json();
      assert.equal(user.email, 't03.first@example.com');
      assert.equal(user.role, 'admin', 'the very first registered user is admin');
      assert.equal(user.name, '');
      assert.equal(user.lang, 'en');
      assert.deepEqual(Object.keys(user).sort(), ['email', 'id', 'lang', 'name', 'role']);

      // Replaying the same link must not create a second session.
      const replay = jar();
      const replayVerify = await call(base, `/api/auth/verify?token=${token}`, { jar: replay });
      assert.equal(replayVerify.status, 302);
      assert.equal(replay.cookie, '', 'no session cookie on token replay');
      assert.equal((await call(base, '/api/auth/me', { jar: replay })).status, 401);

      // Unknown tokens never log in either.
      const unknown = jar();
      await call(base, '/api/auth/verify?token=does-not-exist', { jar: unknown });
      assert.equal(unknown.cookie, '');
      assert.equal((await call(base, '/api/auth/me', { jar: unknown })).status, 401);
    });
  } finally {
    await wipeUsers();
  }
});

test('dev-login: second user is attendee; role changes are admin-only', async () => {
  try {
    await wipeUsers();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      assert.equal((await devLogin(base, 't03.admin@example.com', admin)).role, 'admin');
      const attendee = jar();
      const bob = await devLogin(base, 't03.bob@example.com', attendee);
      assert.equal(bob.role, 'attendee', 'users after the first are attendees');

      const forbidden = await call(base, `/api/users/${bob.id}/role`, {
        method: 'PATCH',
        body: { role: 'staff' },
        jar: attendee,
      });
      assert.equal(forbidden.status, 403);

      const promoted = await call(base, `/api/users/${bob.id}/role`, {
        method: 'PATCH',
        body: { role: 'staff' },
        jar: admin,
      });
      assert.equal(promoted.status, 200);
      assert.equal((await promoted.json()).user.role, 'staff');

      assert.equal(
        (await call(base, `/api/users/${bob.id}/role`, { method: 'PATCH', body: { role: 'root' }, jar: admin })).status,
        400
      );
      assert.equal(
        (
          await call(base, '/api/users/00000000-0000-0000-0000-000000000000/role', {
            method: 'PATCH',
            body: { role: 'staff' },
            jar: admin,
          })
        ).status,
        404
      );
      assert.equal(
        (await call(base, `/api/users/not-a-uuid/role`, { method: 'PATCH', body: { role: 'staff' }, jar: admin })).status,
        400
      );

      assert.equal((await call(base, '/api/users', { jar: attendee })).status, 403);
      assert.equal((await call(base, '/api/users')).status, 401);
      const list = await call(base, '/api/users', { jar: admin });
      assert.equal(list.status, 200);
      const users = await list.json();
      assert.ok(users.length >= 2);
      assert.deepEqual(Object.keys(users[0]).sort(), ['created_at', 'email', 'id', 'lang', 'name', 'role']);
    });
  } finally {
    await wipeUsers();
  }
});

test('PATCH /api/auth/me updates name and lang and validates input', async () => {
  try {
    await wipeUsers();
    await withServer(createApp({ pool }), async (base) => {
      const session = jar();
      await devLogin(base, 't03.me@example.com', session);

      const patched = await call(base, '/api/auth/me', {
        method: 'PATCH',
        body: { name: 'BobTester', lang: 'sk' },
        jar: session,
      });
      assert.equal(patched.status, 200);
      const { user } = await patched.json();
      assert.equal(user.name, 'BobTester');
      assert.equal(user.lang, 'sk');

      assert.equal((await call(base, '/api/auth/me', { jar: session })).status, 200);

      assert.equal((await call(base, '/api/auth/me', { method: 'PATCH', body: { lang: 'xx' }, jar: session })).status, 400);
      assert.equal((await call(base, '/api/auth/me', { method: 'PATCH', body: { name: '' }, jar: session })).status, 400);
      assert.equal((await call(base, '/api/auth/me', { method: 'PATCH', body: { name: 'X' } })).status, 401);
    });
  } finally {
    await wipeUsers();
  }
});

test('POST /api/auth/logout invalidates the session server-side', async () => {
  try {
    await wipeUsers();
    await withServer(createApp({ pool }), async (base) => {
      const session = jar();
      await devLogin(base, 't03.out@example.com', session);
      assert.equal((await call(base, '/api/auth/me', { jar: session })).status, 200);

      const logout = await call(base, '/api/auth/logout', { method: 'POST', jar: session });
      assert.equal(logout.status, 200);
      assert.deepEqual(await logout.json(), { ok: true });
      assert.equal((await call(base, '/api/auth/me', { jar: session })).status, 401);
    });
  } finally {
    await wipeUsers();
  }
});

test('POST /api/auth/dev-login is disabled unless AUTH_DEV_LOGIN=1', async () => {
  const prev = process.env.AUTH_DEV_LOGIN;
  delete process.env.AUTH_DEV_LOGIN;
  try {
    await withServer(createApp({ pool }), async (base) => {
      const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email: 't03.off@example.com' } });
      assert.equal(res.status, 404);
    });
  } finally {
    process.env.AUTH_DEV_LOGIN = prev;
  }
});

test('rate limit: 6th /api/auth/request for one email in 15 min gets 429; /me 401; health public', async () => {
  await withServer(createApp({ pool, mailer: fakeMailer() }), async (base) => {
    const email = 't03.rl@example.com';
    for (let i = 0; i < 5; i++) {
      const res = await call(base, '/api/auth/request', { method: 'POST', body: { email } });
      assert.equal(res.status, 202);
    }
    const sixth = await call(base, '/api/auth/request', { method: 'POST', body: { email } });
    assert.equal(sixth.status, 429);

    // Other emails keep their own budget; junk stays a 400.
    assert.equal(
      (await call(base, '/api/auth/request', { method: 'POST', body: { email: 't03.other@example.com' } })).status,
      202
    );
    assert.equal((await call(base, '/api/auth/request', { method: 'POST', body: { email: 'nope' } })).status, 400);

    // Anonymous requests: 401 for /me, /api/health stays public.
    assert.equal((await call(base, '/api/auth/me')).status, 401);
    assert.equal((await call(base, '/api/health')).status, 200);
  });
});

test('verify rejects expired tokens without creating a session', async () => {
  try {
    await wipeUsers();
    await pool.query(
      `insert into login_tokens (token_hash, email, expires_at)
       values ($1, 't03.exp@example.com', now() - interval '1 second')`,
      [hashSecret('t03-expired-token')]
    );
    await withServer(createApp({ pool }), async (base) => {
      const session = jar();
      const res = await call(base, '/api/auth/verify?token=t03-expired-token', { jar: session });
      assert.equal(res.status, 302);
      assert.equal(session.cookie, '', 'expired token sets no cookie');
      assert.equal((await call(base, '/api/auth/me', { jar: session })).status, 401);
    });
  } finally {
    await pool.query(`delete from login_tokens where email = 't03.exp@example.com'`);
    await wipeUsers();
  }
});

test('users table is empty after the suite', async () => {
  const { rows } = await pool.query('select count(*)::int as count from users');
  assert.equal(rows[0].count, 0, 'tests leave no users behind');
  await pool.end();
});
