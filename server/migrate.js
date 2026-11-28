// Applies SQL migrations from server/migrations/NNN_name.sql in filename order.
// Every applied file is recorded in schema_migrations and never re-run.
// Each file runs inside a transaction; a failing file leaves no trace.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const defaultMigrationsDir = fileURLToPath(new URL('./migrations/', import.meta.url));

// Advisory lock so concurrent app starts cannot apply migrations twice.
const MIGRATION_LOCK_ID = 728_911_002;

export async function runMigrations(pool, migrationsDir = defaultMigrationsDir) {
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    try {
      await client.query(
        'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())'
      );
      const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
      const applied = [];
      for (const file of files) {
        const { rowCount } = await client.query('select 1 from schema_migrations where name = $1', [file]);
        if (rowCount) continue;
        const sql = await readFile(join(migrationsDir, file), 'utf8');
        try {
          await client.query('begin');
          await client.query(sql);
          await client.query('insert into schema_migrations (name) values ($1)', [file]);
          await client.query('commit');
          applied.push(file);
        } catch (err) {
          await client.query('rollback');
          throw new Error(`Migration ${file} failed: ${err.message}`);
        }
      }
      return { applied };
    } finally {
      await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
    }
  } finally {
    client.release();
  }
}
