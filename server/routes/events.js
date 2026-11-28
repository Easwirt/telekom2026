// Public event API (task 02): read-only listing and config export.
import { Router } from 'express';
import { getEventConfig, listPublishedEvents } from '../services/eventConfig.js';

export function createEventsRouter(pool) {
  const router = Router();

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
