// Personal recap + photo gallery + recordings (task 24). The private recap
// folds together the sessions a user checked into or bookmarked, their own
// ratings, event materials and session recordings; the public recap keeps
// working after the event (summary + approved photos + recordings + public
// materials). Photos are moderated: uploads land as 'pending' and only
// 'approved' ones are ever served by the public endpoints. Recordings are
// external https links only — nothing is recorded or transcoded here.
// Every route lists its required role: unauthenticated = 401, wrong role = 403.
import { Router } from 'express';
import multer from 'multer';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { requireAuth, requireRole } from '../auth.js';
import { uploadDir } from './maps.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = 5 * 1024 * 1024;
const CAPTION_MAX = 300;
const TITLE_MAX = 200;
const URL_MAX = 1000;
const PHOTO_STATUSES = ['approved', 'hidden'];

// Declared type AND magic bytes must agree, so a renamed payload cannot
// masquerade as an image (same defence as the floor-plan uploads).
const MIME_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
]);

function sniffImage(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function isHttpsUrl(value) {
  try {
    return new URL(String(value)).protocol === 'https:';
  } catch {
    return false;
  }
}

// Session times are "HH:MM" on the event date (event.js shape) — mirrors the
// materials visibility rule of task 20 so recap lists use the same gate.
function sessionEndTime(eventDate, value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value ?? '').trim());
  if (match && eventDate) {
    const padded = `${match[1].padStart(2, '0')}:${match[2]}:${match[3] ?? '00'}`;
    const date = new Date(`${eventDate}T${padded}`);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (match) return null;
  const date = new Date(String(value ?? ''));
  return Number.isNaN(date.getTime()) ? null : date;
}

