// Notifications & preferences (task 16). This router re-implements
// GET/POST /:slug/announcements with audience targeting and wins over
// live.js by mount order (mounted BEFORE createLiveRouter; live.js code is
// untouched). Every route lists its required role: unauthenticated = 401,
// wrong role = 403.
import { Router } from 'express';
import { requireAuth, requireRole } from '../auth.js';
import { broadcast } from '../ws.js';
import {
  AUDIENCES,
  PREF_KEYS,
  diffSchedule,
  ensurePrefs,
  getPrefs,
  notifyUsers,
  setPrefs,
  summarizeChanges,
} from '../services/notify.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only this router's own subpaths pass through the shared guard (same
// lookahead technique as live.js so routers mounted around it stay public).
const NOTIF_PATH = /^\/([^/]+)\/(?:notifications|announcements)(?=$|[/?#])/;

// Fan-out queries per audience — each must select the user id as `id`.
function audienceQuery(audience, eventId) {
  switch (audience) {
    case 'staff':
      return { sql: `select id::text as id from users where role = 'staff'` };
    case 'speakers':
      return { sql: `select id::text as id from users where role = 'speaker'` };
    case 'registered':
      return { sql: 'select user_id::text as id from registrations where event_id = $1', params: [eventId] };
    case 'checked_in':
      return {
        sql: `select distinct r.user_id::text as id
                from registrations r
                join checkins c on c.registration_id = r.id
               where r.event_id = $1`,
        params: [eventId],
      };
    case 'all':
    default:
      return { sql: 'select id::text as id from users' };
  }
}

export function createNotificationsRouter(pool) {
  const router = Router();

  // Every notifications/announcements route needs a signed-in user and an
  // existing event.
  router.use(NOTIF_PATH, requireAuth, async (req, res, next) => {
    try {
      const slug = req.params[0] ?? '';
      const { rows } = await pool.query('select id, slug, name from events where slug = $1 limit 1', [slug]);
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  // ---- Notification center ---------------------------------------------

  router.get('/:slug/notifications', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select id, kind, title, body, link, created_at, read_at
           from notifications
          where user_id = $1 and event_id = $2
          order by created_at desc, id desc
          limit 200`,
        [req.user.id, req.event.id]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // Idempotent: marking an already-read notification is a 200, not an error.
  router.post('/:slug/notifications/:id/read', async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const { rows } = await pool.query(
        `update notifications set read_at = now()
          where id = $1 and user_id = $2 and event_id = $3 and read_at is null
         returning id, kind, title, body, link, created_at, read_at`,
        [id, req.user.id, req.event.id]
      );
      if (rows[0]) return res.json(rows[0]);
      const { rows: existing } = await pool.query(
        `select id, kind, title, body, link, created_at, read_at
           from notifications
          where id = $1 and user_id = $2 and event_id = $3`,
        [id, req.user.id, req.event.id]
      );
      if (!existing[0]) return res.status(404).json({ error: 'not_found' });
      res.json(existing[0]);
    } catch (err) {
      next(err);
    }
  });

  // Schedule-change hook (task 13 calls this after saving a new config).
  // Admin only. Body: { new | config } (the fresh EVENT_CONFIG) and optional
  // { old } — defaults: old = stored config, new = provided config.
  router.post('/:slug/notifications/schedule-changed', requireRole('admin'), async (req, res, next) => {
    try {
      const { rows: [stored] } = await pool.query('select config from events where id = $1', [req.event.id]);
      const oldConfig = req.body?.old ?? stored?.config ?? {};
      const newConfig = req.body?.new ?? req.body?.config ?? stored?.config ?? {};
      const changes = diffSchedule(oldConfig, newConfig);
      let notified = 0;
      if (changes.length > 0) {
        const created = await notifyUsers(pool, req.event.id, { sql: 'select id::text as id from users' }, {
          kind: 'schedule',
          title: req.event.name ? `${req.event.name}: schedule changed` : 'Schedule changed',
          body: summarizeChanges(changes),
          link: `/index.html?event=${encodeURIComponent(req.event.slug)}`,
        });
        notified = created.length;
      }
      res.json({ changed: changes.length > 0, changes, notified });
    } catch (err) {
      next(err);
    }
  });

  // ---- Announcements (re-implemented with audience targeting) -----------

  router.get('/:slug/announcements', async (req, res, next) => {
    try {
      const isOrganizer = req.user.role === 'admin' || req.user.role === 'staff';
      if (isOrganizer) {
        const { rows } = await pool.query(
          `select id, title, body, audience, created_at
             from announcements
            where event_id = $1
            order by created_at desc, id
            limit 100`,
          [req.event.id]
        );
        return res.json(rows);
      }
      const { rows } = await pool.query(
        `select a.id, a.title, a.body, a.audience, a.created_at
           from announcements a
          where a.event_id = $1
            and (
              a.audience = 'all'
              or (a.audience = 'staff' and $2 = 'staff')
              or (a.audience = 'speakers' and $2 = 'speaker')
              or (a.audience = 'registered' and exists (
                    select 1 from registrations r
                     where r.event_id = a.event_id and r.user_id = $3))
              or (a.audience = 'checked_in' and exists (
                    select 1
                      from registrations r
                      join checkins c on c.registration_id = r.id
                     where r.event_id = a.event_id and r.user_id = $3))
            )
          order by a.created_at desc, a.id
          limit 100`,
        [req.event.id, req.user.role, req.user.id]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:slug/announcements', requireRole('admin', 'staff'), async (req, res, next) => {
    try {
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
      const audience = req.body?.audience ?? 'all';
      if (title.length < 1 || title.length > 200) {
        return res.status(400).json({ error: 'invalid_title' });
      }
      if (body.length > 2000) return res.status(400).json({ error: 'invalid_body' });
      if (!AUDIENCES.includes(audience)) return res.status(400).json({ error: 'invalid_audience' });

      const { rows } = await pool.query(
        `insert into announcements (event_id, title, body, audience)
         values ($1, $2, $3, $4)
         returning id, title, body, audience, created_at`,
        [req.event.id, title, body, audience]
      );
      const announcement = rows[0];

      // Compat with live.js consumers: the event room still hears 'announcement'.
      broadcast(`event:${req.event.slug}`, 'announcement', { announcement });

      // Fan-out as kind 'general': each user's notify_general pref decides
      // delivery (quiet by default); notifyUsers pushes the WS copy.
      await notifyUsers(pool, req.event.id, audienceQuery(audience, req.event.id), {
        kind: 'general',
        title,
        body,
        link: `/index.html?event=${encodeURIComponent(req.event.slug)}`,
      });

      res.status(201).json(announcement);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// /api/me/preferences: read + update the signed-in user's own prefs.
export function createMePrefsRouter(pool) {
  const router = Router();

  router.get('/prefs', requireAuth, async (req, res, next) => {
    try {
      res.json(await ensurePrefs(pool, req.user.id));
    } catch (err) {
      next(err);
    }
  });

  router.put('/prefs', requireAuth, async (req, res, next) => {
    try {
      const patch = req.body ?? {};
      if (typeof patch !== 'object' || Array.isArray(patch)) {
        return res.status(400).json({ error: 'invalid_prefs' });
      }
      for (const key of PREF_KEYS) {
        if (patch[key] !== undefined && typeof patch[key] !== 'boolean') {
          return res.status(400).json({ error: 'invalid_prefs', key });
        }
      }
      await setPrefs(pool, req.user.id, patch);
      res.json(await getPrefs(pool, req.user.id));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
