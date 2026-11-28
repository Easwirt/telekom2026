// Resolves the connection string for tests running on the host.
// Precedence: an explicitly exported local DATABASE_URL, then .env
// (same file docker compose loads), then the documented dev defaults.
// When .env's DATABASE_URL points at the docker network host `db`, it is
// rebuilt for localhost from the POSTGRES_* values. Secrets are never logged.
const LOCAL = /@(localhost|127\.0\.0\.1)[:,/]/;

export function resolveTestDbUrl() {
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
  return `postgres://${user}:${password}@localhost:5432/${database}`;
}
