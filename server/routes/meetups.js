// Networking & meetup groups (task 23, stories 36-37): interest-based meetup
// groups plus organizer-hosted lunch/networking spots. The public list carries
// member COUNTS only — never identities. The members endpoint is
// privacy-correct: it returns only members whose user_prefs.profile_visible
// is true plus a hidden_count, and treats EVERYONE as hidden when task 16's
// user_prefs table is absent (to_regclass guard). Every route lists its
// required role: unauthenticated = 401, wrong role = 403.
import { Router } from 'express';
import { requireAuth } from '../auth.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MEETUP_KINDS = ['interest', 'lunch', 'networking'];
// Official program items (lunch tables, networking corners) are hosted by
// organizers; anyone signed-in may start an interest group.
const ORGANIZER_KINDS = ['lunch', 'networking'];
const TITLE_MAX = 200;
const TOPIC_MAX = 120;
const STARTS_MAX = 60;

// The creator automatically becomes the first member, so a freshly created
// meetup already has its host in the list.
export function createMeetupsRouter(pool) {
  const router = Router();

  // Resolves :slug to the event for every meetup subpath (public list passes
  // through without a user; auth is enforced per route below).
  router.use('/:slug/meetups', async (req, res, next) => {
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

  // GET /:slug/meetups [?kind=] — PUBLIC. Member counts only.
  router.get('/:slug/meetups', async (req, res, next) => {
    try {
      const params = [req.event.id];
      let kindSql = '';
      if (typeof req.query.kind === 'string' && MEETUP_KINDS.includes(req.query.kind)) {
        kindSql = 'and m.kind = $2';
        params.push(req.query.kind);
      }
      const { rows } = await pool.query(
        `select m.id, m.title, m.topic, m.kind, m.room_id, m.starts, m.capacity,
                m.created_at,
                (select count(*)::int from meetup_members mm where mm.meetup_id = m.id) as member_count
           from meetups m
          where m.event_id = $1 ${kindSql}
          order by m.created_at asc, m.id`,
        params
      );
      // The caller's own membership is safe to reveal (it is their own row).
      let mine = new Set();
      if (req.user) {
        const { rows: joined } = await pool.query(
          `select mm.meetup_id::text as id
             from meetup_members mm
             join meetups m on m.id = mm.meetup_id
            where mm.user_id = $1 and m.event_id = $2`,
          [req.user.id, req.event.id]
        );
        mine = new Set(joined.map((r) => r.id));
      }
      res.json(
        rows.map((row) => ({
          ...row,
          member_count: row.member_count,
          joined: mine.has(row.id),
        }))
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /:slug/meetups — any signed-in user for kind=interest;
  // admin/staff for kind=lunch|networking.
  router.post('/:slug/meetups', requireAuth, async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      const kind = body.kind;
      const starts = typeof body.starts === 'string' ? body.starts.trim() : '';
      if (title.length < 1 || title.length > TITLE_MAX) {
        return res.status(400).json({ error: 'invalid_title' });
      }
      if (topic.length > TOPIC_MAX) return res.status(400).json({ error: 'invalid_topic' });
      if (!MEETUP_KINDS.includes(kind)) return res.status(400).json({ error: 'invalid_kind' });
      if (ORGANIZER_KINDS.includes(kind) && !['admin', 'staff'].includes(req.user.role)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (starts.length > STARTS_MAX) return res.status(400).json({ error: 'invalid_starts' });

      let capacity = null;
      if (body.capacity !== undefined && body.capacity !== null) {
        capacity = Number(body.capacity);
        if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10_000) {
          return res.status(400).json({ error: 'invalid_capacity' });
        }
      }

      let roomId = typeof body.room_id === 'string' && body.room_id.trim() !== '' ? body.room_id.trim() : null;
      if (roomId) {
        const room = await pool.query(
          'select 1 from rooms where event_id = $1 and id = $2 limit 1',
          [req.event.id, roomId]
        );
        if (!room.rows[0]) return res.status(400).json({ error: 'invalid_room' });
      }

      const { rows } = await pool.query(
        `insert into meetups (event_id, title, topic, kind, room_id, starts, capacity, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         returning id, title, topic, kind, room_id, starts, capacity, created_at`,
        [req.event.id, title, topic, kind, roomId, starts || null, capacity, req.user.id]
      );
      const meetup = rows[0];
      await pool.query(
        'insert into meetup_members (meetup_id, user_id) values ($1, $2) on conflict do nothing',
        [meetup.id, req.user.id]
      );
      res.status(201).json({ ...meetup, member_count: 1, joined: true });
    } catch (err) {
      next(err);
    }
  });

  // Shared guard for the per-meetup subpaths: valid uuid + meetup in THIS event.
  router.use('/:slug/meetups/:id', async (req, res, next) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
    try {
      const { rows } = await pool.query(
        'select id from meetups where id = $1 and event_id = $2 limit 1',
        [req.params.id, req.event.id]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      next();
    } catch (err) {
      next(err);
    }
  });

  // POST /:slug/meetups/:id/join — any signed-in user. Capacity is enforced
  // for new members; joining twice stays a 200 (idempotent), even when full.
  router.post('/:slug/meetups/:id/join', requireAuth, async (req, res, next) => {
    try {
      const { rows: [meetup] } = await pool.query(
        'select id, capacity from meetups where id = $1',
        [req.params.id]
      );
      const existing = await pool.query(
        'select 1 from meetup_members where meetup_id = $1 and user_id = $2',
        [meetup.id, req.user.id]
      );
      const { rows: [count] } = await pool.query(
        'select count(*)::int as n from meetup_members where meetup_id = $1',
        [meetup.id]
      );
      if (!existing.rows[0] && meetup.capacity !== null && count.n >= meetup.capacity) {
        return res.status(409).json({ error: 'meetup_full' });
      }
      await pool.query(
        'insert into meetup_members (meetup_id, user_id) values ($1, $2) on conflict do nothing',
        [meetup.id, req.user.id]
      );
      const { rows: [after] } = await pool.query(
        'select count(*)::int as n from meetup_members where meetup_id = $1',
        [meetup.id]
      );
      res.json({ ok: true, joined: true, member_count: after.n });
    } catch (err) {
      next(err);
    }
  });

  // DELETE /:slug/meetups/:id/join — any signed-in user. Leaving a meetup you
  // are not in is a no-op (200), never an error.
  router.delete('/:slug/meetups/:id/join', requireAuth, async (req, res, next) => {
    try {
      await pool.query(
        'delete from meetup_members where meetup_id = $1 and user_id = $2',
        [req.params.id, req.user.id]
      );
      const { rows: [count] } = await pool.query(
        'select count(*)::int as n from meetup_members where meetup_id = $1',
        [req.params.id]
      );
      res.json({ ok: true, joined: false, member_count: count.n });
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/meetups/:id/members — any signed-in user. Privacy-correct:
  // only profile_visible members are named; everyone else is a count.
  router.get('/:slug/meetups/:id/members', requireAuth, async (req, res, next) => {
    try {
      const { rows: [{ has_prefs }] } = await pool.query(
        `select to_regclass('user_prefs') is not null as has_prefs`
      );
      // Without task 16's prefs table nobody has opted in -> hide everyone.
      // The join only exists when the table does, or the query itself would
      // fail while the guard is active.
      const { rows } = await pool.query(
        `select u.id::text as id,
                case when u.name is not null and u.name <> ''
                     then u.name else split_part(u.email::text, '@', 1) end as name,
                ${has_prefs ? 'coalesce(p.profile_visible, false)' : 'false'} as visible
           from meetup_members m
           join users u on u.id = m.user_id
           ${has_prefs ? 'left join user_prefs p on p.user_id = u.id' : ''}
          where m.meetup_id = $1
          order by m.joined_at, u.id`,
        [req.params.id]
      );
      res.json({
        members: rows.filter((r) => r.visible).map((r) => ({ id: r.id, name: r.name })),
        hidden_count: rows.filter((r) => !r.visible).length,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
