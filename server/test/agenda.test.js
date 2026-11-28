import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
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

async function devLogin(base, email, jarHandle) {
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email }, jar: jarHandle });
  assert.equal(res.status, 200, `dev-login for ${email} succeeded`);
  return (await res.json()).user;
}

async function wipe() {
  await pool.query('delete from agenda_items');
  await pool.query('delete from users');
}

test('agenda: guests get 401 everywhere; unknown event 404', async () => {
  await withServer(createApp({ pool }), async (base) => {
    assert.equal((await call(base, '/api/events/tech-forward/agenda')).status, 401);
    assert.equal(
      (await call(base, '/api/events/tech-forward/agenda/b1', { method: 'PUT', body: { plan: 'B' } })).status,
      401
    );
    assert.equal((await call(base, '/api/events/tech-forward/agenda/b1', { method: 'DELETE' })).status, 401);
    assert.equal(
      (await call(base, '/api/events/tech-forward/agenda/merge', { method: 'POST', body: { items: [] } })).status,
      401
    );
  });
});

test('agenda: PUT upserts plan + note, GET lists them scoped to the user', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't14.admin@example.com', admin);

      const empty = await call(base, '/api/events/tech-forward/agenda', { jar: admin });
      assert.equal(empty.status, 200);
      assert.deepEqual(await empty.json(), []);

      const put = await call(base, '/api/events/tech-forward/agenda/b1', {
        method: 'PUT',
        body: { plan: 'B', note: 'ask about GPUs' },
        jar: admin,
      });
      assert.equal(put.status, 200);
      const item = await put.json();
      assert.deepEqual(item, {
        session_id: 'b1',
        plan: 'B',
        note: 'ask about GPUs',
        created_at: item.created_at,
      });

      const list = await call(base, '/api/events/tech-forward/agenda', { jar: admin });
      assert.equal(list.status, 200);
      const items = await list.json();
      assert.equal(items.length, 1);
      assert.equal(items[0].session_id, 'b1');
      assert.equal(items[0].plan, 'B');
      assert.equal(items[0].note, 'ask about GPUs');

      // Second item defaults to plan A / empty note.
      const put2 = await call(base, '/api/events/tech-forward/agenda/main', {
        method: 'PUT',
        body: {},
        jar: admin,
      });
      assert.equal(put2.status, 200);
      const item2 = await put2.json();
      assert.equal(item2.plan, 'A');
      assert.equal(item2.note, '');
      assert.equal((await (await call(base, '/api/events/tech-forward/agenda', { jar: admin })).json()).length, 2);

      // A different account sees none of it.
      const other = jar();
      await devLogin(base, 't14.other@example.com', other);
      const otherList = await call(base, '/api/events/tech-forward/agenda', { jar: other });
      assert.equal(otherList.status, 200);
      assert.deepEqual(await otherList.json(), [], 'agenda items are private per user');

      // Overwriting the same session replaces plan + note, never duplicates.
      await call(base, '/api/events/tech-forward/agenda/b1', {
        method: 'PUT',
        body: { plan: 'A', note: 'changed' },
        jar: admin,
      });
      const again = await (await call(base, '/api/events/tech-forward/agenda', { jar: admin })).json();
      assert.equal(again.length, 2);
      assert.equal(again.find((i) => i.session_id === 'b1').note, 'changed');
    });
  } finally {
    await wipe();
  }
});

test('agenda: unknown event, unknown session and invalid bodies are rejected', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't14.valid@example.com', admin);

      assert.equal((await call(base, '/api/events/no-such-event/agenda', { jar: admin })).status, 404);
      assert.equal(
        (await call(base, '/api/events/tech-forward/agenda/nope', { method: 'PUT', body: {}, jar: admin })).status,
        404
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/agenda/nope', { method: 'DELETE', jar: admin })).status,
        404
      );
      assert.equal(
        (
          await call(base, '/api/events/tech-forward/agenda/merge', {
            method: 'POST',
            body: { items: [{ session_id: 'nope' }] },
            jar: admin,
          })
        ).status,
        404
      );

      assert.equal(
        (await call(base, '/api/events/tech-forward/agenda/b1', { method: 'PUT', body: { plan: 'C' }, jar: admin })).status,
        400
      );
      assert.equal(
        (
          await call(base, '/api/events/tech-forward/agenda/b1', {
            method: 'PUT',
            body: { note: 'x'.repeat(2001) },
            jar: admin,
          })
        ).status,
        400
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/agenda/b1', { method: 'PUT', body: { plan: 7 }, jar: admin })).status,
        400
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/agenda/merge', { method: 'POST', body: {}, jar: admin })).status,
        400
      );
      assert.equal(
        (
          await call(base, '/api/events/tech-forward/agenda/merge', {
            method: 'POST',
            body: { items: [{ session_id: 'b1', plan: 'Z' }] },
            jar: admin,
          })
        ).status,
        400
      );
    });
  } finally {
    await wipe();
  }
});

test('agenda: DELETE removes the item; delete is idempotent while the session exists', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't14.del@example.com', admin);
      await call(base, '/api/events/tech-forward/agenda/b1', { method: 'PUT', body: { plan: 'B' }, jar: admin });

      const del = await call(base, '/api/events/tech-forward/agenda/b1', { method: 'DELETE', jar: admin });
      assert.equal(del.status, 200);
      assert.deepEqual(await del.json(), { ok: true });
      assert.deepEqual(await (await call(base, '/api/events/tech-forward/agenda', { jar: admin })).json(), []);

      // The session b1 still exists in the event, so a second delete is a no-op 200.
      assert.equal((await call(base, '/api/events/tech-forward/agenda/b1', { method: 'DELETE', jar: admin })).status, 200);
    });
  } finally {
    await wipe();
  }
});

test('agenda: merge folds guest items into the account and returns the merged list', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't14.merge@example.com', admin);

      // Server already has one item; the guest brings an old local copy of it
      // plus a new one — guest wins on conflicts.
      await call(base, '/api/events/tech-forward/agenda/main', {
        method: 'PUT',
        body: { plan: 'A', note: 'server version' },
        jar: admin,
      });
      const merged = await call(base, '/api/events/tech-forward/agenda/merge', {
        method: 'POST',
        body: {
          items: [
            { session_id: 'main', plan: 'B', note: 'guest version' },
            { session_id: 'lunch', note: 'skip dessert' },
          ],
        },
        jar: admin,
      });
      assert.equal(merged.status, 200);
      const items = await merged.json();
      assert.equal(items.length, 2);
      assert.deepEqual(
        items.map((i) => [i.session_id, i.plan, i.note]).sort((a, b) => a[0].localeCompare(b[0])),
        [
          ['lunch', 'A', 'skip dessert'],
          ['main', 'B', 'guest version'],
        ]
      );

      // Merging twice is stable (upsert, no duplicates).
      const again = await call(base, '/api/events/tech-forward/agenda/merge', {
        method: 'POST',
        body: { items: [{ session_id: 'main', plan: 'B', note: 'guest version' }] },
        jar: admin,
      });
      assert.equal(again.status, 200);
      assert.equal((await again.json()).length, 2);

      // The other-user isolation still holds after a merge.
      const other = jar();
      await devLogin(base, 't14.merge2@example.com', other);
      assert.deepEqual(await (await call(base, '/api/events/tech-forward/agenda', { jar: other })).json(), []);
    });
  } finally {
    await wipe();
  }
});

test('agenda: users table is empty after the suite', async () => {
  await wipe();
  const { rows } = await pool.query('select count(*)::int as count from users');
  assert.equal(rows[0].count, 0, 'tests leave no users behind');
  await pool.end();
});
