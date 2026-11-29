// Admin event management (task 04): list all events (drafts included),
// create an event, replace its full config JSON, and toggle publish status.
// Create/update reuse the task 02 validator/service (importEventConfig), so
// every write normalizes rooms, speakers, sessions, announcements and people.
import { Router } from 'express';
import { requireRole } from '../auth.js';
import { importEventConfig } from '../services/eventConfig.js';
import { checkPlanLimit, setEventPlan } from './platform.js'; // task 25: mocked plan limits

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function validText(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max;
}

export function createAdminEventsRouter(pool) {
  const router = Router();
  router.use(requireRole('admin'));

  router.get('/', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select id, slug, name, date, status
           from events
          order by created_at, id`
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const name = req.body?.name;
      const slug = req.body?.slug;
      const date = req.body?.date;
      if (!validText(name, 200)) return res.status(400).json({ error: 'invalid_name' });
      if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.length > 80) {
        return res.status(400).json({ error: 'invalid_slug' });
      }
      if (date !== undefined && (typeof date !== 'string' || date.length > 40)) {
        return res.status(400).json({ error: 'invalid_date' });
      }

      const { rows: existing } = await pool.query('select 1 from events where slug = $1', [slug]);
      if (existing[0]) return res.status(409).json({ error: 'slug_taken' });

      // Task 25: validate the plan (default free) and enforce its max_events.
      const plan = await checkPlanLimit(pool, req.body?.plan_id);
      if (plan.error) return res.status(plan.status).json({ error: plan.error });

      const config = { event: { name: name.trim(), date: date ?? '' } };
      const event = await importEventConfig(pool, config, { slug, status: 'draft' });
      await setEventPlan(pool, slug, plan.planId);
      res.status(201).json({ event: { id: event.id, slug: event.slug, name: event.name, date: event.date, status: event.status } });
    } catch (err) {
      next(err);
    }
  });

  router.put('/:slug/config', async (req, res, next) => {
    try {
      const slug = req.params.slug;
      const { rows: [eventRow] } = await pool.query(
        'select id, status from events where slug = $1',
        [slug]
      );
      if (!eventRow) return res.status(404).json({ error: 'not_found' });

      try {
        // Replace semantics: the full config JSON is swapped in and the
        // normalized tables are rebuilt; the publish status is preserved.
        await importEventConfig(pool, req.body, { slug, status: eventRow.status });
      } catch (err) {
        if (err instanceof TypeError) {
          return res.status(400).json({ error: 'invalid_config', message: err.message });
        }
        throw err;
      }
      const config = await pool.query('select config from events where slug = $1', [slug]);
      res.json({ ok: true, config: config.rows[0].config });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:slug/publish', async (req, res, next) => {
    try {
      const published = req.body?.published;
      if (typeof published !== 'boolean') {
        return res.status(400).json({ error: 'invalid_published' });
      }
      const status = published ? 'published' : 'draft';
      const { rows } = await pool.query(
        `update events set status = $2, updated_at = now()
          where slug = $1
          returning id, slug, name, date, status`,
        [req.params.slug, status]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json({ event: rows[0] });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
