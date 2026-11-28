// Stats API (task 10): read-only demo wrap-up numbers for admins —
// registrations, check-ins (total + per checkpoint), quiz participation,
// Q&A questions and chat messages. Rendered by public/stats.html; the CSV
// variant feeds the spreadsheet after the demo. Aggregates for tables that
// may not exist yet (parallel tasks not merged) degrade to zeros instead of
// failing the whole page.
import { Router } from 'express';
import { requireRole } from '../auth.js';

const MISSING_TABLE = '42P01';

// Runs an aggregate query; a missing table (unmerged migration) returns the
// fallback rows so the stats page always renders.
async function safeQuery(pool, sql, params, fallback) {
  try {
    const { rows } = await pool.query(sql, params);
    return rows;
  } catch (err) {
    if (err?.code === MISSING_TABLE) return fallback;
    throw err;
  }
}

export async function eventStats(pool, eventId) {
  const [
    [registered],
    [checkedIn],
    checkpoints,
    [quiz],
    [questions],
    [messages],
  ] = await Promise.all([
    safeQuery(
      pool,
      'select count(*)::int as n from registrations where event_id = $1',
      [eventId],
      [{ n: 0 }]
    ),
    // Distinct people with at least one check-in (re-scans are idempotent).
    safeQuery(
      pool,
      `select count(distinct ch.registration_id)::int as n
         from checkins ch
         join registrations r on r.id = ch.registration_id
        where r.event_id = $1`,
      [eventId],
      [{ n: 0 }]
    ),
    safeQuery(
      pool,
      `select c.id, c.name, c.kind, count(ch.id)::int as count
         from checkpoints c
         left join checkins ch on ch.checkpoint_id = c.id
        where c.event_id = $1
        group by c.id
        order by (c.kind = 'entrance') desc, c.created_at, c.name`,
      [eventId],
      []
    ),
    safeQuery(
      pool,
      `select count(*)::int as participants,
              coalesce(round(avg(score)::numeric, 1), 0)::float8 as avg_score
         from (
           select a.user_id,
                  count(*) filter (where q.correct is not null and a.choice = q.correct)::int as score
             from quiz_answers a
             join quiz_questions q on q.id = a.question_id
            where q.quiz_id in (select id from quizzes where event_id = $1)
            group by a.user_id
         ) s`,
      [eventId],
      [{ participants: 0, avg_score: 0 }]
    ),
    safeQuery(
      pool,
      'select count(*)::int as n from questions where event_id = $1',
      [eventId],
      [{ n: 0 }]
    ),
    safeQuery(
      pool,
      'select count(*)::int as n from messages where event_id = $1',
      [eventId],
      [{ n: 0 }]
    ),
  ]);

  return {
    registered: registered?.n ?? 0,
    checkedIn: checkedIn?.n ?? 0,
    perCheckpoint: checkpoints ?? [],
    quiz: { participants: quiz?.participants ?? 0, avgScore: quiz?.avg_score ?? 0 },
    questions: questions?.n ?? 0,
    messages: messages?.n ?? 0,
  };
}

function csvEscape(value) {
  let s = String(value ?? '');
  // Formula-injection guard: a cell starting with = + - @ would execute as a
  // formula in spreadsheets — neutralize it with a leading apostrophe.
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function statsCsv(stats) {
  const rows = [
    ['section', 'item', 'value'],
    ['event', 'registered', stats.registered],
    ['event', 'checked_in', stats.checkedIn],
    ['event', 'qa_questions', stats.questions],
    ['event', 'chat_messages', stats.messages],
    ['quiz', 'participants', stats.quiz.participants],
    ['quiz', 'avg_score', stats.quiz.avgScore],
    ...stats.perCheckpoint.map((cp) => ['checkpoint', cp.name, cp.count]),
  ];
  return rows.map((row) => row.map(csvEscape).join(',')).join('\r\n') + '\r\n';
}

export function createStatsRouter(pool) {
  const router = Router();

  async function requireEvent(req, res) {
    const { rows } = await pool.query(
      'select id, slug, name from events where slug = $1 limit 1',
      [req.params.slug]
    );
    if (!rows[0]) {
      res.status(404).json({ error: 'event_not_found' });
      return null;
    }
    return rows[0];
  }

  router.get('/:slug/stats', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await requireEvent(req, res);
      if (!event) return;
      res.json(await eventStats(pool, event.id));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:slug/stats.csv', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await requireEvent(req, res);
      if (!event) return;
      const stats = await eventStats(pool, event.id);
      res.type('text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="${event.slug}-stats.csv"`);
      res.set('Cache-Control', 'no-store');
      res.send(statsCsv(stats));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
