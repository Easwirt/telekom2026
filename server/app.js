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
import { createRegistrationsRouter } from './routes/registrations.js';
import { createCheckinSyncRouter } from './routes/checkin-sync.js';
import { createLiveRouter } from './routes/live.js';
import { createAdminEventsRouter } from './routes/admin-events.js';
import { createBuilderRouter } from './routes/builder.js';
import { createEditorRouter } from './routes/editor.js'; // task 31
import { createQuizRouter } from './routes/quiz.js';
import { createAiEventsRouter, createAdminAiRouter } from './routes/ai.js';
import { createAiStudioRouter } from './routes/ai-studio.js';
import { createChatRouter } from './routes/chat.js';
import { createStatsRouter } from './routes/stats.js';
import { createMapsRouter, uploadsStatic } from './routes/maps.js';
import { createMap3dRouter, threeVendorStatic } from './routes/map3d.js';
import { createAgendaRouter } from './routes/agenda.js';
import { createNotificationsRouter, createMePrefsRouter } from './routes/notifications.js';
import { createLifecycleRouter } from './routes/lifecycle.js';
import { createPagesAdminRouter } from './routes/pages-admin.js';
import { createQrRouter, createAdminQrRouter } from './routes/qr.js';
import { createMeetupsRouter } from './routes/meetups.js';
import { createCaptionsRouter } from './routes/captions.js';
import { createTripRouter } from './routes/trip.js';
import { createSpeakerRouter } from './routes/speaker.js';
import { createOpsRouter } from './routes/ops.js';
import { createPlatformRouter } from './routes/platform.js'; // task 25
import { createMetricsMiddleware } from './middleware/metrics.js'; // task 25
import { createFeedbackRouter } from './routes/feedback.js';
import { createRecapRouter } from './routes/recap.js';
import { createPrivacyRouter } from './routes/privacy.js'; // task 26
import { createSecurityMiddleware, parseTrustProxy } from './middleware/security.js'; // task 26
import { createTranscribeRouter, createSttStatusRouter, recordingsStatic } from './routes/transcribe.js'; // task 30

const publicDir = fileURLToPath(new URL('../public', import.meta.url));

// Express app factory. Separated from index.js so tests can start it on an
// ephemeral port with their own pool.
export function createApp({ pool, mailer } = {}) {
  const db = pool ?? createPool();
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY)); // task 26: off unless behind a proxy (Caddy)
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use(attachUser(db));
  app.use(createMetricsMiddleware(db)); // task 25: request_metrics ring buffer (before routers)
  app.use(createSecurityMiddleware(db)); // task 26: headers, rate limit, audit (before routers)

  app.get('/api/health', async (req, res) => {
    try {
      await db.query('select 1');
      res.status(200).json({ ok: true, db: true, version: pkg.version });
    } catch {
      res.status(503).json({ ok: false, db: false });
    }
  });

  app.use('/api/auth', createAuthRouter(db, { mailer }));
  app.use('/api', createPrivacyRouter(db)); // task 26: /api/me export+delete, /api/admin deletion-requests, audit, retention, sessions, backup
  app.use('/api/me', createMePrefsRouter(db));
  app.use('/api/platform', createPlatformRouter(db, { mailer })); // task 25: platform admin console (admin only)
  app.use('/api/users', createUsersRouter(db));
  app.use('/api/events', createEventsRouter(db));
  app.use('/api/events', createAiEventsRouter(db));
  app.use('/api/events', createCheckinRouter(db, { mailer }));
  app.use('/api/events', createRegistrationsRouter(db));
  app.use('/api/events', createQuizRouter(db));
  app.use('/api/events', createChatRouter(db));
  app.use('/api/events', createStatsRouter(db));
  app.use('/api/events', createMapsRouter(db));
  app.use('/api/events', createMap3dRouter(db));
  app.use('/api/events', createAgendaRouter(db));
  app.use('/api/events', createQrRouter(db)); // task 19, before live.js
  app.use('/api/events', createCheckinSyncRouter(db));
  // live.js guards only its own subpaths (questions, votes, reactions,
  // announcements), so mount order no longer matters for the routers above.
  // Task 16 re-implements /:slug/announcements with audience targeting and
  // owns the notification center — it must win over live.js by mount order.
  app.use('/api/events', createNotificationsRouter(db));
  app.use('/api/events', createMeetupsRouter(db));
  app.use('/api/events', createCaptionsRouter(db));
  app.use('/api/events', createTripRouter(db));
  app.use('/api/events', createSpeakerRouter(db)); // task 20
  app.use('/api/events', createOpsRouter(db)); // task 22: issues, staff portal data, moderation switch
  app.use('/api/events', createFeedbackRouter(db)); // task 24: ratings, survey, feedback summary
  app.use('/api/events', createRecapRouter(db)); // task 24: recap, photos, recordings
  app.use('/api/events', createTranscribeRouter(db)); // task 30: audio chunks, transcription, replays
  app.use('/api', createSttStatusRouter(db)); // task 30: GET /api/stt/status (admin)
  app.use('/uploads/recordings', recordingsStatic()); // task 30: replay media, inline + Range
  app.use('/api/events', createLiveRouter(db));
  app.use('/api/admin/events', createPagesAdminRouter(db)); // task 19 (mounted first: its admin/staff use() must not be shadowed by the admin-only routers below)
  app.use('/api/admin/events', createAdminEventsRouter(db));
  app.use('/api/admin/events', createLifecycleRouter(db)); // task 19
  app.use('/api/admin/events', createAdminQrRouter(db)); // task 19
  app.use('/api/admin/events', createBuilderRouter(db));
  app.use('/api/admin', createEditorRouter(db)); // task 31: templates, form-editor writes, AI edit assistant
  app.use('/api/admin/ai', createAdminAiRouter(db));
  app.use('/api/admin/ai', createAiStudioRouter(db)); // task 21
  app.use('/uploads', uploadsStatic());
  // three.js ES module build + addons for the 3D venue map (task 28).
  app.use('/vendor/three', threeVendorStatic());

  app.use(express.static(publicDir));

  // JSON error handler so API failures never return an HTML error page.
  // Known (4xx) errors keep their status; anything else is a 500.
  app.use((err, req, res, _next) => {
    // Malformed request bodies: express.json reports parse failures as a
    // 400 SyntaxError (type entity.parse.failed) — never a 500.
    const parseFailure =
      err?.type === 'entity.parse.failed' ||
      (err instanceof SyntaxError && (err.status ?? err.statusCode) === 400);
    if (parseFailure) {
      return res.status(400).json({ error: 'bad_json' });
    }
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error('[evvy] request failed:', err.message);
    res.status(status).json({ error: status === 500 ? 'internal_error' : 'bad_request' });
  });

  return app;
}
