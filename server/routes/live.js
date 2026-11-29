// Live interaction routes (task 06): Q&A with dedup votes, broadcast-only
// emoji reactions, and admin/staff announcements. Everything here is
// cookie-authenticated; POST /announcements is admin/staff only. Realtime
// fan-out goes through server/ws.js rooms ("event:<slug>").
// Task 22 (live ops, owned here): Q&A moderation — per-event switch in
// events.config.moderation, pending/approved/hidden/answered states,
// PATCH for staff/admin (or the session's speaker), and GET .../questions/mine.
// Announcements stay with task 16's router, which wins by mount order.
import { Router } from 'express';
import { requireAuth, requireRole } from '../auth.js';
import { broadcast } from '../ws.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A single emoji, optionally with variation selectors / ZWJ sequences.
const EMOJI_RE = /^(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D)?){1,3}$/u;
const QUESTION_STATUSES = ['pending', 'approved', 'hidden', 'answered'];

function room(slug) {
  return `event:${slug}`;
}

function isOrganizer(user) {
  return !!user && (user.role === 'admin' || user.role === 'staff');
}

function publicQuestion(row) {
  return {
    id: row.id,
    session_id: row.session_id,
    text: row.text,
    votes: row.votes,
    status: row.status ?? 'approved',
    answer: row.answer ?? null,
    created_at: row.created_at,
    author: row.author_name || (row.author_email ? row.author_email.split('@')[0] : ''),
  };
}

// Moderation on means fresh attendee questions wait as 'pending' until staff
// approve them. The switch lives in the event config (moderation.enabled).
function moderationEnabled(config) {
  return config?.moderation?.enabled === true;
}

// Is this user the speaker of the question's session? Staff/admin are always
// allowed (checked before calling). The link table speaker_users is owned by
// a later task — when it does not exist (or has a different shape), nobody is
// a session speaker through it and only staff/admin moderate.
async function isSessionSpeaker(pool, { userId, eventId, sessionId }) {
  if (!sessionId) return false;
  try {
    const { rows } = await pool.query(
      `select 1
         from speaker_users
        where user_id = $1 and event_id = $2 and session_id = $3
        limit 1`,
      [userId, eventId, sessionId]
    );
    return !!rows[0];
  } catch (err) {
    if (err?.code === '42P01' || err?.code === '42703') return false; // table/column missing
    throw err;
  }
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
        'select id, slug, config from events where slug = $1 limit 1',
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

  // The public wall: approved + answered for everyone; staff/admin also see
  // the pending and hidden queue.
  router.get('/:slug/questions', async (req, res, next) => {
    try {
      const organizer = isOrganizer(req.user);
      const { rows } = await pool.query(
        `select q.id, q.session_id, q."text", q.votes, q.voters, q.status, q.answer, q.created_at,
                u.name as author_name, u.email::text as author_email
           from questions q join users u on u.id = q.user_id
          where q.event_id = $1
            and ($2 or q.status in ('approved', 'answered'))
          order by q.votes desc, q.created_at asc, q.id
          limit 200`,
        [req.event.id, organizer]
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

  // The signed-in user's own questions, whatever their moderation state.
  router.get('/:slug/questions/mine', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select q.id, q.session_id, q."text", q.votes, q.status, q.answer, q.created_at,
                u.name as author_name, u.email::text as author_email
           from questions q join users u on u.id = q.user_id
          where q.event_id = $1 and q.user_id = $2
          order by q.created_at desc, q.id
          limit 100`,
        [req.event.id, req.user.id]
      );
      res.json(rows.map(publicQuestion));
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
      // Moderation switch (task 22): with config.moderation.enabled the new
      // question waits as 'pending' until staff approve it.
      const status = moderationEnabled(req.event.config) ? 'pending' : 'approved';
      const { rows } = await pool.query(
        `insert into questions (event_id, user_id, session_id, "text", status)
         values ($1, $2, $3, $4, $5)
         returning id, session_id, "text", votes, status, created_at`,
        [req.event.id, req.user.id, sessionId, text, status]
      );
      const question = {
        ...publicQuestion({ ...rows[0], author_name: req.user.name, author_email: req.user.email }),
        has_voted: false,
      };
      if (question.status === 'approved') {
        broadcast(room(req.event.slug), 'question:new', { question });
      } else {
        // Pending: tell only "something arrived" — content stays with staff
        // until approval (the moderation UI refetches on this signal).
        broadcast(room(req.event.slug), 'question:moderation', { id: question.id });
      }
      res.status(201).json(question);
    } catch (err) {
      next(err);
    }
  });

  // Moderation write (task 22): staff/admin for any question; a speaker may
  // answer/hide/approve questions of their own session (via speaker_users).
  // Body: { status?, answer? }. Status changes are broadcast on the event
  // room; hidden/pending go out without the text (never public content).
  router.patch('/:slug/questions/:id', async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const { status, answer } = req.body ?? {};
      if (status !== undefined && !QUESTION_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'invalid_status' });
      }
      if (answer !== undefined && (typeof answer !== 'string' || answer.length > 2000)) {
        return res.status(400).json({ error: 'invalid_answer' });
      }
      if (status === undefined && answer === undefined) {
        return res.status(400).json({ error: 'nothing_to_update' });
      }

      const { rows: found } = await pool.query(
        `select id, session_id, status from questions where id = $1 and event_id = $2 limit 1`,
        [id, req.event.id]
      );
      const current = found[0];
      if (!current) return res.status(404).json({ error: 'not_found' });

      const allowed = isOrganizer(req.user) || await isSessionSpeaker(pool, {
        userId: req.user.id,
        eventId: req.event.id,
        sessionId: current.session_id,
      });
      if (!allowed) return res.status(403).json({ error: 'forbidden' });

      const { rows } = await pool.query(
        `with upd as (
           update questions
              set status = coalesce($3::text, status),
                  answer = case when $4::text is not null then $4::text else answer end,
                  answered_by = case
                    when $4::text is not null and coalesce($3::text, status) = 'answered' then $2::uuid
                    when coalesce($3::text, status) <> 'answered' then null
                    else answered_by
                  end
             where id = $1 and event_id = $5
           returning id, session_id, "text", votes, status, answer, created_at, user_id
         )
         select upd.id, upd.session_id, upd."text", upd.votes, upd.status, upd.answer,
                upd.created_at, u.name as author_name, u.email::text as author_email
           from upd join users u on u.id = upd.user_id`,
        [id, req.user.id, status ?? null, typeof answer === 'string' ? answer : null, req.event.id]
      );
      const updated = rows[0];
      if (!updated) return res.status(404).json({ error: 'not_found' });

      if (updated.status === 'approved' || updated.status === 'answered') {
        broadcast(room(req.event.slug), 'question:update', { question: publicQuestion(updated) });
      } else {
        broadcast(room(req.event.slug), 'question:update', { id: updated.id, status: updated.status });
      }
      res.json(publicQuestion(updated));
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
