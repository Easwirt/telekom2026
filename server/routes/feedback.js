// Feedback loop (task 24): session ratings, the fixed post-event survey and
// the aggregated feedback summary. Ratings are an idempotent upsert per
// (event, session, user). The summary hides comment authorship — organizers
// and speakers see what was said, never who said it. Survey CSV export
// neutralises spreadsheet formula injection (=, +, -, @, tab, CR prefixes).
// Every route lists its required role: unauthenticated = 401, wrong role = 403.
import { Router } from 'express';
import { requireAuth, requireRole } from '../auth.js';

const COMMENT_MAX = 2000;
const SURVEY_TEXT_MAX = 2000;
const STARS_MIN = 1;
const STARS_MAX = 5;
const NPS_MIN = 0;
const NPS_MAX = 10;

function intIn(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

// Optional free-text answer: '' when empty, null when the type/rule fails.
function cleanText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length <= SURVEY_TEXT_MAX ? text : null;
}

const round2 = (n) => Math.round(n * 100) / 100;

// Spreadsheet formula-injection guard (OWASP CSV sheet): a cell that could be
// evaluated as a formula gets a leading apostrophe; quoting happens after.
function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replaceAll('"', '""')}"`;
  return s;
}

export function createFeedbackRouter(pool) {
  const router = Router();

  // Resolves :slug to the event for every feedback subpath (unknown = 404).
  // Draft events are already gated by the events router mounted before this.
  router.use(/^\/([^/]+)(?=\/|$)/, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select id, slug, name, status, date from events where slug = $1 or id::text = $1 limit 1',
        [req.params[0]]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  // Aggregates one session's ratings into {count, avg, distribution, comments}
  // with no author identity attached to the comments.
  async function sessionSummary(eventId, sessionId, title = null) {
    const { rows } = await pool.query(
      `select stars, comment, created_at
         from ratings
        where event_id = $1 and session_id = $2
        order by created_at desc`,
      [eventId, sessionId]
    );
    const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let sum = 0;
    for (const row of rows) {
      distribution[row.stars] += 1;
      sum += row.stars;
    }
    const comments = rows
      .filter((row) => row.comment)
      .map(({ stars, comment, created_at }) => ({ stars, comment, created_at }));
    return {
      session_id: sessionId,
      session_title: title,
      count: rows.length,
      avg: rows.length ? round2(sum / rows.length) : null,
      distribution,
      comments,
    };
  }

  // The config speaker ids linked to this account in this event.
  async function ownSpeakerIds(eventId, userId) {
    const { rows } = await pool.query(
      'select speaker_id from speaker_users where event_id = $1 and user_id = $2',
      [eventId, userId]
    );
    return rows.map((row) => row.speaker_id);
  }

  // PUT /:slug/ratings/:sessionId {stars, comment} — any signed-in user.
  // Idempotent upsert: re-rating replaces stars + comment, never duplicates.
  router.put('/:slug/ratings/:sessionId', requireAuth, async (req, res, next) => {
    try {
      const stars = req.body?.stars;
      if (!intIn(stars, STARS_MIN, STARS_MAX)) {
        return res.status(400).json({ error: 'invalid_stars' });
      }
      let comment = req.body?.comment ?? null;
      if (comment !== null) {
        if (typeof comment !== 'string') return res.status(400).json({ error: 'invalid_comment' });
        comment = comment.trim();
        if (comment.length > COMMENT_MAX) return res.status(400).json({ error: 'invalid_comment' });
        if (!comment) comment = null;
      }
      const { rows: [session] } = await pool.query(
        'select id from sessions where event_id = $1 and id = $2',
        [req.event.id, req.params.sessionId]
      );
      if (!session) return res.status(404).json({ error: 'unknown_session' });

      const { rows: [row] } = await pool.query(
        `insert into ratings (event_id, session_id, user_id, stars, comment)
         values ($1, $2, $3, $4, $5)
         on conflict (event_id, session_id, user_id)
         do update set stars = excluded.stars, comment = excluded.comment, created_at = now()
         returning session_id, stars, comment, created_at`,
        [req.event.id, session.id, req.user.id, stars, comment]
      );
      res.json(row);
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/ratings/mine — the caller's own ratings for the event.
  router.get('/:slug/ratings/mine', requireAuth, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select session_id, stars, comment, created_at
           from ratings
          where event_id = $1 and user_id = $2
          order by created_at, session_id`,
        [req.event.id, req.user.id]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/feedback/summary?session= — ADMIN/STAFF see every session,
  // SPEAKERs only their own (a foreign session is 403); attendees = 403.
  // With ?session= a single summary object, without it the per-session list.
  router.get('/:slug/feedback/summary', requireRole('admin', 'staff', 'speaker'), async (req, res, next) => {
    try {
      let scope = null; // null = unrestricted (admin/staff)
      if (req.user.role === 'speaker') {
        const speakerIds = await ownSpeakerIds(req.event.id, req.user.id);
        scope = speakerIds.length
          ? (await pool.query(
              `select id from sessions where event_id = $1 and $2::text[] && speakers`,
              [req.event.id, speakerIds]
            )).rows.map((row) => row.id)
          : [];
      }

      const wanted = String(req.query.session ?? '').trim();
      if (wanted) {
        const { rows: [session] } = await pool.query(
          'select id, title from sessions where event_id = $1 and id = $2',
          [req.event.id, wanted]
        );
        if (!session) return res.status(404).json({ error: 'unknown_session' });
        if (scope && !scope.includes(session.id)) return res.status(403).json({ error: 'forbidden' });
        return res.json(await sessionSummary(req.event.id, session.id, session.title));
      }

      // List view: every in-scope session that received at least one rating.
      const params = [req.event.id];
      let where = 'event_id = $1';
      if (scope) {
        params.push(scope);
        where += ' and session_id = any($2)';
      }
      const { rows } = await pool.query(
        `select session_id, stars, comment, created_at from ratings where ${where}
          order by created_at desc`,
        params
      );
      const ids = [...new Set(rows.map((row) => row.session_id))];
      const { rows: sessions } = ids.length
        ? await pool.query(
            `select id, title from sessions where event_id = $1 and id = any($2)
              order by "start", ordinal`,
            [req.event.id, ids]
          )
        : { rows: [] };
      const titles = new Map(sessions.map((s) => [s.id, s.title]));
      const perSession = new Map();
      for (const id of ids) {
        perSession.set(id, { session_id: id, session_title: titles.get(id) ?? null, count: 0, sum: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, comments: [] });
      }
      for (const row of rows) {
        const bucket = perSession.get(row.session_id);
        bucket.count += 1;
        bucket.sum += row.stars;
        bucket.distribution[row.stars] += 1;
        if (row.comment) {
          bucket.comments.push({ stars: row.stars, comment: row.comment, created_at: row.created_at });
        }
      }
      const list = [...perSession.values()].map((bucket) => {
        const { sum, ...rest } = bucket;
        return { ...rest, avg: bucket.count ? round2(sum / bucket.count) : null };
      });
      const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
      let sum = 0;
      for (const row of rows) {
        distribution[row.stars] += 1;
        sum += row.stars;
      }
      res.json({
        count: rows.length,
        avg: rows.length ? round2(sum / rows.length) : null,
        distribution,
        sessions: list,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /:slug/survey {answers:{nps 0-10, liked, improve, return}} — any
  // signed-in user, one response per user (upsert). The four questions are
  // fixed; nps must be an integer 0..10 and return a real boolean.
  router.post('/:slug/survey', requireAuth, async (req, res, next) => {
    try {
      const raw = req.body?.answers;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return res.status(400).json({ error: 'invalid_answers' });
      }
      if (!intIn(raw.nps, NPS_MIN, NPS_MAX)) return res.status(400).json({ error: 'invalid_nps' });
      if (typeof raw.return !== 'boolean') return res.status(400).json({ error: 'invalid_answers' });
      const liked = cleanText(raw.liked);
      const improve = cleanText(raw.improve);
      if (liked === null || improve === null) return res.status(400).json({ error: 'invalid_answers' });

      const answers = { nps: raw.nps, liked, improve, return: raw.return };
      await pool.query(
        `insert into survey_responses (event_id, user_id, answers)
         values ($1, $2, $3::jsonb)
         on conflict (event_id, user_id)
         do update set answers = excluded.answers, created_at = now()`,
        [req.event.id, req.user.id, JSON.stringify(answers)]
      );
      res.json({ ok: true, answers });
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/survey/results — ADMIN only. JSON aggregates by default;
  // ?format=csv streams one row per response with injection-safe cells.
  router.get('/:slug/survey/results', requireRole('admin'), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select answers from survey_responses where event_id = $1 order by created_at asc',
        [req.event.id]
      );
      const responses = rows.map((row) => row.answers ?? {});

      const npsDistribution = Object.fromEntries(
        Array.from({ length: NPS_MAX - NPS_MIN + 1 }, (_, i) => [String(NPS_MIN + i), 0])
      );
      let promoters = 0;
      let passives = 0;
      let detractors = 0;
      let npsSum = 0;
      let npsCount = 0;
      let wouldReturn = 0;
      const liked = [];
      const improve = [];
      for (const a of responses) {
        const nps = a.nps;
        if (intIn(nps, NPS_MIN, NPS_MAX)) {
          npsDistribution[String(nps)] += 1;
          npsSum += nps;
          npsCount += 1;
          if (nps >= 9) promoters += 1;
          else if (nps >= 7) passives += 1;
          else detractors += 1;
        }
        if (a.return === true) wouldReturn += 1;
        if (typeof a.liked === 'string' && a.liked) liked.push(a.liked);
        if (typeof a.improve === 'string' && a.improve) improve.push(a.improve);
      }
      const count = responses.length;

      if (String(req.query.format ?? '').toLowerCase() === 'csv') {
        const lines = ['nps,liked,improve,would_return'];
        for (const a of responses) {
          lines.push([a.nps, a.liked, a.improve, a.return].map(csvCell).join(','));
        }
        const filename = `survey-${req.event.slug}.csv`;
        res.type('text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(`\ufeff${lines.join('\r\n')}\r\n`);
      }

      res.json({
        count,
        nps: {
          avg: npsCount ? round2(npsSum / npsCount) : null,
          distribution: npsDistribution,
          promoters,
          passives,
          detractors,
          // classic Net Promoter Score in -100..100
          score: count ? Math.round(((promoters - detractors) / count) * 100) : null,
        },
        would_return: {
          yes: wouldReturn,
          no: count - wouldReturn,
          pct: count ? Math.round((wouldReturn / count) * 100) : null,
        },
        liked,
        improve,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
