// Seeds the database from public/event.js (task 02). The file is evaluated in
// a `vm` sandbox exposing an empty `window`, then imported as the event with
// slug "tech-forward" — but only while the events table is completely empty,
// so restarts and concurrent app starts never duplicate data.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { importEventConfig } from './services/eventConfig.js';

export const defaultEventJsPath = fileURLToPath(new URL('../public/event.js', import.meta.url));
export const DEFAULT_SEED_SLUG = 'tech-forward';

export function loadEventConfigFile(eventJsPath = defaultEventJsPath) {
  const code = readFileSync(eventJsPath, 'utf8');
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'event.js' });
  const config = sandbox.window.EVENT_CONFIG;
  if (!config || typeof config !== 'object') {
    throw new Error(`${eventJsPath} did not define window.EVENT_CONFIG`);
  }
  // Clone out of the vm realm (vm objects have sandbox prototypes, which break
  // deepStrictEqual) and normalise to plain JSON, mirroring event.js's role
  // as a JSON config.
  return JSON.parse(JSON.stringify(config));
}

export async function seedFromEventFile(pool, { eventFile, slug = DEFAULT_SEED_SLUG } = {}) {
  const { rows } = await pool.query('select count(*)::int as count from events');
  if (rows[0].count > 0) return { seeded: false, reason: 'events table is not empty' };
  const config = loadEventConfigFile(eventFile);
  const event = await importEventConfig(pool, config, { slug, status: 'published' });
  return { seeded: true, event };
}
