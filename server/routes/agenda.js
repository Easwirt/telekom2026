// Personal agenda routes (task 14): per-user Plan A/B items with notes,
// scoped strictly to the signed-in user (req.user). Session ids must exist
// in the event — anything else is a 404. POST /merge folds a guest's
// localStorage agenda (items: [...]) into the account after sign-in.
import { Router } from 'express';
import { requireAuth } from '../auth.js';

const PLANS = ['A', 'B'];
const NOTE_MAX = 2000;

// Shared item validation: returns { error: status } or the clean values.
function readItem(body) {
  const raw = body ?? {};
  if (raw.plan !== undefined && !PLANS.includes(raw.plan)) return { error: 400 };
  if (raw.note !== undefined && (typeof raw.note !== 'string' || raw.note.length > NOTE_MAX)) {
    return { error: 400 };
  }
  return { plan: raw.plan ?? 'A', note: typeof raw.note === 'string' ? raw.note : '' };
}

function publicItem(row) {
  return {
    session_id: row.session_id,
    plan: row.plan,
    note: row.note,
    created_at: row.created_at,
  };
}

export function createAgendaRouter(pool) {
  const router = Router();

  // Every agenda route needs a signed-in user and an existing event.
  router.use('/:slug/agenda', requireAuth, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select id, slug from events where slug = $1 limit 1',
        [req.params.slug]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get('/:slug/agenda', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select session_id, plan, note, created_at
           from agenda_items
          where user_id = $1 and event_id = $2
          order by created_at asc, session_id asc`,
        [req.user.id, req.event.id]
      );
      res.json(rows.map(publicItem));
    } catch (err) {
      next(err);
    }
  });

  // Guest -> account merge: upserts every posted item (guest wins on
  // conflicts, it is the same person), inside one transaction. Returns the
  // merged agenda, same shape as GET.
  router.post('/:slug/agenda/merge', async (req, res, next) => {
    const items = req.body?.items;
    if (!Array.isArray(items)) return res.status(400).json({ error: 'bad_request' });

    const parsed = [];
    for (const item of items.slice(0, 500)) {
      const sessionId = String(item?.session_id ?? '');
      const clean = readItem(item);
      if (clean.error) return res.status(clean.error).json({ error: 'bad_request' });
      parsed.push({ sessionId, ...clean });
    }

    const client = await pool.connect();
    try {
      await client.query('begin');
      for (const item of parsed) {
        const known = await client.query(
          'select 1 from sessions where event_id = $1 and id = $2 limit 1',
          [req.event.id, item.sessionId]
        );
        if (!known.rowCount) {
          await client.query('rollback');
          return res.status(404).json({ error: 'not_found' });
        }
      }
      for (const item of parsed) {
        await client.query(
          `insert into agenda_items (user_id, event_id, session_id, plan, note)
           values ($1, $2, $3, $4, $5)
           on conflict (user_id, event_id, session_id)
           do update set plan = excluded.plan, note = excluded.note, created_at = now()`,
          [req.user.id, req.event.id, item.sessionId, item.plan, item.note]
        );
      }
      const { rows } = await client.query(
        `select session_id, plan, note, created_at
           from agenda_items
          where user_id = $1 and event_id = $2
          order by created_at asc, session_id asc`,
        [req.user.id, req.event.id]
      );
      await client.query('commit');
      res.json(rows.map(publicItem));
    } catch (err) {
      await client.query('rollback').catch(() => {});
      next(err);
    } finally {
      client.release();
    }
  });

  // PUT /:slug/agenda/merge would treat "merge" as a session id below; the
  // explicit 405-style guard keeps the two apart.
  router.put('/:slug/agenda/merge', (_req, res) => res.status(400).json({ error: 'bad_request' }));

  router.put('/:slug/agenda/:sessionId', async (req, res, next) => {
    try {
      const sessionId = req.params.sessionId;
      const known = await pool.query(
        'select 1 from sessions where event_id = $1 and id = $2 limit 1',
        [req.event.id, sessionId]
      );
      if (!known.rowCount) return res.status(404).json({ error: 'not_found' });

      const clean = readItem(req.body);
      if (clean.error) return res.status(clean.error).json({ error: 'bad_request' });

      const { rows } = await pool.query(
        `insert into agenda_items (user_id, event_id, session_id, plan, note)
         values ($1, $2, $3, $4, $5)
         on conflict (user_id, event_id, session_id)
         do update set plan = excluded.plan, note = excluded.note, created_at = now()
         returning session_id, plan, note, created_at`,
        [req.user.id, req.event.id, sessionId, clean.plan, clean.note]
      );
      res.json(publicItem(rows[0]));
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:slug/agenda/:sessionId', async (req, res, next) => {
    try {
      const sessionId = req.params.sessionId;
      const known = await pool.query(
        'select 1 from sessions where event_id = $1 and id = $2 limit 1',
        [req.event.id, sessionId]
      );
      if (!known.rowCount) return res.status(404).json({ error: 'not_found' });
      await pool.query(
        'delete from agenda_items where user_id = $1 and event_id = $2 and session_id = $3',
        [req.user.id, req.event.id, sessionId]
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
