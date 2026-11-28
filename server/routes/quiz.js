// Engagement: live quizzes & polls (task 07). Admins/staff create quizzes
// with inline questions and control which question is live; attendees answer
// once per question (unique(question_id, user_id) -> 409 on replays); reads
// (active question, results, leaderboard) are public so the big-screen view
// needs no login. Realtime fan-out goes through server/ws.js ("event:<slug>").
import { Router } from 'express';
import { requireAuth, requireRole } from '../auth.js';
import { broadcast } from '../ws.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIQUE_VIOLATION = '23505';

function room(slug) {
  return `event:${slug}`;
}

function publicQuiz(row) {
  return {
    id: row.id,
    event_id: row.event_id,
    title: row.title,
    kind: row.kind,
    state: row.state,
    current_question_id: row.current_question_id,
    created_at: row.created_at,
  };
}

// `correct` is only revealed through results or after answering — never in
// the payload of the live question, so the answer cannot be read off the wire.
function publicQuestion(row, { withCorrect = false } = {}) {
  return {
    id: row.id,
    quiz_id: row.quiz_id,
    text: row.text,
    options: row.options,
    correct: withCorrect ? row.correct : null,
    position: row.position,
  };
}

function publicAnswer(row) {
  return {
    id: row.id,
    question_id: row.question_id,
    user_id: row.user_id,
    choice: row.choice,
    created_at: row.created_at,
  };
}

function validateQuestions(kind, rawQuestions) {
  if (!Array.isArray(rawQuestions)) return { error: 'invalid_questions' };
  if (rawQuestions.length > 100) return { error: 'too_many_questions' };
  const clean = [];
  for (const [position, raw] of rawQuestions.entries()) {
    const text = typeof raw?.text === 'string' ? raw.text.trim() : '';
    if (text.length < 1 || text.length > 1000) return { error: 'invalid_question_text' };
    const options = Array.isArray(raw?.options) ? raw.options : null;
    if (
      !options ||
      options.length < 2 ||
      options.length > 6 ||
      options.some((o) => typeof o !== 'string' || o.trim() === '' || o.length > 200)
    ) {
      return { error: 'invalid_options' };
    }
    let correct = null;
    if (kind === 'quiz') {
      correct = raw?.correct;
      if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) {
        return { error: 'invalid_correct' };
      }
    }
    clean.push({ text, options, correct, position });
  }
  return { questions: clean };
}

async function loadQuiz(pool, eventId, quizId) {
  const { rows } = await pool.query(
    'select * from quizzes where id = $1 and event_id = $2 limit 1',
    [quizId, eventId]
  );
  return rows[0] ?? null;
}

