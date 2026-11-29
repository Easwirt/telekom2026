// AI organizer studio (task 21, mounted at /api/admin/ai — one line in
// server/app.js). Every generating endpoint returns {draft} ONLY and persists
// nothing: the draft is applied through POST /apply after an explicit
// confirm, so review-before-apply is enforced by the API shape. GET /check
// is fully deterministic (no LLM, no metering). All LLM calls go through
// server/llm.js and are metered in ai_usage (capped by ai_limits -> 429).
import { Router } from 'express';
import { requireRole } from '../auth.js';
import { chatJson, checkLimit } from '../llm.js';
import { normalizeQuizQuestions, handleAiError } from './ai.js';

const str = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const TARGET_LANGS = ['en', 'sk', 'de'];
const AUDIENCES = ['all', 'staff', 'speakers', 'registered', 'checked_in'];
const APPLY_KINDS = ['desc', 'translate', 'announcement', 'faq', 'quiz'];

// "[ADD DESCRIPTION]", "[KEYNOTE SPEAKER]", "[BREAKOUT TOPIC 1]" … — seed
// placeholders count as missing content for the deterministic checker.
const PLACEHOLDER_RE = /\[[A-Z0-9][A-Z0-9 _/.-]*\]/;

const toMin = (t) => {
  const m = String(t ?? '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

export function createAiStudioRouter(pool) {
  const router = Router();
  router.use(requireRole('admin', 'staff'));

  async function loadEvent(slug) {
    const { rows: [event] } = await pool.query(
      'select id, slug, name, date, status, config from events where slug = $1 limit 1',
      [slug]
    );
    return event ?? null;
  }

  async function eventScheduleSummary(event) {
    const { rows: sessions } = await pool.query(
      `select id, title, "start", "end", room, tags, "desc" from sessions where event_id = $1 order by ordinal`,
      [event.id]
    );
    const { rows: rooms } = await pool.query(`select id, name, capacity from rooms where event_id = $1 order by ordinal`, [event.id]);
    const roomName = new Map(rooms.map((r) => [r.id, r.name]));
    return {
      event: { name: event.name, date: event.date, venue: event.config?.event?.venue ?? '' },
      rooms: rooms.map((r) => ({ id: r.id, name: r.name, capacity: r.capacity })),
      sessions: sessions.map((s) => ({
        id: s.id, title: s.title, start: s.start, end: s.end,
        room: s.room ? (roomName.get(s.room) ?? s.room) : null,
        tags: s.tags, desc: s.desc,
      })),
    };
  }

  // ---- deterministic checks (no LLM, no metering) ---------------------------

  router.get('/check/:slug', async (req, res, next) => {
    try {
      const event = await loadEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const issues = [];
      const add = (severity, code, message, refs = {}) => issues.push({ severity, code, message, ...refs });

      const [{ rows: sessions }, { rows: rooms }] = await Promise.all([
        pool.query(
          `select id, title, "start", "end", room, speakers, tags, "desc", capacity
             from sessions where event_id = $1 order by ordinal`,
          [event.id]
        ),
        pool.query(`select id, name, capacity from rooms where event_id = $1 order by ordinal`, [event.id]),
      ]);
      const roomById = new Map(rooms.map((r) => [r.id, r]));

      // 1) incomplete sessions
      for (const s of sessions) {
        if (!s.room || !roomById.has(s.room)) {
          add('warn', 'session_no_room', `Session "${s.title}" (${s.id}) has no room.`, { sessionId: s.id });
        }
        if (!Array.isArray(s.speakers) || s.speakers.length === 0) {
          add('info', 'session_no_speakers', `Session "${s.title}" (${s.id}) has no speakers.`, { sessionId: s.id });
        }
        if (!s.desc || PLACEHOLDER_RE.test(s.desc)) {
          add('warn', 'session_no_desc', `Session "${s.title}" (${s.id}) has no real description.`, { sessionId: s.id });
        }
      }

      // 2) rooms without capacity
      for (const r of rooms) {
        if (!Number.isFinite(r.capacity) || r.capacity <= 0) {
          add('info', 'room_no_capacity', `Room "${r.name}" (${r.id}) has no capacity set.`, { roomId: r.id });
        }
      }

      // 3) missing translations (config.i18n.<lang>.sessions)
      const config = event.config ?? {};
      const langs = Array.isArray(config.event?.languages) && config.event.languages.length
        ? config.event.languages
        : ['en', 'sk', 'de'];
      for (const lang of langs.filter((l) => l !== 'en')) {
        const entries = config.i18n?.[lang]?.sessions;
        if (!entries || typeof entries !== 'object' || Object.keys(entries).length === 0) {
          add('info', 'missing_translations', `No ${String(lang).toUpperCase()} translations yet (config.i18n.${lang}).`, { lang });
        }
      }

      // 4) floor plan: neither map v2 floors nor a legacy single-image map
      const hasMapTables = await pool.query(`select to_regclass('map_floors') as floors, to_regclass('maps') as legacy`);
      let hasFloorPlan = false;
      if (hasMapTables.rows[0]?.floors) {
        const { rowCount } = await pool.query(`select 1 from map_floors where event_id = $1 limit 1`, [event.id]);
        hasFloorPlan = rowCount > 0;
      }
      if (!hasFloorPlan && hasMapTables.rows[0]?.legacy) {
        const { rowCount } = await pool.query(`select 1 from maps where event_id = $1 limit 1`, [event.id]);
        hasFloorPlan = rowCount > 0;
      }
      if (!hasFloorPlan) {
        add('info', 'no_floor_plan', 'No floor plan uploaded yet.');
      }

      // 5) schedule conflicts: same-room overlap, same-speaker overlap,
      //    room capacity below the session's expected attendance.
      const timed = sessions
        .map((s) => ({ ...s, s0: toMin(s.start), s1: toMin(s.end) }))
        .filter((s) => s.s0 !== null && s.s1 !== null && s.s1 > s.s0);
      for (let i = 0; i < timed.length; i++) {
        for (let j = i + 1; j < timed.length; j++) {
          const a = timed[i];
          const b = timed[j];
          const overlap = a.s0 < b.s1 && b.s0 < a.s1;
          if (!overlap) continue;
          if (a.room && a.room === b.room) {
            add('warn', 'room_overlap', `"${a.title}" (${a.id}) and "${b.title}" (${b.id}) overlap in room ${roomById.get(a.room)?.name ?? a.room}.`, { sessionIds: [a.id, b.id] });
          }
          const shared = (a.speakers ?? []).filter((sp) => sp && (b.speakers ?? []).includes(sp));
          if (shared.length) {
            add('warn', 'speaker_overlap', `"${a.title}" (${a.id}) and "${b.title}" (${b.id}) share speaker ${shared.join(', ')}.`, { sessionIds: [a.id, b.id] });
          }
        }
        const room = timed[i].room ? roomById.get(timed[i].room) : null;
        if (room && Number.isFinite(timed[i].capacity) && timed[i].capacity > 0 && room.capacity < timed[i].capacity) {
          add('warn', 'room_capacity', `Room "${room.name}" (capacity ${room.capacity}) is smaller than expected ${timed[i].capacity} for "${timed[i].title}" (${timed[i].id}).`, { sessionId: timed[i].id, roomId: room.id });
        }
      }

      res.json({ issues });
    } catch (err) {
      next(err);
    }
  });

  // ---- generators: {draft} only, nothing persisted --------------------------

  router.post('/describe', async (req, res, next) => {
    try {
      const eventSlug = str(req.body?.eventSlug, 120);
      const sessionId = str(req.body?.sessionId, 80);
      if (!eventSlug || !sessionId) return res.status(400).json({ error: 'invalid_request' });
      const event = await loadEvent(eventSlug);
      if (!event) return res.status(404).json({ error: 'not_found' });

      const { rows: [session] } = await pool.query(
        `select id, title, "start", "end", room, speakers, tags, "desc"
           from sessions where event_id = $1 and id = $2`,
        [event.id, sessionId]
      );
      if (!session) return res.status(404).json({ error: 'not_found' });

      const [roomRow] = session.room
        ? (await pool.query(`select name from rooms where event_id = $1 and id = $2`, [event.id, session.room])).rows
        : [];
      const speakerNames = (session.speakers ?? []).length
        ? (await pool.query(`select id, name from speakers where event_id = $1 and id = any($2::text[])`, [event.id, session.speakers])).rows
        : [];

      await checkLimit(pool, { userId: req.user.id });
      const parsed = await chatJson({
        messages: [
          {
            role: 'system',
            content:
              'You write session descriptions for event programs. Reply with ONLY a JSON object, no markdown:\n' +
              '{ "desc": string }\n' +
              'Rules: 1-3 short concrete sentences in English, grounded ONLY in the session data below. ' +
              'Never invent speakers, rooms, times or facts that are not in the data.',
          },
          {
            role: 'user',
            content: JSON.stringify({
              event: event.name,
              session: {
                ...session,
                roomName: roomRow?.name ?? null,
                speakers: speakerNames.map((s) => s.name),
              },
            }),
          },
        ],
        meter: { pool, eventId: event.id, userId: req.user.id, feature: 'studio_describe' },
      });
      const desc = str(parsed?.desc, 1200);
      if (!desc) return res.status(502).json({ error: 'ai_bad_response' });
      res.json({ draft: { kind: 'desc', sessionId, title: session.title, desc } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/translate', async (req, res, next) => {
    try {
      const eventSlug = str(req.body?.eventSlug, 120);
      const target = str(req.body?.target, 8).toLowerCase();
      if (!eventSlug) return res.status(400).json({ error: 'invalid_request' });
      if (!TARGET_LANGS.includes(target)) return res.status(400).json({ error: 'invalid_target' });
      const event = await loadEvent(eventSlug);
      if (!event) return res.status(404).json({ error: 'not_found' });

      let wanted = null;
      if (Array.isArray(req.body?.sessionIds)) {
        wanted = req.body.sessionIds.map((s) => str(s, 80)).filter(Boolean).slice(0, 30);
        if (!wanted.length) return res.status(400).json({ error: 'invalid_sessionIds' });
      }
      const { rows: sessions } = await pool.query(
        `select id, title, "desc" from sessions where event_id = $1 ${wanted ? 'and id = any($2::text[])' : ''} order by ordinal limit 20`,
        wanted ? [event.id, wanted] : [event.id]
      );
      if (!sessions.length) return res.status(404).json({ error: 'not_found' });

      await checkLimit(pool, { userId: req.user.id });
      const parsed = await chatJson({
        messages: [
          {
            role: 'system',
            content:
              `You translate event program entries into ${target.toUpperCase()} (sk = Slovak, de = German, en = English). ` +
              'Reply with ONLY a JSON object, no markdown:\n' +
              '{ "items": [ { "id": string, "title": string, "desc": string } ] }\n' +
              'Rules: one item per given session with the SAME id; translate title and desc; ' +
              'keep names, times and ids untouched; if a text is already in the target language, copy it.',
          },
          { role: 'user', content: JSON.stringify({ target, sessions }) },
        ],
        meter: { pool, eventId: event.id, userId: req.user.id, feature: 'studio_translate' },
      });
      const byId = new Map(sessions.map((s) => [s.id, s]));
      const items = (Array.isArray(parsed?.items) ? parsed.items : [])
        .filter((it) => it && typeof it.id === 'string' && byId.has(it.id))
        .slice(0, 20)
        .map((it) => ({
          sessionId: it.id,
          title: str(it.title, 200) || byId.get(it.id).title,
          desc: str(it.desc, 1200) || '',
        }));
      if (!items.length) return res.status(502).json({ error: 'ai_bad_response' });
      res.json({ draft: { kind: 'translate', target, items } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/announcement', async (req, res, next) => {
    try {
      const eventSlug = str(req.body?.eventSlug, 120);
      const topic = str(req.body?.topic, 200);
      const audience = AUDIENCES.includes(req.body?.audience) ? req.body.audience : 'all';
      if (!eventSlug || !topic) return res.status(400).json({ error: 'invalid_request' });
      const event = await loadEvent(eventSlug);
      if (!event) return res.status(404).json({ error: 'not_found' });

      const summary = await eventScheduleSummary(event);
      await checkLimit(pool, { userId: req.user.id });
      const parsed = await chatJson({
        messages: [
          {
            role: 'system',
            content:
              'You draft short push announcements for event attendees. Reply with ONLY a JSON object, no markdown:\n' +
              '{ "title": string, "text": string }\n' +
              'Rules: title <= 80 chars, text <= 300 chars, friendly and concrete, in English, ' +
              'grounded ONLY in the event data below (audience: ' + audience + ').',
          },
          { role: 'user', content: JSON.stringify({ topic, event: summary }) },
        ],
        meter: { pool, eventId: event.id, userId: req.user.id, feature: 'studio_announcement' },
      });
      const title = str(parsed?.title, 200);
      const text = str(parsed?.text ?? parsed?.body, 2000);
      if (!text) return res.status(502).json({ error: 'ai_bad_response' });
      res.json({ draft: { kind: 'announcement', title: title || text.slice(0, 80), text, audience } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/faq', async (req, res, next) => {
    try {
      const eventSlug = str(req.body?.eventSlug, 120);
      if (!eventSlug) return res.status(400).json({ error: 'invalid_request' });
      const event = await loadEvent(eventSlug);
      if (!event) return res.status(404).json({ error: 'not_found' });

      const cfg = event.config ?? {};
      const summary = await eventScheduleSummary(event);
      await checkLimit(pool, { userId: req.user.id });
      const parsed = await chatJson({
        messages: [
          {
            role: 'system',
            content:
              'You write an attendee FAQ for an event. Reply with ONLY a JSON object, no markdown:\n' +
              '{ "items": [ { "q": string, "a": string } ] }\n' +
              'Rules: 4-8 items; every answer grounded ONLY in the event data below (Wi-Fi, help desk, ' +
              'rooms, schedule, announcements); answers <= 200 chars, in English; skip questions the data cannot answer.',
          },
          {
            role: 'user',
            content: JSON.stringify({
              practical: {
                wifi: cfg.event?.wifi ?? null,
                helpdesk: cfg.event?.helpdesk ?? null,
                venue: cfg.event?.venue ?? null,
                date: event.date,
              },
              ...summary,
            }),
          },
        ],
        meter: { pool, eventId: event.id, userId: req.user.id, feature: 'studio_faq' },
      });
      const items = (Array.isArray(parsed?.items) ? parsed.items : [])
        .map((it) => ({ q: str(it?.q, 300), a: str(it?.a, 1000) }))
        .filter((it) => it.q && it.a)
        .slice(0, 12);
      if (!items.length) return res.status(502).json({ error: 'ai_bad_response' });
      res.json({ draft: { kind: 'faq', items } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/quiz-from-material', async (req, res, next) => {
    try {
      const eventSlug = str(req.body?.eventSlug, 120);
      if (!eventSlug) return res.status(400).json({ error: 'invalid_request' });
      const event = await loadEvent(eventSlug);
      if (!event) return res.status(404).json({ error: 'not_found' });

      // Text comes from pasted material. A materialId would need the task-20
      // materials store, which does not exist in this build — mocked there,
      // so we fail loudly instead of guessing.
      const text = str(req.body?.text, 8000);
      const materialId = str(req.body?.materialId, 120);
      if (!text && materialId) return res.status(400).json({ error: 'material_unavailable' });
      if (!text) return res.status(400).json({ error: 'invalid_material' });
      const count = Number(req.body?.count);
      const n = Number.isInteger(count) && count >= 1 && count <= 10 ? count : 5;

      await checkLimit(pool, { userId: req.user.id });
      const parsed = await chatJson({
        messages: [
          {
            role: 'system',
            content:
              'You write live-quiz questions from session material. Reply with ONLY a JSON object, no markdown:\n' +
              '{ "title": string, "questions": [ { "text": string, "options": [string, string, string, string], "correct": 0 } ] }\n' +
              `Rules: exactly ${n} question(s) grounded ONLY in the material text below; ` +
              'each with 4 short options; "correct" is the 0-based index of the single right answer; English.',
          },
          { role: 'user', content: text },
        ],
        meter: { pool, eventId: event.id, userId: req.user.id, feature: 'studio_quiz' },
      });
      const questions = normalizeQuizQuestions(parsed?.questions).slice(0, n);
      if (!questions.length) return res.status(502).json({ error: 'ai_bad_response' });
      res.json({ draft: { kind: 'quiz', title: str(parsed?.title, 200) || 'Material quiz', questions } });
    } catch (err) {
      next(err);
    }
  });

  // ---- apply: the only way a draft reaches the database ---------------------

  router.post('/apply', async (req, res, next) => {
    try {
      const eventSlug = str(req.body?.eventSlug, 120);
      const kind = str(req.body?.kind, 40);
      if (!eventSlug || !APPLY_KINDS.includes(kind)) return res.status(400).json({ error: 'invalid_request' });
      const event = await loadEvent(eventSlug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const draft = req.body?.draft;
      if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
        return res.status(400).json({ error: 'invalid_draft' });
      }

      if (kind === 'desc') {
        const sessionId = str(draft.sessionId, 80);
        const desc = str(draft.desc, 1200);
        if (!sessionId || !desc) return res.status(400).json({ error: 'invalid_draft' });
        const client = await pool.connect();
        try {
          await client.query('begin');
          const { rowCount } = await client.query(
            `update sessions set "desc" = $3 where event_id = $1 and id = $2`,
            [event.id, sessionId, desc]
          );
          if (!rowCount) {
            await client.query('rollback');
            return res.status(404).json({ error: 'not_found' });
          }
          // Keep the raw config (export/import round trip) in sync.
          await client.query(
            `update events set config = jsonb_set(config, '{sessions}',
               (select jsonb_agg(case when s->>'id' = $2 then jsonb_set(s, '{desc}', to_jsonb($3::text), true) else s end)
                  from jsonb_array_elements(config->'sessions') s))
              where id = $1 and jsonb_typeof(config->'sessions') = 'array'`,
            [event.id, sessionId, desc]
          );
          await client.query('commit');
          return res.json({ applied: { kind, sessionId } });
        } catch (err) {
          await client.query('rollback');
          throw err;
        } finally {
          client.release();
        }
      }

      if (kind === 'translate') {
        const target = str(draft.target, 8).toLowerCase();
        if (!TARGET_LANGS.includes(target)) return res.status(400).json({ error: 'invalid_draft' });
        const items = (Array.isArray(draft.items) ? draft.items : [])
          .map((it) => ({
            sessionId: str(it?.sessionId ?? it?.id, 80),
            title: str(it?.title, 200),
            desc: str(it?.desc, 1200),
          }))
          .filter((it) => it.sessionId && (it.title || it.desc))
          .slice(0, 30);
        if (!items.length) return res.status(400).json({ error: 'invalid_draft' });
        const client = await pool.connect();
        try {
          await client.query('begin');
          // Lock the row and deep-merge in JS: jsonb_set cannot create
          // intermediate path objects, so nested paths are built here.
          await client.query(`select id from events where id = $1 for update`, [event.id]);
          const { rows: [row] } = await client.query(`select config from events where id = $1`, [event.id]);
          const config = row.config ?? {};
          config.i18n ??= {};
          config.i18n[target] ??= {};
          config.i18n[target].sessions ??= {};
          let applied = 0;
          for (const it of items) {
            const { rowCount } = await client.query(
              `select 1 from sessions where event_id = $1 and id = $2`,
              [event.id, it.sessionId]
            );
            if (!rowCount) continue;
            const value = {};
            if (it.title) value.title = it.title;
            if (it.desc) value.desc = it.desc;
            config.i18n[target].sessions[it.sessionId] = value;
            applied += 1;
          }
          await client.query(`update events set config = $2::jsonb where id = $1`, [event.id, JSON.stringify(config)]);
          await client.query('commit');
          return res.json({ applied: { kind, target, count: applied } });
        } catch (err) {
          await client.query('rollback');
          throw err;
        } finally {
          client.release();
        }
      }

      if (kind === 'announcement') {
        const text = str(draft.text ?? draft.body, 2000);
        const title = str(draft.title, 200) || text.slice(0, 80);
        const audience = AUDIENCES.includes(draft.audience) ? draft.audience : 'all';
        if (!title || !text) return res.status(400).json({ error: 'invalid_draft' });
        const { rows: [row] } = await pool.query(
          `insert into announcements (event_id, title, body, audience) values ($1, $2, $3, $4) returning id`,
          [event.id, title, text, audience]
        );
        return res.json({ applied: { kind, id: row.id, audience } });
      }

      if (kind === 'faq') {
        const items = (Array.isArray(draft.items) ? draft.items : [])
          .map((it) => ({ q: str(it?.q, 300), a: str(it?.a, 1000) }))
          .filter((it) => it.q && it.a)
          .slice(0, 12);
        if (!items.length) return res.status(400).json({ error: 'invalid_draft' });
        const blocks = [
          { type: 'heading', text: 'FAQ' },
          { type: 'list', items: items.map((it) => `${it.q} — ${it.a}`.slice(0, 300)) },
        ];
        await pool.query(
          `insert into pages (event_id, slug, title, blocks) values ($1, 'faq', 'FAQ', $2::jsonb)
           on conflict (event_id, slug) do update set blocks = $2::jsonb, title = 'FAQ'`,
          [event.id, JSON.stringify(blocks)]
        );
        return res.json({ applied: { kind, pageSlug: 'faq' } });
      }

      // kind === 'quiz'
      const title = str(draft.title, 200) || 'Quiz';
      const questions = normalizeQuizQuestions(draft.questions);
      if (!questions.length) return res.status(400).json({ error: 'invalid_draft' });
      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rows: [quiz] } = await client.query(
          `insert into quizzes (event_id, title, kind) values ($1, $2, 'quiz') returning id`,
          [event.id, title]
        );
        for (const [position, q] of questions.entries()) {
          await client.query(
            `insert into quiz_questions (quiz_id, "text", options, correct, position)
             values ($1, $2, $3::jsonb, $4, $5)`,
            [quiz.id, q.text, JSON.stringify(q.options), q.correct, position]
          );
        }
        await client.query('commit');
        return res.json({ applied: { kind, quizId: quiz.id, count: questions.length } });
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

  router.use(handleAiError);
  return router;
}
