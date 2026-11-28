import express from 'express';
import cookieParser from 'cookie-parser';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { createPool } from './db.js';
import { attachUser } from './auth.js';
import { createAuthRouter } from './routes/auth.js';
import { createUsersRouter } from './routes/users.js';
import { createEventsRouter } from './routes/events.js';
import { createCheckinRouter } from './routes/checkin.js';
import { createLiveRouter } from './routes/live.js';
import { createAdminEventsRouter } from './routes/admin-events.js';
import { createQuizRouter } from './routes/quiz.js';
import { createAiEventsRouter, createAdminAiRouter } from './routes/ai.js';
import { createChatRouter } from './routes/chat.js';
import { createStatsRouter } from './routes/stats.js';
import { createMapsRouter, uploadsStatic } from './routes/maps.js';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));

// Express app factory. Separated from index.js so tests can start it on an
// ephemeral port with their own pool.
export function createApp({ pool, mailer } = {}) {
  const db = pool ?? createPool();
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use(attachUser(db));

  app.get('/api/health', async (req, res) => {
    try {
      await db.query('select 1');
      res.status(200).json({ ok: true, db: true, version: pkg.version });
    } catch {
      res.status(503).json({ ok: false, db: false });
    }
  });

  app.use('/api/auth', createAuthRouter(db, { mailer }));
  app.use('/api/users', createUsersRouter(db));
  app.use('/api/events', createEventsRouter(db));
  // AI (task 08) before quiz/checkin/live: live.js guards ALL /:slug paths,
  // and the public pages read plus /quizzes/ai must not hit that guard.
  app.use('/api/events', createAiEventsRouter(db));
  app.use('/api/events', createCheckinRouter(db, { mailer }));
  // Quiz/chat before live: live.js guards ALL /:slug paths with requireAuth,
  // while quizzes/active, results, leaderboard and the big-screen reads must
  // stay public. Both routers here are path-scoped, so live still sees
  // everything they do not handle.
  app.use('/api/events', createQuizRouter(db));
  app.use('/api/events', createChatRouter(db));
  // Stats before live: live.js guards all /:slug paths with requireAuth, and
  // stats has its own admin-only guard (task 10).
  app.use('/api/events', createStatsRouter(db));
  // Maps before live: live.js guards all /:slug paths with requireAuth (task 09).
  app.use('/api/events', createMapsRouter(db));
  app.use('/api/events', createLiveRouter(db));
  app.use('/api/admin/events', createAdminEventsRouter(db));
  app.use('/api/admin/ai', createAdminAiRouter(db));
  app.use('/uploads', uploadsStatic());

  app.use(express.static(publicDir));

  // JSON error handler so API failures never return an HTML error page.
  // Known (4xx) errors keep their status; anything else is a 500.
  app.use((err, req, res, _next) => {
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error('[evvy] request failed:', err.message);
    res.status(status).json({ error: status === 500 ? 'internal_error' : 'bad_request' });
  });

  return app;
}
