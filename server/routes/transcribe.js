// Real live transcription + session replays (task 30). A speaker/staff device
// records the room microphone (optionally with the camera) in the browser;
// ~5 s MediaRecorder chunks are uploaded here, transcribed with an
// OpenAI-compatible STT endpoint (server/services/stt.js) and pushed as live
// captions over the task-23 caption WS — with per-viewer translation intact.
// On stop the chunks are concatenated into a replay (full.webm +
// transcript.vtt/txt), registered in task 24's `recordings` table (local
// /uploads/... path for internal recordings; the https-only rule keeps
// applying to EXTERNAL links), and an LLM post-pass adds summary, chapters
// and key quotes. Every route lists its required role: unauthenticated = 401,
// wrong role = 403.
import { Router } from 'express';
import express from 'express';
import multer from 'multer';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { requireRole } from '../auth.js';
import { broadcast } from '../ws.js';
import { chat, chatJson, LlmError } from '../llm.js';
import { probeStt, transcribeAudio, sttConfig, SttError } from '../services/stt.js';
import { uploadDir } from './maps.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHUNK_MAX_BYTES = 2 * 1024 * 1024; // <= 2 MB per ~5 s chunk (task spec)
const SESSION_MAX = 80;
const SOURCE_LANG_RE = /^[a-z]{2,8}$/;
const VIEWER_LANGS = ['en', 'sk', 'de'];
const LANG_NAME = { en: 'English', sk: 'Slovak', de: 'German' };
const TRANSLATE_TIMEOUT_MS = 8_000;
const CAPTION_MAX = 2000; // mirrors the captions table check
const DEFAULT_CHUNK_MS = 5000; // used when the client sends no offsetMs

// mime -> file extension for stored chunks (MediaRecorder webm by default)
const MIME_EXT = new Map([
  ['audio/webm', '.webm'],
  ['video/webm', '.webm'],
  ['audio/ogg', '.ogg'],
  ['audio/mp4', '.m4a'],
  ['video/mp4', '.mp4'],
]);

// First bytes we accept as media: EBML (webm/mkv), MP4 (ftyp), Ogg. Anything
// else is rejected, so random payloads cannot masquerade as recordings.
function sniffMedia(buf) {
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  if (buf.length >= 8 && buf.toString('latin1', 4, 8) === 'ftyp') return true;
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'OggS') return true;
  return false;
}

// uploads/recordings/<event>/<session>/<recId>/NNNN.webm — under the shared
// uploads volume so replays survive rebuilds.
function recDir(slug, sessionId, recId) {
  return join(uploadDir(), 'recordings', slug, sessionId, recId);
}

function recMediaUrl(slug, sessionId, recId) {
  return `/uploads/recordings/${encodeURIComponent(slug)}/${encodeURIComponent(sessionId)}/${recId}/full.webm`;
}

function chunkFileName(seq, mime) {
  return `${String(seq).padStart(4, '0')}${MIME_EXT.get(String(mime).toLowerCase()) ?? '.webm'}`;
}

