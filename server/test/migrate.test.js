import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrations } from '../migrate.js';
import { createPool } from '../db.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:5432.
process.env.DATABASE_URL ||= resolveTestDbUrl();

test('runMigrations applies 001_init.sql, is idempotent and creates app_meta', async () => {
  const pool = createPool();
  try {
    await runMigrations(pool);
    const { rows } = await pool.query('select name from schema_migrations order by name');
    assert.ok(rows.some((r) => r.name === '001_init.sql'), '001_init.sql is recorded');

    const second = await runMigrations(pool);
    assert.deepEqual(second.applied, []);

    await pool.query("insert into app_meta (key, value) values ('migrate_test_probe', '1')");
    const probe = await pool.query("select value from app_meta where key = 'migrate_test_probe'");
    assert.equal(probe.rows[0].value, '1');
    await pool.query("delete from app_meta where key = 'migrate_test_probe'");
  } finally {
    await pool.end();
  }
});

test('runMigrations applies files in order and rolls back a failing file completely', async () => {
  const pool = createPool();
  const dir = await mkdtemp(join(tmpdir(), 'evvy-migrations-'));
  try {
    await writeFile(join(dir, '901_step1.sql'), "insert into app_meta (key, value) values ('mtest_step1', 'one'); insert into app_meta (key, value) values ('mtest_step2', 'two');");
    await writeFile(join(dir, '911_step2.sql'), "insert into app_meta (key, value) values ('mtest_step3', 'three');");
    await writeFile(join(dir, '921_broken.sql'), "insert into app_meta (key, value) values ('mtest_step4', 'four'); this is not valid sql;");

    await assert.rejects(() => runMigrations(pool, dir), /921_broken\.sql failed/);

    // Steps 1-3 applied (in filename order), broken file fully rolled back
    // (no mtest_step4, no schema_migrations entry for it).
    const meta = await pool.query("select key from app_meta where key like 'mtest_%' order by key");
    assert.deepEqual(meta.rows.map((r) => r.key), ['mtest_step1', 'mtest_step2', 'mtest_step3']);

    const recorded = await pool.query("select name from schema_migrations where name like '9%' order by name");
    assert.deepEqual(
      recorded.rows.map((r) => r.name),
      ['901_step1.sql', '911_step2.sql']
    );
  } finally {
    await pool.query("delete from app_meta where key like 'mtest_%'");
    await pool.query("delete from schema_migrations where name like '9%'");
    await rm(dir, { recursive: true, force: true });
    await pool.end();
  }
});
