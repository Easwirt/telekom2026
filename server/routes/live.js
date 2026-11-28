// Live interaction routes (task 06): Q&A with dedup votes, broadcast-only
// emoji reactions, and admin/staff announcements. Everything here is
// cookie-authenticated; POST /announcements is admin/staff only. Realtime
// fan-out goes through server/ws.js rooms ("event:<slug>").
import { Router } from 'express';
import { requireAuth, requireRole } from '../auth.js';
import { broadcast } from '../ws.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A single emoji, optionally with variation selectors / ZWJ sequences.
const EMOJI_RE = /^(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D)?){1,3}$/u;

function room(slug) {
  return `event:${slug}`;
}

function publicQuestion(row) {
  return {
    id: row.id,
    session_id: row.session_id,
    text: row.text,
    votes: row.votes,
    created_at: row.created_at,
    author: row.author_name || (row.author_email ? row.author_email.split('@')[0] : ''),
  };
}

// Live's own subpaths. The guard must match ONLY these: a bare
// router.use('/:slug', ...) would swallow every /api/events/:slug/* request
// passing through this router, so public GETs of routers mounted after
// live.js returned 401 for anonymous visitors. The slug is captured (group 1,
// req.params[0]); the trailing separator stays in a LOOKAHEAD — the router
// rejects a use-layer whose match does not end at a path boundary.
const LIVE_PATH = /^\/([^/]+)\/(?:questions|reactions|announcements)(?=\/|$)/;

export function createLiveRouter(pool) {
  const router = Router();

  // Every live route needs a signed-in user and an existing event.
  router.use(LIVE_PATH, requireAuth, async (req, res, next) => {
    try {
      const slug = req.params[0] ?? '';
      const { rows } = await pool.query(
        'select id, slug from events where slug = $1 limit 1',
        [slug]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  // ---- Q&A ------------------------------------------------------------

  router.get('/:slug/questions', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select q.id, q.session_id, q."text", q.votes, q.voters, q.created_at,
                u.name as author_name, u.email::text as author_email
           from questions q join users u on u.id = q.user_id
          where q.event_id = $1
          order by q.votes desc, q.created_at asc, q.id
          limit 200`,
        [req.event.id]
      );
      res.json(
        rows.map((row) => ({
          ...publicQuestion(row),
          has_voted: row.voters.includes(req.user.id),
        }))
      );
    } catch (err) {
      next(err);
    }
  });

  router.post('/:slug/questions', async (req, res, next) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (text.length < 1 || text.length > 1000) {
        return res.status(400).json({ error: 'invalid_text' });
      }
      const sessionId = typeof req.body?.session_id === 'string' && req.body.session_id.trim() !== ''
        ? req.body.session_id.trim()
        : null;
      if (sessionId) {
        const session = await pool.query(
          'select 1 from sessions where event_id = $1 and id = $2',
          [req.event.id, sessionId]
        );
        if (!session.rows[0]) return res.status(400).json({ error: 'invalid_session' });
      }
      const { rows } = await pool.query(
        `insert into questions (event_id, user_id, session_id, "text")
         values ($1, $2, $3, $4)
         returning id, session_id, "text", votes, created_at`,
        [req.event.id, req.user.id, sessionId, text]
      );
      const question = {
        ...publicQuestion({ ...rows[0], author_name: req.user.name, author_email: req.user.email }),
        has_voted: false,
      };
      broadcast(room(req.event.slug), 'question:new', { question });
      res.status(201).json(question);
    } catch (err) {
      next(err);
    }
  });

  // One vote per user per question: the voters array is updated in the same
  // statement, so a second POST is a no-op (still 200, votes unchanged).
  router.post('/:slug/questions/:id/vote', async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const { rows } = await pool.query(
        `update questions
            set votes = votes + 1, voters = array_append(voters, $3)
          where id = $1 and event_id = $2 and not ($3::uuid = any(voters))
        returning votes`,
        [id, req.event.id, req.user.id]
      );
      if (rows[0]) {
        broadcast(room(req.event.slug), 'question:vote', { id, votes: rows[0].votes });
        return res.json({ id, votes: rows[0].votes, voted: true });
      }
      const existing = await pool.query(
        `select votes, ($2::uuid = any(voters)) as voted from questions where id = $1 and event_id = $3`,
        [id, req.user.id, req.event.id]
      );
      if (!existing.rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json({ id, votes: existing.rows[0].votes, voted: true });
    } catch (err) {
      next(err);
    }
  });

  // ---- Reactions (broadcast only, deliberately not stored) -------------

  router.post('/:slug/reactions', (req, res) => {
    const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji : '';
    if (!EMOJI_RE.test(emoji)) return res.status(400).json({ error: 'invalid_emoji' });
    broadcast(room(req.event.slug), 'reaction', { emoji });
    res.json({ ok: true });
  });

  // ---- Announcements ---------------------------------------------------

  router.get('/:slug/announcements', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select id, title, body, created_at
           from announcements
          where event_id = $1
          order by created_at desc, id
          limit 100`,
        [req.event.id]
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
      if (title.length < 1 || title.length > 200) {
        return res.status(400).json({ error: 'invalid_title' });
      }
      if (body.length > 2000) return res.status(400).json({ error: 'invalid_body' });
      const { rows } = await pool.query(
        `insert into announcements (event_id, title, body)
         values ($1, $2, $3)
         returning id, title, body, created_at`,
        [req.event.id, title, body]
      );
      broadcast(room(req.event.slug), 'announcement', { announcement: rows[0] });
      res.status(201).json(rows[0]);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