function vttTimestamp(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const h = Math.floor(clamped / 3_600_000);
  const m = Math.floor((clamped % 3_600_000) / 60_000);
  const s = Math.floor((clamped % 60_000) / 1000);
  const frac = clamped % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(frac).padStart(3, '0')}`;
}

// WebVTT from captions that carry start_ms/end_ms (replay captions).
export function buildVtt(cues) {
  const lines = ['WEBVTT', ''];
  for (const cue of cues) {
    const start = cue.start_ms ?? 0;
    const end = cue.end_ms ?? start + 3000;
    lines.push(`${vttTimestamp(start)} --> ${vttTimestamp(Math.max(end, start + 1))}`);
    lines.push(...String(cue.text).split('\n'));
    lines.push('');
  }
  return lines.join('\n');
}

export function buildTranscriptTxt(cues) {
  const stamp = (ms) => {
    const total = Math.floor(Math.max(0, ms ?? 0) / 1000);
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  };
  return cues.map((c) => `[${stamp(c.start_ms)}] ${c.text}`).join('\n') + (cues.length ? '\n' : '');
}

export function createTranscribeRouter(pool) {
  const router = Router();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: CHUNK_MAX_BYTES, files: 1 },
  });

  // Resolves :slug for every transcribe subpath (read GETs are public; POSTs
  // check auth per route below).
  router.use(/^\/([^/]+)(?=\/|$)/, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select id, slug, name, status from events where slug = $1 or id::text = $1 limit 1',
        [req.params[0]]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  // Appends one timed caption with the next per-session seq (same atomic
  // INSERT..SELECT + retry pattern as the task-23 captions router, which also
  // owns the unique (event_id, session_id, seq) backstop).
  async function appendTimedCaption(eventId, sessionId, lang, text, { startMs = null, endMs = null, recId = null } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        const { rows } = await pool.query(
          `insert into captions (event_id, session_id, lang, "text", seq, start_ms, end_ms, rec_id)
           select $1, $2, $3, $4,
                  coalesce((select max(seq) from captions
                             where event_id = $1 and session_id = $2), 0) + 1,
                  $5, $6, $7
           returning id, session_id, lang, "text" as text, seq, start_ms, end_ms, rec_id, created_at`,
          [eventId, sessionId, lang, text, startMs, endMs, recId]
        );
        return rows[0];
      } catch (err) {
        if (err?.code === '23505' && attempt < 3) continue; // seq race — retry
        throw err;
      }
    }
  }

  // POST /:slug/sessions/:id/audio-chunk — SPEAKER/STAFF/ADMIN. Multipart
  // media chunk (<= 2 MB): file field `chunk`, fields seq/recId/lang/
  // offsetMs/hasVideo. The first chunk opens the rec_session; later ones
  // append. With server STT available every segment becomes a caption
  // (start_ms/end_ms relative to the recording start) broadcast over the
  // caption WS; without it the chunk is only stored (transcribed:false) and
  // the capture page falls back to the Web Speech API.
  router.post('/:slug/sessions/:id/audio-chunk', requireRole('admin', 'staff', 'speaker'), (req, res, next) => {
    upload.single('chunk')(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'chunk_too_large' : 'invalid_chunk' });
      }
      if (err) return res.status(400).json({ error: err.message || 'invalid_chunk' });
      next();
    });
  }, async (req, res, next) => {
    try {
      const sessionId = String(req.params.id ?? '').trim();
      if (!sessionId || sessionId.length > SESSION_MAX || /[\\/]|\.\./.test(sessionId)) {
        return res.status(400).json({ error: 'invalid_session' });
      }
      if (!req.file || req.file.size === 0) return res.status(400).json({ error: 'no_file' });
      // Magic bytes only matter for the chunk that OPENS the recording (the
      // one carrying the EBML/ftyp header). MediaRecorder timeslice chunks
      // after it are a continuation of the same stream — no header, still
      // valid media.
      if (!req.body?.recId && !sniffMedia(req.file.buffer)) {
        return res.status(400).json({ error: 'invalid_media' });
      }

      const known = await pool.query(
        'select 1 from sessions where event_id = $1 and id = $2 limit 1',
        [req.event.id, sessionId]
      );
      if (!known.rows[0]) return res.status(400).json({ error: 'invalid_session' });

      const mime = String(req.file.mimetype ?? 'audio/webm').toLowerCase();
      const lang = SOURCE_LANG_RE.test(String(req.body?.lang ?? 'en').trim().toLowerCase())
        ? String(req.body.lang).trim().toLowerCase()
        : 'en';
      const hasVideo = ['1', 'true', 'yes'].includes(String(req.body?.hasVideo ?? '').toLowerCase());
      const offsetMsRaw = Number.parseInt(String(req.body?.offsetMs ?? ''), 10);
      const chunkStartMs = Number.isFinite(offsetMsRaw) && offsetMsRaw >= 0 ? offsetMsRaw : null;

      // Resolve or open the recording session.
      let rec;
      const recIdRaw = String(req.body?.recId ?? '').trim();
      if (recIdRaw) {
        if (!UUID_RE.test(recIdRaw)) return res.status(400).json({ error: 'invalid_rec' });
        const { rows } = await pool.query(
          `select id, status from rec_sessions
            where id = $1 and event_id = $2 and session_id = $3 limit 1`,
          [recIdRaw, req.event.id, sessionId]
        );
        if (!rows[0]) return res.status(404).json({ error: 'not_found' });
        if (rows[0].status !== 'recording') return res.status(409).json({ error: 'rec_closed' });
        rec = rows[0];
      } else {
        const { rows } = await pool.query(
          `insert into rec_sessions (event_id, session_id, started_by, mime, has_video, status)
           values ($1, $2, $3, $4, $5, 'recording')
           returning id, status`,
          [req.event.id, sessionId, req.user.id, mime, hasVideo]
        );
        rec = rows[0];
      }

      // Chunk seq: from the client or auto-increment.
      let seq = null;
      const seqRaw = Number.parseInt(String(req.body?.seq ?? ''), 10);
      if (Number.isFinite(seqRaw) && seqRaw >= 0) seq = seqRaw;
      if (seq === null) {
        const { rows } = await pool.query(
          'select coalesce(max(seq), -1) + 1 as next from rec_chunks where rec_id = $1',
          [rec.id]
        );
        seq = rows[0].next;
      }

      const dir = recDir(req.event.slug, sessionId, rec.id);
      await mkdir(dir, { recursive: true });
      const fileName = chunkFileName(seq, mime);
      const absPath = join(dir, fileName);
      await writeFile(absPath, req.file.buffer);

      // Transcribe (server STT, cached startup probe). Any STT failure must
      // never lose the chunk — it only degrades to the browser fallback.
      const { rows: inserted } = await pool.query(
        `insert into rec_chunks (rec_id, seq, path, bytes, transcribed)
         values ($1, $2, $3, $4, false)
         on conflict (rec_id, seq) do nothing
         returning rec_id, seq`,
        [rec.id, seq, absPath, req.file.size]
      );
      if (!inserted[0]) return res.status(409).json({ error: 'seq_taken' });

      const captions = [];
      let transcribed = false;
      if (await probeStt()) {
        try {
          const result = await transcribeAudio(req.file.buffer, { mimeType: mime, filename: fileName, lang });
          const base = chunkStartMs ?? seq * DEFAULT_CHUNK_MS;
          for (const seg of result.segments) {
            const text = seg.text.slice(0, CAPTION_MAX);
            if (!text) continue;
            const caption = await appendTimedCaption(req.event.id, sessionId, lang, text, {
              startMs: base + (seg.start_ms ?? 0),
              endMs: seg.end_ms === null ? null : base + seg.end_ms,
              recId: rec.id,
            });
            captions.push(caption);
            broadcast(`event:${req.event.slug}`, 'caption', { caption });
          }
          transcribed = captions.length > 0 || result.text.length > 0;
          await pool.query('update rec_chunks set transcribed = true where rec_id = $1 and seq = $2', [rec.id, seq]);
        } catch (err) {
          // STT outage on a single chunk: keep the replay, skip the captions.
          console.error('[evvy] chunk transcription failed:', err.message ?? err.code);
        }
      }

      res.status(201).json({
        ok: true,
        recId: rec.id,
        seq,
        bytes: req.file.size,
        transcribed,
        stt: transcribed ? 'server' : (sttConfig() ? 'unavailable' : 'unconfigured'),
        captions,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /:slug/sessions/:id/recordings/:recId/caption — SPEAKER/STAFF/ADMIN.
  // Browser (Web Speech) fallback: one final caption line of an OPEN
  // recording, with startMs/endMs relative to the recording start. It is
  // stored with rec_id so the replay transcript, VTT and AI post-pass see it,
  // and broadcast on the caption WS exactly like server STT segments.
  router.post('/:slug/sessions/:id/recordings/:recId/caption', requireRole('admin', 'staff', 'speaker'), async (req, res, next) => {
    try {
      const sessionId = String(req.params.id ?? '').trim();
      const recId = String(req.params.recId ?? '').trim();
      if (!sessionId || sessionId.length > SESSION_MAX || /[\\/]|\.\./.test(sessionId)) {
        return res.status(400).json({ error: 'invalid_session' });
      }
      if (!UUID_RE.test(recId)) return res.status(400).json({ error: 'invalid_rec' });

      const text = String(req.body?.text ?? '').trim().slice(0, CAPTION_MAX);
      if (!text) return res.status(400).json({ error: 'invalid_text' });
      const lang = SOURCE_LANG_RE.test(String(req.body?.lang ?? 'en').trim().toLowerCase())
        ? String(req.body.lang).trim().toLowerCase()
        : 'en';
      const startMs = clampInt(req.body?.startMs);
      if (startMs === null) return res.status(400).json({ error: 'invalid_time' });
      const endRaw = clampInt(req.body?.endMs);
      const endMs = endRaw === null ? null : Math.max(endRaw, startMs + 1);

      const { rows: [rec] } = await pool.query(
        'select status from rec_sessions where id = $1 and event_id = $2 and session_id = $3 limit 1',
        [recId, req.event.id, sessionId]
      );
      if (!rec) return res.status(404).json({ error: 'not_found' });
      if (rec.status !== 'recording') return res.status(409).json({ error: 'rec_closed' });

      const caption = await appendTimedCaption(req.event.id, sessionId, lang, text, { startMs, endMs, recId });
      broadcast(`event:${req.event.slug}`, 'caption', { caption });
      res.status(201).json({ ok: true, caption });
    } catch (err) {
      next(err);
    }
  });

  // POST /:slug/sessions/:id/recordings/:recId/finish — SPEAKER/STAFF/ADMIN.
  // Concatenates the chunks in order into full.webm, writes transcript.vtt +
  // transcript.txt, registers the replay in task 24's recordings table (local
  // path) and marks the rec_session ready. The AI post-pass (summary,
  // chapters, quotes) runs after assembly; a failure leaves the replay usable
  // without AI.
  router.post('/:slug/sessions/:id/recordings/:recId/finish', requireRole('admin', 'staff', 'speaker'), async (req, res, next) => {
    try {
      const sessionId = String(req.params.id ?? '').trim();
      const recId = String(req.params.recId ?? '').trim();
      if (!sessionId || sessionId.length > SESSION_MAX || /[\\/]|\.\./.test(sessionId)) {
        return res.status(400).json({ error: 'invalid_session' });
      }
      if (!UUID_RE.test(recId)) return res.status(400).json({ error: 'invalid_rec' });

      const { rows: [rec] } = await pool.query(
        `select r.id, r.status, r.has_video, r.mime, r.started_at, r.finished_at
           from rec_sessions r
          where r.id = $1 and r.event_id = $2 and r.session_id = $3 limit 1`,
        [recId, req.event.id, sessionId]
      );
      if (!rec) return res.status(404).json({ error: 'not_found' });
      if (rec.status === 'ready' || rec.status === 'processing') {
        const url = recMediaUrl(req.event.slug, sessionId, recId);
        return res.json({ ok: true, recId, status: rec.status, recordingUrl: url, replayUrl: replayPageUrl(req.event.slug, sessionId) });
      }

      await pool.query(`update rec_sessions set status = 'processing', finished_at = now() where id = $1`, [recId]);

      const dir = recDir(req.event.slug, sessionId, recId);
      const { rows: chunks } = await pool.query(
        'select seq, path from rec_chunks where rec_id = $1 order by seq asc',
        [recId]
      );

      const url = recMediaUrl(req.event.slug, sessionId, recId);
      try {
        await mkdir(dir, { recursive: true });
        const full = join(dir, 'full.webm.tmp');
        const out = createWriteStream(full);
        for (const chunk of chunks) {
          await pipeline(createReadStream(chunk.path), out, { end: false });
        }
        await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
        await rename(full, join(dir, 'full.webm'));

        const cues = await replayCues(pool, req.event.id, recId, 'en');
        await writeFile(join(dir, 'transcript.vtt'), buildVtt(cues), 'utf8');
        await writeFile(join(dir, 'transcript.txt'), buildTranscriptTxt(cues), 'utf8');
      } catch (err) {
        await pool.query(`update rec_sessions set status = 'failed' where id = $1`, [recId]);
        throw err;
      }

      // Register in task 24's recordings table (idempotent on the local URL).
      const { rows: [session] } = await pool.query(
        'select title from sessions where event_id = $1 and id = $2 limit 1',
        [req.event.id, sessionId]
      );
      const title = session?.title ? `${session.title} — recording` : 'Session recording';
      const known = await pool.query('select 1 from recordings where url = $1 limit 1', [url]);
      if (!known.rows[0]) {
        await pool.query(
          'insert into recordings (event_id, session_id, url, title) values ($1, $2, $3, $4)',
          [req.event.id, sessionId, url, title]
        );
      }

      await pool.query(`update rec_sessions set status = 'ready' where id = $1`, [recId]);

      // AI post-processing: 5-bullet summary, chapters, key quotes (fast
      // model). Failures are swallowed — the replay works without AI.
      let ai = null;
      try {
        ai = await processRecordingAi(pool, { eventId: req.event.id, sessionId, recId, userId: req.user.id });
      } catch (err) {
        console.error('[evvy] recording AI post-processing failed:', err.message);
      }

      res.json({
        ok: true,
        recId,
        status: 'ready',
        recordingUrl: url,
        replayUrl: replayPageUrl(req.event.slug, sessionId),
        chunks: chunks.length,
        ai,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/sessions/:id/recording-state — PUBLIC. Drives the attendee
  // session sheet: the "recording in progress" notice and the replay link.
  router.get('/:slug/sessions/:id/recording-state', async (req, res, next) => {
    try {
      const sessionId = String(req.params.id ?? '').trim();
      const { rows } = await pool.query(
        `select id, status, has_video, started_at, finished_at
           from rec_sessions
          where event_id = $1 and session_id = $2
          order by started_at desc
          limit 20`,
        [req.event.id, sessionId]
      );
      const active = rows.find((r) => r.status === 'recording');
      const ready = rows.find((r) => r.status === 'ready');
      res.json({
        recording: Boolean(active),
        replay: ready
          ? { recId: ready.id, url: recMediaUrl(req.event.slug, sessionId, ready.id), has_video: ready.has_video }
          : null,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/recordings/:recId/replay — PUBLIC. Player payload for the
  // replay page: media URL, timed transcript (viewer language when asked) and
  // the AI summary/chapters/quotes when the post-pass produced them.
  router.get('/:slug/recordings/:recId/replay', async (req, res, next) => {
    try {
      const recId = String(req.params.recId ?? '').trim();
      if (!UUID_RE.test(recId)) return res.status(404).json({ error: 'not_found' });
      const viewerLang = VIEWER_LANGS.includes(req.query.lang) ? req.query.lang : 'en';

      const { rows: [rec] } = await pool.query(
        `select id, event_id, session_id, started_by, started_at, finished_at, mime, has_video, status
           from rec_sessions where id = $1 and event_id = $2 limit 1`,
        [recId, req.event.id]
      );
      if (!rec) return res.status(404).json({ error: 'not_found' });

      const { rows: [session] } = await pool.query(
        'select id, title, "start", "end" from sessions where event_id = $1 and id = $2 limit 1',
        [req.event.id, rec.session_id]
      );

      const cues = await replayCues(pool, req.event.id, recId, viewerLang);
      const { rows: aiRows } = await pool.query(
        'select summary, chapters, quotes, created_at from recording_ai where rec_id = $1',
        [recId]
      );

      res.json({
        event: { slug: req.event.slug, name: req.event.name },
        session: session ? { id: session.id, title: session.title, start: session.start, end: session.end } : null,
        rec: {
          id: rec.id,
          status: rec.status,
          has_video: rec.has_video,
          mime: rec.mime,
          demo: rec.started_by === null, // seeded demo replay (no capturer)
          url: recMediaUrl(req.event.slug, rec.session_id, rec.id),
          started_at: rec.started_at,
          finished_at: rec.finished_at,
          vtt: `/api/events/${encodeURIComponent(req.event.slug)}/recordings/${recId}/transcript.vtt`,
          txt: `/api/events/${encodeURIComponent(req.event.slug)}/recordings/${recId}/transcript.txt`,
        },
        transcript: cues,
        ai: aiRows[0] ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/recordings/:recId/transcript.vtt[?lang=sk|de] — PUBLIC.
  // WebVTT for the <track kind=captions>; ?lang returns the translated cues
  // using the shared caption_translations cache (translate on first request).
  router.get('/:slug/recordings/:recId/transcript.vtt', async (req, res, next) => {
    try {
      const recId = String(req.params.recId ?? '').trim();
      if (!UUID_RE.test(recId)) return res.status(404).json({ error: 'not_found' });
      const lang = VIEWER_LANGS.includes(req.query.lang) ? req.query.lang : 'en';
      const cues = await replayCues(pool, req.event.id, recId, lang);
      res.setHeader('content-type', 'text/vtt; charset=utf-8');
      res.setHeader('cache-control', 'no-cache');
      res.send(buildVtt(cues));
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/recordings/:recId/transcript.txt — PUBLIC (download).
  router.get('/:slug/recordings/:recId/transcript.txt', async (req, res, next) => {
    try {
      const recId = String(req.params.recId ?? '').trim();
      if (!UUID_RE.test(recId)) return res.status(404).json({ error: 'not_found' });
      const cues = await replayCues(pool, req.event.id, recId, 'en');
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="transcript.txt"`);
      res.send(buildTranscriptTxt(cues));
    } catch (err) {
      next(err);
    }
  });

  // Transcript cues of one recording, optionally translated to the viewer
  // language (cached in caption_translations like the live captions).
  async function replayCues(poolRef, eventId, recId, lang) {
    const { rows } = await poolRef.query(
      `select id, session_id, lang, "text" as text, seq, start_ms, end_ms
         from captions
        where rec_id = $1 and event_id = $2
        order by coalesce(start_ms, 0) asc, seq asc`,
      [recId, eventId]
    );
    const usable = rows.filter((r) => r.start_ms !== null && r.text);
    if (usable.length === 0 || lang === 'en') return usable; // source language assumed EN
    const translations = await translationsFor(poolRef, usable, lang);
    return usable.map((row) => ({ ...row, text: translations.get(row.id) ?? row.text }));
  }

  return router;
}

