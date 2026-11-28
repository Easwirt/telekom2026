// Resolves the connection string for tests running on the host.
// Tests run against a dedicated `${POSTGRES_DB}_test` database so `npm test`
// never touches dev data. On first import (top-level await, before any test
// code of the importing file runs) this module:
//   1. resolves the dev URL from an explicit local DATABASE_URL, then .env
//      (same file docker compose loads), then the documented dev defaults;
//   2. rewrites the database name to `<name>_test`;
//   3. creates that database if missing;
//   4. applies migrations and seeds the event from public/event.js on it.
// The host port comes from DB_PORT (see .env.example) so tests never assume a
// hard-coded port. Secrets are never logged.
import pg from 'pg';
import { runMigrations } from '../migrate.js';
import { seedFromEventFile } from '../seed.js';

const LOCAL = /@(localhost|127\.0\.0\.1)[:,/]/;
const TEST_SUFFIX = '_test';

function baseDevUrl() {
  if (LOCAL.test(process.env.DATABASE_URL ?? '')) return process.env.DATABASE_URL;
  try {
    process.loadEnvFile();
  } catch {
    // no .env file — fall through to dev defaults
  }
  if (LOCAL.test(process.env.DATABASE_URL ?? '')) return process.env.DATABASE_URL;
  const user = encodeURIComponent(process.env.POSTGRES_USER || 'evvy');
  const password = encodeURIComponent(process.env.POSTGRES_PASSWORD || 'evvy');
  const database = encodeURIComponent(process.env.POSTGRES_DB || 'evvy');
  const port = Number(process.env.DB_PORT) || 5432;
  return `postgres://${user}:${password}@localhost:${port}/${database}`;
}

function toTestUrl(url) {
  const parsed = new URL(url);
  const db = decodeURIComponent(parsed.pathname.replace(/^\//, '')) || 'evvy';
  if (db.endsWith(TEST_SUFFIX)) return url;
  parsed.pathname = `/${encodeURIComponent(db + TEST_SUFFIX)}`;
  return parsed.toString();
}

function databaseName(url) {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, '')) || 'evvy';
}

// CREATE DATABASE cannot run inside a transaction: connect to the dev
// database (the compose bootstrap superuser owns it) and create the twin.
async function ensureDatabaseExists(baseUrl, testName) {
  const client = new pg.Client({ connectionString: baseUrl });
  await client.connect();
  try {
    const { rowCount } = await client.query('select 1 from pg_database where datname = $1', [testName]);
    if (!rowCount) {
      try {
        await client.query(`create database "${testName.replaceAll('"', '""')}"`);
      } catch (err) {
        if (err?.code !== '42P04') throw err; // created concurrently — fine
      }
    }
  } finally {
    await client.end();
  }
}

async function prepareTestDb() {
  const devUrl = baseDevUrl();
  const url = toTestUrl(devUrl);
  await ensureDatabaseExists(devUrl, databaseName(url));

  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    await runMigrations(pool);
    await seedFromEventFile(pool);
  } finally {
    await pool.end();
  }
  return url;
}

const readyUrl = await prepareTestDb();

// Force the resolved test URL into the environment: process.loadEnvFile()
// above (or the caller's shell) may have left a dev DATABASE_URL behind, and
// the test files only do `process.env.DATABASE_URL ||= resolveTestDbUrl()`.
// Assigning here guarantees every pool in the test process uses <db>_test.
process.env.DATABASE_URL = readyUrl;

export function resolveTestDbUrl() {
  return readyUrl;
}
