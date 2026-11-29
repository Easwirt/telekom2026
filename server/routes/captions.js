// Live captions with on-demand translation (task 23, stories 31-32).
// The caption SOURCE is MOCKED (clearly labelled in the UI): staff/speakers
// type lines, or an admin starts a scripted demo transcript (fixed 12 lines,
// one per CAPTION_DEMO_MS, default 4 s — no audio capture, no STT).
// Translation runs server-side on first request via the llm.js fast model and
// is cached in caption_translations; when the LLM is unreachable the original
// text is returned with translated:false. Every route lists its required
// role: unauthenticated = 401, wrong role = 403.
import { Router } from 'express';
import { requireRole } from '../auth.js';
import { broadcast } from '../ws.js';
import { chat, LlmError } from '../llm.js';

const VIEWER_LANGS = ['en', 'sk', 'de'];
const LANG_NAME = { en: 'English', sk: 'Slovak', de: 'German' };
const TEXT_MAX = 2000;
const SESSION_MAX = 80;
const SOURCE_LANG_RE = /^[a-z]{2,8}$/;
const TRANSLATE_TIMEOUT_MS = 8_000;
const LIST_LIMIT = 200;

// The scripted demo transcript (MOCKED caption source, 12 lines).
const DEMO_LINES = [
  'Welcome everyone, let us get started.',
  'Today we look at what 5G means for everyday apps.',
  'First, a quick story from last year.',
  'Our network now handles ten times more devices.',
  'Latency dropped below ten milliseconds.',
  'That changes how factories schedule their machines.',
  'Here is a live demo of the dashboard.',
  'Notice the numbers updating in real time.',
  'Security was part of the design from day one.',
  'We encrypt every link between the towers.',
  'To sum up: build small, measure everything.',
  'Thank you — I am happy to take questions.',
];