function replayPageUrl(slug, sessionId) {
  return `/replay.html?e=${encodeURIComponent(slug)}&s=${encodeURIComponent(sessionId)}`;
}

// ---- translations (uses the task-23 caption_translations cache) ------------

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

async function translationsFor(pool, rows, lang) {
  const map = new Map();
  if (!rows.length) return map;
  const { rows: hits } = await pool.query(
    `select caption_id, "text" from caption_translations
      where lang = $1 and caption_id = any($2::uuid[])`,
    [lang, rows.map((r) => r.id)]
  );
  for (const hit of hits) map.set(hit.caption_id, hit.text);
  const missing = rows.filter((r) => !map.has(r.id) && r.lang !== lang);
  const results = await Promise.allSettled(
    missing.map(async (row) => {
      const translated = await translateText(row.text, lang);
      if (translated === null) throw new LlmError('llm_bad_response');
      await pool.query(
        `insert into caption_translations (caption_id, lang, "text")
         values ($1, $2, $3) on conflict (caption_id, lang) do nothing`,
        [row.id, lang, translated]
      );
      return { id: row.id, text: translated };
    })
  );
  for (const [i, result] of results.entries()) {
    if (result.status === 'fulfilled') map.set(missing[i].id, result.value.text);
  }
  return map;
}

