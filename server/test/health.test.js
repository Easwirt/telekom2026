import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import pg from 'pg';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:5432.
process.env.DATABASE_URL ||= resolveTestDbUrl();

const pkgVersion = (await import('../../package.json', { with: { type: 'json' } })).default.version;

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

test('GET /api/health returns 200 {ok:true,db:true,version} when the DB is reachable', async () => {
  const pool = createPool();
  try {
    await withServer(createApp({ pool }), async (base) => {
      const res = await fetch(`${base}/api/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body, { ok: true, db: true, version: pkgVersion });
    });
  } finally {
    await pool.end();
  }
});

test('GET /api/health returns 503 {ok:false,db:false} when the DB is unreachable', async () => {
  const dead = new pg.Pool({ connectionString: 'postgres://evvy:evvy@127.0.0.1:1/evvy', max: 1 });
  try {
    await withServer(createApp({ pool: dead }), async (base) => {
      const res = await fetch(`${base}/api/health`);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { ok: false, db: false });
    });
  } finally {
    await dead.end();
  }
});

test('GET / serves the frontend shell from public/', async () => {
  const pool = createPool();
  try {
    await withServer(createApp({ pool }), async (base) => {
      const res = await fetch(`${base}/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/html/);
      assert.match(await res.text(), /<title>Evvy<\/title>/);
    });
  } finally {
    await pool.end();
  }
});
