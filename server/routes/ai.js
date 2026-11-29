// AI routes (task 08): attendee Q&A assistant, admin "describe your event"
// draft config, AI quiz questions and AI-generated block pages. All LLM
// calls happen here on the server via server/llm.js — the API key never
// reaches the browser. The events router is path-scoped (assistant, quiz ai,
// pages) and must be mounted before live.js, which guards all /:slug paths.
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { requireAuth, requireRole } from '../auth.js';
import { chat, chatJson, LlmError } from '../llm.js';
import { getEventConfig } from '../services/eventConfig.js';

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function compact(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

function slugify(text) {
  const slug = String(text)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, 100);
}

async function uniquePageSlug(pool, eventId, base) {
  let slug = base || 'page';
  for (let n = 2; n <= 60; n++) {
    const { rowCount } = await pool.query(
      'select 1 from pages where event_id = $1 and slug = $2',
      [eventId, slug]
    );
    if (!rowCount) return slug;
    slug = `${base}-${n}`;
  }
  return `${base || 'page'}-${randomUUID().slice(0, 8)}`;
}

// Maps LLM client failures to HTTP: not configured -> 503, everything else
// (timeout, upstream HTTP error, unparsable JSON, empty answer) -> 502.
function handleAiError(err, req, res, next) {
  if (err instanceof LlmError) {
    const status = err.code === 'llm_not_configured' ? 503 : 502;
    return res.status(status).json({ error: err.code });
  }
  next(err);
}

// ---- Prompt builders ------------------------------------------------------

function assistantMessages(eventName, configJson) {
  return [
    {
      role: 'system',
      content:
        `You are the Evvy event assistant for the event "${eventName}". ` +
        'Answer the attendee using ONLY the event data below. Be concise and concrete. ' +
        'Reply in the language of the question (English, Slovak or German). ' +
        'If the answer is not in the data, say you do not know and point to the help desk.\n\n' +
        `EVENT DATA (JSON):\n${configJson}`,
    },
  ];
}

function draftMessages(description) {
  return [
    {
      role: 'system',
      content:
        'You draft event configs for Evvy, an event companion app. From the description, ' +
        'produce a realistic one-day schedule. Reply with ONLY a JSON object, no markdown:\n' +
        '{\n' +
        '  "event": { "name": string, "date": string },\n' +
        '  "rooms": [ { "id": "r1", "name": string, "capacity": number } ],\n' +
        '  "speakers": [ { "id": "sp1", "name": string, "role": string } ],\n' +
        '  "sessions": [ { "id": "s1", "title": string, "start": "HH:MM", "end": "HH:MM", "room": "r1", "speakers": ["sp1"], "tags": ["string"], "desc": string } ],\n' +
        '  "announcements": [ { "at": "HH:MM", "text": string } ]\n' +
        '}\n' +
        'Rules: consecutive ids (r1, r2, ...; sp1, ...; s1, ...); every session references a room id; ' +
        'sessions must not overlap within the same room; include at least one session; ' +
        'times as 24h HH:MM; texts in English. Event date "" if unknown.\n\n' +
        `DESCRIPTION:\n${description}`,
    },
  ];
}

function quizMessages(eventName, topic, count) {
  return [
    {
      role: 'system',
      content:
        'You write live-quiz questions for event audiences. Reply with ONLY a JSON object, no markdown:\n' +
        '{ "title": string, "questions": [ { "text": string, "options": [string, string, string, string], "correct": 0 } ] }\n' +
        `Rules: exactly ${count} question(s) about "${topic}" for the event "${eventName}". ` +
        'Each question has 4 short options; "correct" is the 0-based index of the single right answer. ' +
        'Only one option may be correct. Keep texts short and friendly.\n',
    },
  ];
}