function demoIntervalMs() {
  const n = Number(process.env.CAPTION_DEMO_MS);
  return Number.isFinite(n) && n >= 0 ? n : 4000;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readViewerLang(raw) {
  return VIEWER_LANGS.includes(raw) ? raw : 'en';
}

export function createCaptionsRouter(pool) {
  const router = Router();

  // Resolves :slug to the event for every captions subpath (read GETs are
  // public; POST/demo check auth per route below).
  router.use('/:slug/captions', async (req, res, next) => {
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

  // Appends one caption with the next per-session seq. The single INSERT ..
  // SELECT is atomic; the unique (event_id, session_id, seq) constraint is the
  // backstop and a rare loser simply retries.
  async function appendCaption(eventId, sessionId, lang, text) {
    for (let attempt = 0; ; attempt++) {
      try {
        const { rows } = await pool.query(
          `insert into captions (event_id, session_id, lang, "text", seq)
           select $1, $2, $3, $4,
                  coalesce((select max(seq) from captions
                             where event_id = $1 and session_id = $2), 0) + 1
           returning id, session_id, lang, "text" as text, seq, created_at`,
          [eventId, sessionId, lang, text]
        );
        return rows[0];
      } catch (err) {
        if (err?.code === '23505' && attempt < 3) continue; // seq race — retry
        throw err;
      }
    }
  }

  // POST /:slug/captions {sessionId, lang, text} — staff/speaker/admin.
  router.post('/:slug/captions', requireRole('admin', 'staff', 'speaker'), async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const sessionId = String(body.sessionId ?? body.session_id ?? '').trim();
      const lang = String(body.lang ?? 'en').trim().toLowerCase();
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!sessionId || sessionId.length > SESSION_MAX) {
        return res.status(400).json({ error: 'invalid_session' });
      }
      if (!SOURCE_LANG_RE.test(lang)) return res.status(400).json({ error: 'invalid_lang' });
      if (text.length < 1 || text.length > TEXT_MAX) {
        return res.status(400).json({ error: 'invalid_text' });
      }
      const known = await pool.query(
        'select 1 from sessions where event_id = $1 and id = $2 limit 1',
        [req.event.id, sessionId]
      );
      if (!known.rows[0]) return res.status(400).json({ error: 'invalid_session' });

      const caption = await appendCaption(req.event.id, sessionId, lang, text);
      broadcast(`event:${req.event.slug}`, 'caption', { caption });
      res.status(201).json(caption);
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/captions?session=&after=<seq>&lang=en|sk|de — PUBLIC.
  // Returns captions with seq > after (asc), translated to the viewer
  // language on first request (cached); LLM outage -> original + translated:false.
  router.get('/:slug/captions', async (req, res, next) => {
    try {
      const sessionId = String(req.query.session ?? '').trim();
      if (!sessionId) return res.status(400).json({ error: 'bad_request' });
      const viewerLang = readViewerLang(req.query.lang);
      const afterRaw = Number.parseInt(String(req.query.after ?? '0'), 10);
      const after = Number.isFinite(afterRaw) && afterRaw >= 0 ? afterRaw : 0;

      const { rows } = await pool.query(
        `select id, session_id, lang, "text" as text, seq, created_at
           from captions
          where event_id = $1 and session_id = $2 and seq > $3
          order by seq asc
          limit $4`,
        [req.event.id, sessionId, after, LIST_LIMIT]
      );
      if (rows.length === 0) return res.json([]);

      // Collect every missing translation first, then translate in parallel.
      const missing = [];
      const cached = new Map();
      const todo = rows.filter((row) => row.lang !== viewerLang);
      if (todo.length > 0) {
        const ids = todo.map((row) => row.id);
        const { rows: hits } = await pool.query(
          `select caption_id, "text" from caption_translations
            where lang = $1 and caption_id = any($2::uuid[])`,
          [viewerLang, ids]
        );
        for (const hit of hits) cached.set(hit.caption_id, hit.text);
        for (const row of todo) if (!cached.has(row.id)) missing.push(row);
      }

      const results = await Promise.allSettled(
        missing.map(async (row) => {
          const translated = await translateText(row.text, viewerLang);
          if (translated === null) throw new LlmError('llm_bad_response');
          await pool.query(
            `insert into caption_translations (caption_id, lang, "text")
             values ($1, $2, $3) on conflict (caption_id, lang) do nothing`,
            [row.id, viewerLang, translated]
          );
          return { id: row.id, text: translated };
        })
      );
      for (const [i, result] of results.entries()) {
        if (result.status === 'fulfilled') cached.set(missing[i].id, result.value.text);
      }

      res.json(
        rows.map((row) => {
          const translatedText = row.lang === viewerLang ? null : cached.get(row.id) ?? null;
          return {
            id: row.id,
            session_id: row.session_id,
            seq: row.seq,
            lang: row.lang,
            text: translatedText ?? row.text,
            created_at: row.created_at,
            translated: translatedText !== null,
          };
        })
      );
    } catch (err) {
      next(err);
    }
  });

  // ---- MOCKED demo transcript (admin) ----------------------------------
  // GET /:slug/captions/stream-demo?session= — SSE. Starts the scripted feed
  // for that session: each line is stored, broadcast over WS ({type:'caption'})
  // and pushed to every connected SSE watcher. A feed already running for the
  // same session is joined, never duplicated.
  const activeDemos = new Map(); // `${eventId}:${sessionId}` -> pump

  function startDemoPump(event, sessionId) {
    const key = `${event.id}:${sessionId}`;
    const pump = { watchers: new Set(), stopped: false };
    const sseWrite = (res, event2, payload) => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${event2}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        pump.watchers.delete(res);
      }
    };

    (async () => {
      const interval = demoIntervalMs();
      for (let i = 0; i < DEMO_LINES.length && !pump.stopped; i++) {
        if (i > 0) await sleep(interval);
        const caption = await appendCaption(event.id, sessionId, 'en', DEMO_LINES[i]);
        broadcast(`event:${event.slug}`, 'caption', { caption });
        for (const watcher of pump.watchers) sseWrite(watcher, 'caption', { caption });
      }
      for (const watcher of pump.watchers) sseWrite(watcher, 'end', { ok: true, lines: DEMO_LINES.length });
      for (const watcher of pump.watchers) {
        try { watcher.end(); } catch { /* already gone */ }
      }
      activeDemos.delete(key);
    })().catch((err) => {
      console.error('[evvy] caption demo feed failed:', err.message);
      for (const watcher of pump.watchers) {
        try { watcher.end(); } catch { /* already gone */ }
      }
      activeDemos.delete(key);
    });
    return pump;
  }

  router.get('/:slug/captions/stream-demo', requireRole('admin'), async (req, res, next) => {
    try {
      const sessionId = String(req.query.session ?? '').trim();
      if (!sessionId || sessionId.length > SESSION_MAX) {
        return res.status(400).json({ error: 'invalid_session' });
      }
      const known = await pool.query(
        'select 1 from sessions where event_id = $1 and id = $2 limit 1',
        [req.event.id, sessionId]
      );
      if (!known.rows[0]) return res.status(400).json({ error: 'invalid_session' });

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 3000\n\n');

      const key = `${req.event.id}:${sessionId}`;
      let pump = activeDemos.get(key);
      if (!pump) {
        pump = startDemoPump(req.event, sessionId);
        activeDemos.set(key, pump);
      }
      pump.watchers.add(res);
      req.on('close', () => pump.watchers.delete(res));
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// One fast-model translation call. Returns the cleaned translation, or null
// when the LLM is unavailable / returns nothing usable.
async function translateText(text, targetLang) {
  try {
    const reply = await chat({
      model: 'fast',
      timeoutMs: TRANSLATE_TIMEOUT_MS,
      messages: [
        {
          role: 'system',
          content:
            `You translate live captions for an event app. Translate the user's text into ` +
            `${LANG_NAME[targetLang] ?? targetLang} (${targetLang}). ` +
            'Reply with the translation only — no quotes, no notes, no language names.',
        },
        { role: 'user', content: text },
      ],
    });
    const clean = String(reply).trim().replace(/^["'“”]+|["'“”]+$/g, '').trim();
    return clean.length > 0 ? clean.slice(0, 4000) : null;
  } catch {
    return null; // LLM unavailable -> caller falls back to the original text
  }
}
