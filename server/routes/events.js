// Public event API (task 02): read-only listing and config export.
// Task 19 adds draft protection here: this is the FIRST /api/events router,
// so a router.use guard also runs for every later /api/events router (pages,
// map, live, …) before its own handlers. Everything public for a draft event
// answers 404 unless the caller is admin/staff (preview); the ?preview=1
// flag is only honoured for admin/staff and never grants access by itself.
import { Router } from 'express';
import { getEventConfig, listPublishedEvents } from '../services/eventConfig.js';

export function createEventsRouter(pool) {
  const router = Router();

  // Express 5 use-layers must NOT consume the trailing slash in the match
  // (a consumed '/' would leave "config" as the remainder and reject the
  // prefix match), hence the lookahead instead of (?:\/|$).
  router.use(/^\/([^/]+)(?=\/|$)/, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select status from events where slug = $1 or id::text = $1 limit 1',
        [req.params[0]]
      );
      if (rows[0]?.status === 'draft') {
        const role = req.user?.role;
        if (role !== 'admin' && role !== 'staff') {
          return res.status(404).json({ error: 'not_found' });
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get('/', async (req, res, next) => {
    try {
      res.json(await listPublishedEvents(pool));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:slug/config', async (req, res, next) => {
    try {
      const config = await getEventConfig(pool, req.params.slug);
      if (!config) return res.status(404).json({ error: 'not_found' });
      res.json(config);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