function pageMessages(eventName, prompt) {
  return [
    {
      role: 'system',
      content:
        'You are the Evvy page builder. Compose a simple event page. Reply with ONLY a JSON object, no markdown:\n' +
        '{\n' +
        '  "title": string,\n' +
        '  "blocks": [\n' +
        '    { "type": "heading", "text": string },\n' +
        '    { "type": "text", "text": string },\n' +
        '    { "type": "image", "src": string, "alt": string },\n' +
        '    { "type": "list", "items": [string] },\n' +
        '    { "type": "button", "label": string, "href": string }\n' +
        '  ]\n' +
        '}\n' +
        `Rules: 4-8 blocks making a useful page about "${prompt}" for the event "${eventName}". ` +
        'Image src must be an https:// URL (https://picsum.photos/seed/<word>/800/500 works as a placeholder). ' +
        'Button href must be an https://, mailto: or # URL. No other block types.\n',
    },
  ];
}

// LLM output normalizers (the model is untrusted input) ----------------------
// Button/image hrefs and srcs must never be executable URLs (javascript: …).

// Only web, mail, in-page and same-origin targets are allowed.
export const SAFE_HREF_RE = /^(?:https?:|mailto:|#|\/)/;
// Image sources: web or same-origin/data URLs.
const SAFE_SRC_RE = /^(?:https?:\/\/|\/|data:image\/)/;

function normalizeQuizQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  const clean = [];
  for (const raw of rawQuestions.slice(0, 50)) {
    const text = str(raw?.text, 1000);
    if (!text) continue;
    const options = [
      ...new Set(
        (Array.isArray(raw?.options) ? raw.options : [])
          .slice(0, 6)
          .map((o) => str(o, 200))
          .filter(Boolean)
      ),
    ];
    if (options.length < 2) continue;
    const correct = raw?.correct;
    if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) continue;
    clean.push({ text, options, correct });
  }
  return clean;
}

export function normalizeBlocks(rawBlocks) {
  if (!Array.isArray(rawBlocks)) return [];
  const blocks = [];
  for (const raw of rawBlocks.slice(0, 60)) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.type === 'heading') {
      const text = str(raw.text, 200);
      if (text) blocks.push({ type: 'heading', text });
    } else if (raw.type === 'text') {
      const text = str(raw.text, 2000);
      if (text) blocks.push({ type: 'text', text });
    } else if (raw.type === 'image') {
      const src = str(raw.src, 1000);
      if (SAFE_SRC_RE.test(src)) {
        blocks.push({ type: 'image', src, alt: str(raw.alt, 300) });
      }
    } else if (raw.type === 'list') {
      const items = (Array.isArray(raw.items) ? raw.items : [])
        .slice(0, 20)
        .map((item) => str(item, 300))
        .filter(Boolean);
      if (items.length) blocks.push({ type: 'list', items });
    } else if (raw.type === 'button') {
      const label = str(raw.label, 100);
      const href = str(raw.href, 1000);
      if (label && href && SAFE_HREF_RE.test(href)) blocks.push({ type: 'button', label, href });
    }
  }
  return blocks;
}