export function createQuizRouter(pool) {
  const router = Router();

  // Event lookup for every /quizzes route; reads stay public (big screen),
  // writes enforce roles per route.
  router.use('/:slug/quizzes', async (req, res, next) => {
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

  // ---- Admin: create / activate / end ----------------------------------

  router.post('/:slug/quizzes', requireRole('admin', 'staff'), async (req, res, next) => {
    try {
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      if (title.length < 1 || title.length > 200) {
        return res.status(400).json({ error: 'invalid_title' });
      }
      const kind = req.body?.kind ?? 'quiz';
      if (kind !== 'quiz' && kind !== 'poll') return res.status(400).json({ error: 'invalid_kind' });

      const check = validateQuestions(kind, req.body?.questions);
      if (check.error) return res.status(400).json({ error: check.error });

      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rows: [quiz] } = await client.query(
          `insert into quizzes (event_id, title, kind) values ($1, $2, $3)
           returning *`,
          [req.event.id, title, kind]
        );
        const questions = [];
        for (const q of check.questions) {
          const { rows: [row] } = await client.query(
            `insert into quiz_questions (quiz_id, "text", options, correct, position)
             values ($1, $2, $3::jsonb, $4, $5)
             returning *`,
            [quiz.id, q.text, JSON.stringify(q.options), q.correct, q.position]
          );
          questions.push(publicQuestion(row, { withCorrect: true }));
        }
        await client.query('commit');
        res.status(201).json({ ...publicQuiz(quiz), questions });
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      next(err);
    }
  });

  router.post('/:slug/quizzes/:id/activate', requireRole('admin', 'staff'), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const questionId = req.body?.question_id;
      if (!UUID_RE.test(String(questionId ?? ''))) {
        return res.status(400).json({ error: 'invalid_question' });
      }

      const quiz = await loadQuiz(pool, req.event.id, id);
      if (!quiz) return res.status(404).json({ error: 'not_found' });
      const { rows: [question] } = await pool.query(
        'select * from quiz_questions where id = $1 and quiz_id = $2 limit 1',
        [questionId, quiz.id]
      );
      if (!question) return res.status(404).json({ error: 'unknown_question' });

      const { rows: [updated] } = await pool.query(
        `update quizzes
            set state = 'active', current_question_id = $2, activated_at = now()
          where id = $1
         returning *`,
        [quiz.id, question.id]
      );

      broadcast(room(req.event.slug), 'quiz:question', {
        quiz: publicQuiz(updated),
        question: publicQuestion(question),
      });
      res.json({ quiz: publicQuiz(updated), question: publicQuestion(question) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:slug/quizzes/:id/end', requireRole('admin', 'staff'), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const { rows: [updated] } = await pool.query(
        `update quizzes set state = 'ended' where id = $1 and event_id = $2 returning *`,
        [id, req.event.id]
      );
      if (!updated) return res.status(404).json({ error: 'not_found' });
      broadcast(room(req.event.slug), 'quiz:ended', { quiz: publicQuiz(updated) });
      res.json(publicQuiz(updated));
    } catch (err) {
      next(err);
    }
  });

  // ---- Attendee: answer -------------------------------------------------

  router.post('/:slug/quizzes/:id/answers', requireAuth, async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const questionId = req.body?.question_id;
      const choice = req.body?.choice;
      if (!UUID_RE.test(String(questionId ?? ''))) {
        return res.status(400).json({ error: 'invalid_question' });
      }

      const quiz = await loadQuiz(pool, req.event.id, id);
      if (!quiz) return res.status(404).json({ error: 'not_found' });
      if (quiz.state !== 'active') return res.status(409).json({ error: 'quiz_not_active' });

      const { rows: [question] } = await pool.query(
        'select * from quiz_questions where id = $1 and quiz_id = $2 limit 1',
        [questionId, quiz.id]
      );
      if (!question) return res.status(404).json({ error: 'unknown_question' });
      if (quiz.current_question_id !== question.id) {
        return res.status(409).json({ error: 'question_not_active' });
      }
      const options = Array.isArray(question.options) ? question.options : [];
      if (!Number.isInteger(choice) || choice < 0 || choice >= options.length) {
        return res.status(400).json({ error: 'invalid_choice' });
      }

      try {
        await pool.query(
          'insert into quiz_answers (question_id, user_id, choice) values ($1, $2, $3)',
          [question.id, req.user.id, choice]
        );
      } catch (err) {
        if (err.code === UNIQUE_VIOLATION) return res.status(409).json({ error: 'already_answered' });
        throw err;
      }

      const isCorrect = quiz.kind === 'quiz' && question.correct !== null && choice === question.correct;
      const { rows } = await pool.query(
        `select choice, count(*)::int as count
           from quiz_answers
          where question_id = $1
          group by choice`,
        [question.id]
      );
      const counts = options.map((_, i) => rows.find((r) => r.choice === i)?.count ?? 0);
      const total = counts.reduce((sum, n) => sum + n, 0);

      broadcast(room(req.event.slug), 'quiz:answer', {
        quiz_id: quiz.id,
        question_id: question.id,
        counts,
        total,
      });
      res.status(201).json({
        ok: true,
        question_id: question.id,
        choice,
        is_correct: quiz.kind === 'quiz' ? isCorrect : null,
        correct_choice: quiz.kind === 'quiz' ? question.correct : null,
      });
    } catch (err) {
      next(err);
    }
  });

  // ---- Reads (public: big screen has no login) --------------------------

  router.get('/:slug/quizzes/active', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select * from quizzes
          where event_id = $1 and state = 'active'
          order by activated_at desc nulls last, created_at desc
          limit 1`,
        [req.event.id]
      );
      const quiz = rows[0];
      if (!quiz || !quiz.current_question_id) {
        return res.status(404).json({ error: 'no_active_quiz' });
      }
      const { rows: [question] } = await pool.query(
        'select * from quiz_questions where id = $1 and quiz_id = $2 limit 1',
        [quiz.current_question_id, quiz.id]
      );
      if (!question) return res.status(404).json({ error: 'no_active_quiz' });

      let answered = false;
      if (req.user) {
        const { rowCount } = await pool.query(
          'select 1 from quiz_answers where question_id = $1 and user_id = $2',
          [question.id, req.user.id]
        );
        answered = rowCount > 0;
      }
      res.json({
        quiz: publicQuiz(quiz),
        question: publicQuestion(question),
        answered,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:slug/quizzes', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select * from quizzes where event_id = $1
          order by created_at desc, id limit 100`,
        [req.event.id]
      );
      res.json(rows.map(publicQuiz));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:slug/quizzes/:id/results', async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const quiz = await loadQuiz(pool, req.event.id, id);
      if (!quiz) return res.status(404).json({ error: 'not_found' });

      let question;
      const wanted = req.query.question_id;
      if (wanted !== undefined) {
        if (!UUID_RE.test(String(wanted))) return res.status(400).json({ error: 'invalid_question' });
        const { rows } = await pool.query(
          'select * from quiz_questions where id = $1 and quiz_id = $2 limit 1',
          [wanted, quiz.id]
        );
        question = rows[0] ?? null;
        if (!question) return res.status(404).json({ error: 'unknown_question' });
      } else if (quiz.current_question_id) {
        const { rows } = await pool.query(
          'select * from quiz_questions where id = $1 limit 1',
          [quiz.current_question_id]
        );
        question = rows[0] ?? null;
      } else {
        const { rows } = await pool.query(
          'select * from quiz_questions where quiz_id = $1 order by position limit 1',
          [quiz.id]
        );
        question = rows[0] ?? null;
      }
      if (!question) return res.status(404).json({ error: 'no_questions' });

      const options = Array.isArray(question.options) ? question.options : [];
      const { rows } = await pool.query(
        `select choice, count(*)::int as count
           from quiz_answers
          where question_id = $1
          group by choice`,
        [question.id]
      );
      const counts = options.map((_, i) => rows.find((r) => r.choice === i)?.count ?? 0);
      res.json({
        quiz_id: quiz.id,
        quiz_state: quiz.state,
        question: publicQuestion(question, { withCorrect: true }),
        counts,
        total: counts.reduce((sum, n) => sum + n, 0),
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:slug/quizzes/:id/leaderboard', async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const quiz = await loadQuiz(pool, req.event.id, id);
      if (!quiz) return res.status(404).json({ error: 'not_found' });

      // Quizzes score correct answers; polls score participation.
      const { rows } = await pool.query(
        `select a.user_id,
                coalesce(nullif(u.name, ''), split_part(u.email::text, '@', 1)) as name,
                count(*) filter (where $2 = 'poll' or a.choice = q.correct)::int as score,
                count(*)::int as answers
           from quiz_answers a
           join quiz_questions q on q.id = a.question_id
           join users u on u.id = a.user_id
          where q.quiz_id = $1
          group by a.user_id, u.name, u.email
          order by score desc, answers desc, name
          limit 100`,
        [quiz.id, quiz.kind]
      );
      res.json(
        rows.map((row, position) => ({
          position: position + 1,
          user_id: row.user_id,
          name: row.name,
          score: row.score,
          answers: row.answers,
        }))
      );
    } catch (err) {
      next(err);
    }
  });

  return router;
}
