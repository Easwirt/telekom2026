import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { resolveTestDbUrl } from './db-url.js';
import { loadEventConfigFile, seedFromEventFile } from '../seed.js';
import { importEventConfig, getEventConfig } from '../services/eventConfig.js';

// npm test runs on the host; docker compose exposes the db on localhost:5432.
process.env.DATABASE_URL ||= resolveTestDbUrl();

const config = loadEventConfigFile();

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

test('importEventConfig/getEventConfig round trip deep-equals public/event.js', async () => {
  const pool = createPool();
  const slug = `test-rt-${randomUUID().slice(0, 8)}`;
  try {
    const imported = await importEventConfig(pool, config, { slug, status: 'published' });
    assert.equal(imported.slug, slug);
    assert.equal(imported.status, 'published');

    const rebuilt = await getEventConfig(pool, slug);
    assert.deepEqual(rebuilt, config);

    // getEventConfig also accepts the event id.
    assert.deepEqual(await getEventConfig(pool, String(imported.id)), config);

    const counts = await pool.query(
      `select
         (select count(*) from rooms where event_id = $1) as rooms,
         (select count(*) from speakers where event_id = $1) as speakers,
         (select count(*) from sessions where event_id = $1) as sessions,
         (select count(*) from config_announcements where event_id = $1) as announcements,
         (select count(*) from people where event_id = $1) as people`,
      [imported.id]
    );
    assert.deepEqual(counts.rows[0], {
      rooms: String(config.rooms.length),
      speakers: String(config.speakers.length),
      sessions: String(config.sessions.length),
      announcements: String(config.announcements.length),
      people: String(config.people.length),
    });

    await pool.query('delete from events where slug = $1', [slug]);
    assert.equal(await getEventConfig(pool, slug), null);
  } finally {
    await pool.query('delete from events where slug = $1', [slug]);
    await pool.end();
  }
});

test('GET /api/events lists published events with {id,slug,name,date}', async () => {
  const pool = createPool();
  await seedFromEventFile(pool);
  const draftSlug = `test-draft-${randomUUID().slice(0, 8)}`;
  try {
    await importEventConfig(pool, config, { slug: draftSlug, status: 'draft' });
    await withServer(createApp({ pool }), async (base) => {
      const res = await fetch(`${base}/api/events`);
      assert.equal(res.status, 200);
      const events = await res.json();
      assert.ok(Array.isArray(events));
      assert.ok(events.length >= 1, 'at least one published event');
      for (const event of events) {
        assert.deepEqual(Object.keys(event).sort(), ['date', 'id', 'name', 'slug']);
      }
      assert.ok(events.some((e) => e.slug === 'tech-forward'), 'tech-forward is listed');
      assert.ok(!events.some((e) => e.slug === draftSlug), 'draft events are hidden');
    });
  } finally {
    await pool.query('delete from events where slug = $1', [draftSlug]);
    await pool.end();
  }
});

test('GET /api/events/tech-forward/config returns the event.js config; unknown slug 404s', async () => {
  const pool = createPool();
  await seedFromEventFile(pool);
  try {
    await withServer(createApp({ pool }), async (base) => {
      const res = await fetch(`${base}/api/events/tech-forward/config`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), config);

      const missing = await fetch(`${base}/api/events/nope/config`);
      assert.equal(missing.status, 404);
      assert.deepEqual(await missing.json(), { error: 'not_found' });
    });
  } finally {
    await pool.end();
  }
});

test('seedFromEventFile seeds only when events is empty and is idempotent', async () => {
  // Runs on a throwaway <db>_seed database: the test needs an EMPTY events
  // table, and wiping the shared <db>_test one would race with the other
  // test files that `node --test` runs in parallel (they create their own
  // events with random slugs and would lose them mid-test).
  const shared = new URL(process.env.DATABASE_URL);
  const baseName = decodeURIComponent(shared.pathname.replace(/^\//, ''));
  const scratchName = `${baseName}-seed`;
  shared.pathname = `/${scratchName}`;
  const scratchUrl = shared.toString();

  const dropCreate = async (sql) => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    try { await admin.query(sql); } finally { await admin.end(); }
  };
  await dropCreate(`drop database if exists "${scratchName}"`);
  await dropCreate(`create database "${scratchName}"`);

  const pool = new pg.Pool({ connectionString: scratchUrl, max: 2 });
  try {
    await runMigrations(pool);

    const first = await seedFromEventFile(pool);
    assert.equal(first.seeded, true);
    assert.equal(first.event.slug, 'tech-forward');
    assert.equal(first.event.status, 'published');

    const { rows } = await pool.query('select count(*)::int as count from events');
    assert.equal(rows[0].count, 1);

    const second = await seedFromEventFile(pool);
    assert.equal(second.seeded, false);
    const after = await pool.query('select count(*)::int as count from events');
    assert.equal(after.rows[0].count, 1);

    const seeded = await pool.query(
      `select
         (select count(*) from sessions s join events e on e.id = s.event_id where e.slug = 'tech-forward') as sessions,
         (select count(*) from rooms r join events e on e.id = r.event_id where e.slug = 'tech-forward') as rooms,
         (select count(*) from speakers sp join events e on e.id = sp.event_id where e.slug = 'tech-forward') as speakers`
    );
    assert.deepEqual(seeded.rows[0], {
      sessions: String(config.sessions.length),
      rooms: String(config.rooms.length),
      speakers: String(config.speakers.length),
    });
  } finally {
    await pool.end();
    await dropCreate(`drop database if exists "${scratchName}"`).catch(() => {});
  }
});