// ---- AI post-processing (summary / chapters / quotes) ----------------------

function clampInt(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
}

function cleanStringList(value, max, maxLen) {
  if (!Array.isArray(value)) return null;
  const out = value
    .map((item) => String(item ?? '').trim())
    .filter((s) => s.length > 0)
    .slice(0, max)
    .map((s) => s.slice(0, maxLen));
  return out.length ? out : null;
}

function cleanChapters(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const ch of value.slice(0, 30)) {
    if (!ch || typeof ch !== 'object') continue;
    const tMs = clampInt(ch.t_ms ?? ch.tMs);
    const title = String(ch.title ?? '').trim().slice(0, 120);
    if (tMs === null || !title) continue;
    out.push({ t_ms: tMs, title });
  }
  return out.length ? out : null;
}

// One fast-model call over the [mm:ss]-stamped transcript. Throws on failure —
// the caller decides how visible the failure is (finish keeps the replay).
export async function processRecordingAi(pool, { eventId, sessionId, recId, userId = null }) {
  const { rows: cues } = await pool.query(
    `select start_ms, "text" from captions
      where rec_id = $1 and start_ms is not null
      order by start_ms asc, seq asc limit 500`,
    [recId]
  );
  if (cues.length === 0) return null;
  const stamp = (ms) => {
    const total = Math.floor(ms / 1000);
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  };
  const transcript = cues.map((c) => `[${stamp(c.start_ms)}] ${c.text}`).join('\n').slice(0, 24_000);

  const data = await chatJson({
    model: 'fast',
    timeoutMs: 30_000,
    meter: { pool, eventId, userId, feature: 'recording_ai' },
    messages: [
      {
        role: 'system',
        content:
          'You summarise event session recordings from their transcript. ' +
          'Reply with JSON only: {"summary": [exactly 5 short bullet strings], ' +
          '"chapters": [{"t_ms": integer millisecond offset into the recording, "title": short chapter title}], ' +
          '"quotes": [up to 4 memorable verbatim quotes]}. ' +
          'Use the [mm:ss] markers to compute t_ms. No markdown, no commentary.',
      },
      { role: 'user', content: transcript },
    ],
  });

  const summary = cleanStringList(data?.summary, 5, 300);
  const chapters = cleanChapters(data?.chapters);
  const quotes = cleanStringList(data?.quotes, 4, 300);
  if (!summary && !chapters && !quotes) throw new LlmError('llm_bad_json');

  await pool.query(
    `insert into recording_ai (rec_id, summary, chapters, quotes)
     values ($1, $2::jsonb, $3::jsonb, $4::jsonb)
     on conflict (rec_id) do update
       set summary = excluded.summary, chapters = excluded.chapters,
           quotes = excluded.quotes, created_at = now()`,
    [recId, JSON.stringify(summary), JSON.stringify(chapters), JSON.stringify(quotes)]
  );
  return { summary, chapters, quotes };
}

// GET /api/stt/status — ADMIN. Cached startup probe result (probes once on
// first call): whether the configured STT endpoint really transcribes.
export function createSttStatusRouter(pool) {
  void pool; // the probe talks to the STT endpoint, not the DB
  const router = Router();
  router.get('/stt/status', requireRole('admin'), async (_req, res, next) => {
    try {
      const ok = await probeStt();
      res.json({ server: ok, configured: Boolean(sttConfig()) });
    } catch (err) {
      next(err);
    }
  });
  return router;
}

// Static serving for finished replays at /uploads/recordings/... Media must
// play INLINE (no attachment header) and support Range requests (seeking), so
// this is mounted before the task-09 /uploads handler, which forces downloads
// for non-images.
export function recordingsStatic() {
  // Mounted at /uploads/recordings — express strips the mount prefix, so the
  // static root is the recordings directory itself.
  const serve = express.static(join(uploadDir(), 'recordings'), { fallthrough: false, maxAge: '1h', acceptRanges: true });
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    serve(req, res, next);
  };
}