function normalizeEventDraft(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const sessionsIn = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  if (sessionsIn.length === 0) return null;

  const rooms = (Array.isArray(parsed.rooms) ? parsed.rooms : []).slice(0, 20).map((raw, i) =>
    compact({
      id: str(raw?.id, 80) || `r${i + 1}`,
      name: str(raw?.name, 200) || `Room ${i + 1}`,
      capacity: Number.isFinite(raw?.capacity) ? Math.max(0, Math.round(raw.capacity)) : undefined,
    })
  );
  const roomIds = new Set(rooms.map((r) => r.id));

  const speakers = [];
  for (const [i, raw] of (Array.isArray(parsed.speakers) ? parsed.speakers : []).slice(0, 50).entries()) {
    const name = str(raw?.name, 200);
    if (!name) continue;
    speakers.push(compact({ id: str(raw?.id, 80) || `sp${i + 1}`, name, role: str(raw?.role, 200) || undefined }));
  }
  const speakerIds = new Set(speakers.map((s) => s.id));

  const sessions = [];
  for (const [i, raw] of sessionsIn.slice(0, 50).entries()) {
    const room = str(raw?.room, 80);
    const speakersRef = (Array.isArray(raw?.speakers) ? raw.speakers : [])
      .slice(0, 10)
      .map((s) => str(s, 80))
      .filter((s) => speakerIds.has(s));
    sessions.push(
      compact({
        id: str(raw?.id, 80) || `s${i + 1}`,
        title: str(raw?.title, 200) || `Session ${i + 1}`,
        start: str(raw?.start, 20),
        end: str(raw?.end, 20),
        room: room && roomIds.has(room) ? room : room || undefined,
        speakers: speakersRef.length ? speakersRef : undefined,
        tags: (Array.isArray(raw?.tags) ? raw.tags : []).slice(0, 8).map((t) => str(t, 40)).filter(Boolean),
        desc: str(raw?.desc, 1000) || undefined,
      })
    );
  }

  const announcements = (Array.isArray(parsed.announcements) ? parsed.announcements : [])
    .slice(0, 20)
    .map((raw) => compact({ at: str(raw?.at, 20), text: str(raw?.text, 500) || undefined }))
    .filter((a) => a.text);

  const people = (Array.isArray(parsed.people) ? parsed.people : []).slice(0, 50).map((raw) =>
    compact({
      name: str(raw?.name, 200) || undefined,
      from: str(raw?.from, 200) || undefined,
      role: str(raw?.role, 200) || undefined,
      tags: (Array.isArray(raw?.tags) ? raw.tags : []).slice(0, 8).map((t) => str(t, 40)).filter(Boolean),
      langs: (Array.isArray(raw?.langs) ? raw.langs : []).slice(0, 8).map((l) => str(l, 8)).filter(Boolean),
    })
  ).filter((p) => p.name);

  const draft = compact({
    event: compact({
      name: str(parsed.event?.name, 200) || 'Untitled event',
      date: str(parsed.event?.date, 40) || undefined,
    }),
    rooms: rooms.length ? rooms : undefined,
    speakers: speakers.length ? speakers : undefined,
    sessions,
    announcements: announcements.length ? announcements : undefined,
    people: people.length ? people : undefined,
  });
  return draft;
}

// ---- Routers ---------------------------------------------------------------

