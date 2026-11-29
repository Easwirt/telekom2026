import { config } from './config.js';
import { createPool } from './db.js';
import { runMigrations } from './migrate.js';
import { seedFromEventFile } from './seed.js';
import { seedMap3d } from './seed-map3d.js';
import { seedDemoReplay } from './seed-transcribe.js';
import { createApp } from './app.js';
import { attachWs } from './ws.js';
import { startReminders } from './services/reminders.js';

try {
  // Production must never run with a missing or default session secret:
  // cookies are signed with it, so it is the root of trust for sessions.
  if (
    config.env === 'production' &&
    (!config.sessionSecret || config.sessionSecret === 'change-me')
  ) {
    console.error(
      '[evvy] refusing to start: NODE_ENV=production requires a strong SESSION_SECRET ' +
        '(openssl rand -hex 32). The dev default is not allowed.'
    );
    process.exit(1);
  }

  const pool = createPool(config.databaseUrl);
  const { applied } = await runMigrations(pool);
  if (applied.length > 0) console.log(`[evvy] applied migrations: ${applied.join(', ')}`);

  const seed = await seedFromEventFile(pool);
  if (seed.seeded) console.log(`[evvy] seeded event "${seed.event.slug}" from public/event.js`);

  // Task 28: 2-floor demo (stairs + elevator) so the 3D map is demonstrable.
  const m3 = await seedMap3d(pool);
  if (m3.seeded) console.log(`[evvy] seeded 3D demo floors for event "${m3.slug}"`);

  // Task 30: a seeded demo replay so /replay.html is demonstrable out of the box.
  const replay = await seedDemoReplay(pool);
  if (replay.seeded) console.log(`[evvy] seeded demo replay for "${replay.slug}"/b1 (rec ${replay.recId})`);

  const app = createApp({ pool });
  const server = app.listen(config.port, () => {
    console.log(`[evvy] listening on http://0.0.0.0:${config.port}`);
  });
  attachWs(server, { pool });
  startReminders(pool); // task 16: bookmark reminders (in-process mock, no job queue)

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      console.log(`[evvy] ${signal} received, shutting down`);
      server.closeAllConnections?.();
      server.close(() => {
        pool.end().finally(() => process.exit(0));
      });
    });
  }
} catch (err) {
  console.error('[evvy] failed to start:', err.message);
  process.exit(1);
}