// Dev-only clock override (?t=), force-disabled in the prod compose override —
// same behaviour as the speaker materials list.
function resolveNow(req, eventDate) {
  const raw = String(req.query.t ?? '').trim();
  if (raw && process.env.AUTH_DEV_LOGIN === '1') {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

// Feature tables from other tasks (agenda 140, materials 200) are optional at
// runtime — the recap degrades gracefully when a table does not exist yet.
async function tableExists(pool, name) {
  const { rows } = await pool.query('select to_regclass($1) is not null as ok', [`public.${name}`]);
  return rows[0].ok;
}

export function createRecapRouter(pool) {
  const router = Router();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_BYTES, files: 1 },
    fileFilter: (_req, file, cb) => {
      if (!MIME_EXT.has(String(file.mimetype).toLowerCase())) return cb(new Error('invalid_type'));
      cb(null, true);
    },
  });

  // Resolves :slug for every recap subpath, including the public ones.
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

  const photoPublic = (row) => ({
    id: row.id,
    caption: row.caption,
    created_at: row.created_at,
    url: `/uploads/${basename(row.file_path)}`,
  });

  const recordingPublic = (row) => ({
    id: row.id,
    session_id: row.session_id,
    session_title: row.session_title ?? null,
    title: row.title,
    url: row.url,
  });

  const materialPublic = (row) => ({
    id: row.id,
    title: row.title,
    kind: row.kind,
    session_id: row.session_id,
    session_title: row.session_title ?? null,
    url: row.file_path ? `/uploads/${basename(row.file_path)}` : row.url ?? null,
  });

  // Materials of the event with the task-20 visibility gate applied
  // (after_session items appear once their session has ended).
  async function visibleMaterials(event, now) {
    if (!(await tableExists(pool, 'materials'))) return [];
    const { rows } = await pool.query(
      `select m.id, m.title, m.kind, m.session_id, m.file_path, m.url, m.visible_from, se.title as session_title, se."end" as session_end
         from materials m
         left join sessions se on se.event_id = m.event_id and se.id = m.session_id
        where m.event_id = $1
        order by se."start" nulls last, se.ordinal nulls last, m.created_at, m.id`,
      [event.id]
    );
    return rows.filter((row) => {
      if (row.visible_from !== 'after_session') return true;
      const end = sessionEndTime(event.date, row.session_end);
      return end !== null && now >= end;
    });
  }

  const recordingsFor = async (eventId) => {
    const { rows } = await pool.query(
      `select rec.id, rec.session_id, rec.url, rec.title, se.title as session_title, se."start" as session_start
         from recordings rec
         left join sessions se on se.event_id = rec.event_id and se.id = rec.session_id
        where rec.event_id = $1
        order by se."start" nulls last, se.ordinal nulls last, rec.title, rec.id`,
      [eventId]
    );
    return rows;
  };

  // GET /:slug/recap — SIGNED-IN. Sessions I checked into or bookmarked,
  // my ratings, my survey response, materials, recordings and my photos
  // (including the ones still waiting for moderation).
  router.get('/:slug/recap', requireAuth, async (req, res, next) => {
    try {
      const eventId = req.event.id;

      // Attended = check-ins through the auto-created per-session checkpoints
      // (kind `session:<id>`, task 18).
      const { rows: attendedRows } = await pool.query(
        `select distinct substring(c.kind from 9) as session_id
           from checkins ch
           join registrations r on r.id = ch.registration_id
           join checkpoints c on c.id = ch.checkpoint_id
          where r.event_id = $1 and r.user_id = $2 and c.kind like 'session:%'`,
        [eventId, req.user.id]
      );
      const attended = new Set(attendedRows.map((row) => row.session_id));

      const bookmarked = new Set(
        (await tableExists(pool, 'agenda_items'))
          ? (await pool.query(
              'select session_id from agenda_items where event_id = $1 and user_id = $2',
              [eventId, req.user.id]
            )).rows.map((row) => row.session_id)
          : []
      );

      const ids = [...new Set([...attended, ...bookmarked])];
      const { rows: sessionRows } = ids.length
        ? await pool.query(
            `select s.id, s.title, s."start", s."end", s.room, r.name as room_name
               from sessions s
               left join rooms r on r.event_id = s.event_id and r.id = s.room
              where s.event_id = $1 and s.id = any($2::text[])
              order by s."start", s.ordinal`,
            [eventId, ids]
          )
        : { rows: [] };

      const { rows: myRatings } = await pool.query(
        `select session_id, stars, comment, created_at
           from ratings
          where event_id = $1 and user_id = $2
          order by created_at, session_id`,
        [eventId, req.user.id]
      );
      const ratingBy = new Map(myRatings.map((row) => [row.session_id, row]));

      const { rows: surveyRows } = await pool.query(
        'select answers, created_at from survey_responses where event_id = $1 and user_id = $2',
        [eventId, req.user.id]
      );

      const { rows: myPhotos } = await pool.query(
        `select id, caption, status, created_at, file_path
           from photos
          where event_id = $1 and user_id = $2
          order by created_at desc`,
        [eventId, req.user.id]
      );

      const now = resolveNow(req, req.event.date);
      const materials = await visibleMaterials(req.event, now);
      const recordings = await recordingsFor(eventId);

      const shareBase = `/?e=${encodeURIComponent(req.event.slug)}`;
      res.json({
        event: {
          slug: req.event.slug,
          name: req.event.name,
          date: req.event.date,
          status: req.event.status,
        },
        count: sessionRows.length,
        sessions: sessionRows.map((row) => ({
          id: row.id,
          title: row.title,
          start: row.start,
          end: row.end,
          room: row.room,
          room_name: row.room_name ?? null,
          attended: attended.has(row.id),
          bookmarked: bookmarked.has(row.id),
          my_rating: ratingBy.get(row.id) ?? null,
          share_url: `${shareBase}&s=${encodeURIComponent(row.id)}`,
        })),
        ratings: myRatings,
        survey: surveyRows[0] ? { answers: surveyRows[0].answers, created_at: surveyRows[0].created_at } : null,
        materials: materials.map(materialPublic),
        recordings: recordings.map(recordingPublic),
        photos: myPhotos.map((row) => ({ ...photoPublic(row), status: row.status })),
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/recap/public — NO AUTH. Event summary, approved photos,
  // recordings and the public materials; keeps working after the event.
  // (Draft events are gated to staff/admin by the events router guard.)
  router.get('/:slug/recap/public', async (req, res, next) => {
    try {
      const { rows: [config] } = await pool.query(
        "select config->'event' as ev from events where id = $1",
        [req.event.id]
      );
      const ev = config?.ev ?? {};
      const { rows: [stats] } = await pool.query(
        `select (select count(*)::int from sessions where event_id = $1) as sessions,
                (select count(*)::int from speakers where event_id = $1) as speakers,
                (select count(*)::int from ratings where event_id = $1) as ratings,
                (select coalesce(round(avg(stars)::numeric, 2), 0)::float from ratings where event_id = $1) as avg_rating,
                (select count(*)::int from photos where event_id = $1 and status = 'approved') as photos`,
        [req.event.id]
      );
      const { rows: photoRows } = await pool.query(
        `select id, caption, created_at, file_path
           from photos
          where event_id = $1 and status = 'approved'
          order by created_at desc`,
        [req.event.id]
      );
      const now = resolveNow(req, req.event.date);
      const materials = await visibleMaterials(req.event, now);
      const recordings = await recordingsFor(req.event.id);
      res.json({
        event: {
          slug: req.event.slug,
          name: req.event.name,
          date: req.event.date,
          status: req.event.status,
          tagline: ev.tagline ?? null,
          venue: ev.venue ?? null,
        },
        stats,
        photos: photoRows.map(photoPublic),
        recordings: recordings.map(recordingPublic),
        materials: materials.map(materialPublic),
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /:slug/photos — SIGNED-IN, multipart image (jpg/png/webp <= 5 MB).
  // Every upload starts as 'pending' until staff/admin approve it.
  router.post('/:slug/photos', requireAuth, (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'invalid_file' });
      }
      if (err) return res.status(400).json({ error: err.message || 'invalid_file' });
      next();
    });
  }, async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'no_file' });
      const mime = sniffImage(req.file.buffer);
      if (!mime) return res.status(400).json({ error: 'invalid_image' });
      let caption = req.body?.caption ?? '';
      if (typeof caption !== 'string') return res.status(400).json({ error: 'invalid_caption' });
      caption = caption.trim();
      if (caption.length > CAPTION_MAX) return res.status(400).json({ error: 'invalid_caption' });

      const dir = uploadDir();
      await mkdir(dir, { recursive: true });
      const filename = `ph-${randomBytes(12).toString('hex')}${MIME_EXT.get(mime)}`;
      await writeFile(join(dir, filename), req.file.buffer);

      const { rows: [row] } = await pool.query(
        `insert into photos (event_id, user_id, file_path, caption)
         values ($1, $2, $3, $4)
         returning id, status, caption, created_at`,
        [req.event.id, req.user.id, filename, caption || null]
      );
      res.status(201).json(row);
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/photos — PUBLIC, approved photos only (the gallery).
  router.get('/:slug/photos', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select id, caption, created_at, file_path
           from photos
          where event_id = $1 and status = 'approved'
          order by created_at desc`,
        [req.event.id]
      );
      res.json(rows.map(photoPublic));
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/photos/queue — STAFF/ADMIN. Everything for the moderation
  // queue, pending first, with the uploader's display name.
  router.get('/:slug/photos/queue', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select p.id, p.caption, p.status, p.created_at, p.file_path, coalesce(nullif(u.name, ''), u.email::text) as uploader
           from photos p
           left join users u on u.id = p.user_id
          where p.event_id = $1
          order by (p.status = 'pending') desc, p.created_at desc`,
        [req.event.id]
      );
      res.json(rows.map((row) => ({ ...photoPublic(row), status: row.status, uploader: row.uploader || null })));
    } catch (err) {
      next(err);
    }
  });

  // PATCH /:slug/photos/:id {status} — STAFF/ADMIN approve or hide.
  router.patch('/:slug/photos/:id', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const status = String(req.body?.status ?? '');
      if (!PHOTO_STATUSES.includes(status)) return res.status(400).json({ error: 'invalid_status' });
      if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const { rows } = await pool.query(
        `update photos set status = $1
          where id = $2 and event_id = $3
          returning id, status, caption, created_at, file_path`,
        [status, req.params.id, req.event.id]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json(rows[0]);
    } catch (err) {
      next(err);
    }
  });

  // PUT /:slug/recordings — ADMIN replaces the event's recording list
  // ({sessionId, url, title}[]; urls must be https). Event-level items may
  // omit sessionId; a given sessionId must exist in the event.
  router.put('/:slug/recordings', requireRole('admin'), async (req, res, next) => {
    try {
      const raw = req.body?.recordings ?? req.body;
      if (!Array.isArray(raw)) return res.status(400).json({ error: 'invalid_list' });
      const items = [];
      for (const item of raw.slice(0, 200)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return res.status(400).json({ error: 'invalid_item' });
        }
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        if (!title || title.length > TITLE_MAX) return res.status(400).json({ error: 'invalid_title' });
        const url = typeof item.url === 'string' ? item.url.trim() : '';
        if (!url || url.length > URL_MAX || !isHttpsUrl(url)) {
          return res.status(400).json({ error: 'invalid_url' });
        }
        const sessionId =
          item.sessionId !== undefined && item.sessionId !== null ? String(item.sessionId).trim() : '';
        if (sessionId) {
          const known = await pool.query(
            'select 1 from sessions where event_id = $1 and id = $2',
            [req.event.id, sessionId]
          );
          if (!known.rows[0]) return res.status(400).json({ error: 'invalid_session' });
        }
        items.push({ sessionId: sessionId || null, url, title });
      }

      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('delete from recordings where event_id = $1', [req.event.id]);
        for (const item of items) {
          await client.query(
            'insert into recordings (event_id, session_id, url, title) values ($1, $2, $3, $4)',
            [req.event.id, item.sessionId, item.url, item.title]
          );
        }
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
      res.json({ ok: true, recordings: (await recordingsFor(req.event.id)).map(recordingPublic) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