export function createAiEventsRouter(pool) {
  const router = Router();

  async function loadEvent(req, res, next) {
    try {
      const { rows } = await pool.query(
        'select id, slug, name from events where slug = $1 limit 1',
        [req.params.slug]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  }

  // Attendee assistant: any signed-in user, event config as grounding context.
  router.post('/:slug/assistant', requireAuth, loadEvent, async (req, res, next) => {
    try {
      const question = str(req.body?.question, 2000);
      if (question.length < 1) return res.status(400).json({ error: 'invalid_question' });

      const config = await getEventConfig(pool, req.event.slug);
      if (!config) return res.status(404).json({ error: 'not_found' });
      const context = JSON.stringify({
        event: config.event,
        rooms: config.rooms,
        sessions: config.sessions,
        announcements: config.announcements,
        people: config.people,
      });

      const answer = await chat({
        messages: [
          ...assistantMessages(req.event.name, context),
          { role: 'user', content: question },
        ],
      });
      if (!answer.trim()) throw new LlmError('llm_bad_response');
      res.json({ answer: answer.trim().slice(0, 4000) });
    } catch (err) {
      next(err);
    }
  });

  // AI quiz questions -> a real task-07 quiz (draft state), same tables.
  router.post('/:slug/quizzes/ai', requireRole('admin', 'staff'), loadEvent, async (req, res, next) => {
    try {
      const topic = str(req.body?.topic, 200);
      if (topic.length < 1) return res.status(400).json({ error: 'invalid_topic' });
      const count = req.body?.count ?? 5;
      if (!Number.isInteger(count) || count < 1 || count > 20) {
        return res.status(400).json({ error: 'invalid_count' });
      }

      const parsed = await chatJson({ messages: quizMessages(req.event.name, topic, count) });
      const questions = normalizeQuizQuestions(parsed?.questions).slice(0, count);
      if (questions.length < count) return res.status(502).json({ error: 'ai_bad_response' });

      const client = await pool.connect();
      try {
        await client.query('begin');
        const title = str(parsed?.title, 200) || `${topic} quiz`;
        const { rows: [quiz] } = await client.query(
          `insert into quizzes (event_id, title, kind) values ($1, $2, 'quiz') returning *`,
          [req.event.id, title]
        );
        const out = [];
        for (const [position, q] of questions.entries()) {
          const { rows: [row] } = await client.query(
            `insert into quiz_questions (quiz_id, "text", options, correct, position)
             values ($1, $2, $3::jsonb, $4, $5) returning *`,
            [quiz.id, q.text, JSON.stringify(q.options), q.correct, position]
          );
          out.push({
            id: row.id,
            quiz_id: row.quiz_id,
            text: row.text,
            options: row.options,
            correct: row.correct,
            position: row.position,
          });
        }
        await client.query('commit');
        res.status(201).json({
          id: quiz.id,
          event_id: quiz.event_id,
          title: quiz.title,
          kind: quiz.kind,
          state: quiz.state,
          current_question_id: quiz.current_question_id,
          created_at: quiz.created_at,
          questions: out,
        });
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

  // AI page builder: stores a block page and returns it (with its slug).
  router.post('/:slug/pages/ai', requireRole('admin', 'staff'), loadEvent, async (req, res, next) => {
    try {
      const prompt = str(req.body?.prompt, 1000);
      if (prompt.length < 1) return res.status(400).json({ error: 'invalid_prompt' });

      const parsed = await chatJson({ messages: pageMessages(req.event.name, prompt) });
      const blocks = normalizeBlocks(parsed?.blocks);
      if (blocks.length === 0) return res.status(502).json({ error: 'ai_bad_response' });
      const title = str(parsed?.title, 200) || prompt.slice(0, 80);

      const slug = await uniquePageSlug(pool, req.event.id, slugify(title));
      const { rows: [page] } = await pool.query(
        `insert into pages (event_id, slug, title, blocks)
         values ($1, $2, $3, $4::jsonb)
         returning id, event_id, slug, title, blocks, created_at`,
        [req.event.id, slug, title, JSON.stringify(blocks)]
      );
      res.status(201).json(page);
    } catch (err) {
      next(err);
    }
  });

  // Public page read — no login (visitors follow a QR/link).
  // Task 22: pages flagged staff_only (e.g. the staff instructions) answer
  // 404 here for everyone except signed-in admin/staff.
  router.get('/:slug/pages/:page', loadEvent, async (req, res, next) => {
    try {
      const { rows: [page] } = await pool.query(
        `select slug, title, blocks, staff_only, created_at
           from pages
          where event_id = $1 and slug = $2
          limit 1`,
        [req.event.id, req.params.page]
      );
      if (!page) return res.status(404).json({ error: 'not_found' });
      const isStaffish = req.user && (req.user.role === 'admin' || req.user.role === 'staff');
      if (page.staff_only && !isStaffish) return res.status(404).json({ error: 'not_found' });
      const { staff_only, ...out } = page;
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  router.use(handleAiError);
  return router;
}

// Admin/staff AI helpers mounted at /api/admin/ai. Nothing is saved here:
// the draft config is returned for review and can be applied through the
// task-04 PUT /api/admin/events/:slug/config.
export function createAdminAiRouter(pool) {
  const router = Router();
  router.use(requireRole('admin', 'staff'));

  router.post('/event-draft', async (req, res, next) => {
    try {
      const description = str(req.body?.description, 4000);
      if (description.length < 1) return res.status(400).json({ error: 'invalid_description' });
      const parsed = await chatJson({ messages: draftMessages(description) });
      const draft = normalizeEventDraft(parsed);
      if (!draft) return res.status(502).json({ error: 'ai_bad_response' });
      res.json(draft);
    } catch (err) {
      next(err);
    }
  });

  router.use(handleAiError);
  return router;
}
