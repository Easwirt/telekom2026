// Speaker portal and presentation materials (task 20, stories 6-7, 33, 42,
// 46, 81-82, 101-103, 109). Admins link a speaker id from the event config to
// a login account; that account sees its own profile, assigned sessions with
// room directions, and manages uploaded materials. Attendees get a public,
// time-aware materials list. Uploaded files land under UPLOAD_DIR with random
// names behind a MIME+extension allow-list and are never served as text/html.
// Every route lists its required role: unauthenticated = 401, wrong role = 403.
import { Router } from 'express';
import multer from 'multer';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { extname, join, basename } from 'node:path';
import { requireAuth, requireRole, findOrCreateUser, normalizeEmail } from '../auth.js';
import { uploadDir } from './maps.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = 10 * 1024 * 1024;
const KINDS = ['slides', 'doc', 'link'];
const VISIBILITY = ['now', 'after_session'];

// MIME + extension allow-list: BOTH the declared type and the original file
// name must agree, so "evil.html" renamed to .txt or a text/plain .exe is
// rejected. Stored under a random name with the canonical extension.
const MIME_EXT = new Map([
  ['application/pdf', '.pdf'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['text/plain', '.txt'],
]);
const EXT_ALIASES = new Map([['.jpeg', '.jpg']]);

const TITLE_MAX = 200;
const URL_MAX = 1000;
const PROFILE_ROLE_MAX = 200;
const BIO_MAX = 4000;
const PHOTO_URL_MAX = 500;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
});

function isHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

// Session times are "HH:MM" on the event date (event.js shape). Returns the
// absolute end Date, or null when it cannot be determined (then an
// "after_session" material stays hidden — we never show one early).
function sessionEndTime(eventDate, value) {
  const raw = String(value ?? '').trim();
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (match && eventDate) {
    const padded = `${match[1].padStart(2, '0')}:${match[2]}:${match[3] ?? '00'}`;
    const date = new Date(`${eventDate}T${padded}`);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (match) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

// The server clock, overridable with ?t= ("HH:MM" on the event date or an ISO
// timestamp) so the after_session gate is testable. The override is dev-only:
// AUTH_DEV_LOGIN=1, force-disabled in the prod compose override.
function resolveNow(req, eventDate) {
  const raw = String(req.query.t ?? '').trim();
  if (raw && process.env.AUTH_DEV_LOGIN === '1') {
    if (/^\d{1,2}:\d{2}$/.test(raw)) {
      const end = sessionEndTime(eventDate, raw);
      if (end) return end;
    } else {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
  }
  return new Date();
}

// Public shape of a material row (never leaks created_by / file_path).
// `url` is the single download/link target the attendee UI already expects.
function materialPublic(row) {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    session_id: row.session_id,
    session_title: row.session_title ?? null,
    speaker_id: row.speaker_id,
    speaker_name: row.speaker_name ?? null,
    url: row.file_path ? `/uploads/${basename(row.file_path)}` : row.url ?? null,
    visible_from: row.visible_from,
    created_at: row.created_at,
  };
}

export function createSpeakerRouter(pool) {
  const router = Router();

  // Resolves :slug to the event for every speaker subpath (the public
  // materials GET needs it too; unknown event = 404 everywhere).
  router.use(/^\/([^/]+)(?=\/|$)/, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select id, slug, name, date from events where slug = $1 or id::text = $1 limit 1',
        [req.params[0]]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  // The linked speaker row for the current user in this event (or null).
  async function ownSpeaker(eventId, userId) {
    const { rows } = await pool.query(
      `select su.speaker_id, s.name, s.role, s.bio, s.lang, s.photo_url
         from speaker_users su
         join speakers s on s.event_id = su.event_id and s.id = su.speaker_id
        where su.event_id = $1 and su.user_id = $2`,
      [eventId, userId]
    );
    return rows[0] ?? null;
  }

  // PUT /:slug/speaker-links {speakerId, email} — ADMIN.
  // Links the config speaker to a user account, creating it with the speaker
  // role when new (an existing attendee is upgraded; admins stay admins).
  // Re-linking an account moves it to the new speaker (unique per event).
  router.put('/:slug/speaker-links', requireRole('admin'), async (req, res, next) => {
    try {
      const speakerId = String(req.body?.speakerId ?? req.body?.speaker_id ?? '').trim();
      const email = normalizeEmail(req.body?.email);
      if (!speakerId || speakerId.length > 80) {
        return res.status(400).json({ error: 'invalid_speaker' });
      }
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'invalid_email' });

      const speaker = await pool.query(
        'select id from speakers where event_id = $1 and id = $2',
        [req.event.id, speakerId]
      );
      if (!speaker.rows[0]) return res.status(400).json({ error: 'invalid_speaker' });

      const user = await findOrCreateUser(pool, email, 'speaker');
      let role = user.role;
      if (role === 'attendee') {
        const { rows } = await pool.query(
          'update users set role = $2 where id = $1 returning role',
          [user.id, 'speaker']
        );
        role = rows[0].role;
      }

      // One speaker account per event: move any previous link for this user,
      // then point the speaker at them (upsert keeps re-links race-free).
      await pool.query('delete from speaker_users where event_id = $1 and user_id = $2', [
        req.event.id,
        user.id,
      ]);
      const { rows: [link] } = await pool.query(
        `insert into speaker_users (event_id, speaker_id, user_id)
         values ($1, $2, $3)
         on conflict (event_id, speaker_id) do update set user_id = excluded.user_id
         returning speaker_id`,
        [req.event.id, speakerId, user.id]
      );
      res.status(200).json({
        ok: true,
        speaker_id: link.speaker_id,
        user: { id: user.id, email: user.email, role },
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/me/speaker — SPEAKER/ADMIN. Own profile + assigned sessions
  // with room name/floor and a ready-made route link for the venue map.
  router.get('/:slug/me/speaker', requireRole('speaker', 'admin'), async (req, res, next) => {
    try {
      const speaker = await ownSpeaker(req.event.id, req.user.id);
      if (!speaker) return res.status(404).json({ error: 'not_linked' });
      const { rows } = await pool.query(
        `select se.id, se.title, se."start", se."end", se.room,
                r.name as room_name, r.building, r.floor
           from sessions se
           left join rooms r on r.event_id = se.event_id and r.id = se.room
          where se.event_id = $1 and $2 = any(se.speakers)
          order by se."start", se.ordinal`,
        [req.event.id, speaker.speaker_id]
      );
      res.json({
        speaker: {
          id: speaker.speaker_id,
          name: speaker.name,
          role: speaker.role,
          bio: speaker.bio,
          lang: speaker.lang,
          photo_url: speaker.photo_url,
        },
        sessions: rows.map((row) => ({
          id: row.id,
          title: row.title,
          start: row.start,
          end: row.end,
          room: row.room
            ? { id: row.room, name: row.room_name, building: row.building, floor: row.floor }
            : null,
          route_url: row.room
            ? `/map.html?e=${encodeURIComponent(req.event.slug)}&to=${encodeURIComponent(row.room)}`
            : null,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  // PATCH /:slug/me/speaker {role, bio, photo_url} — SPEAKER/ADMIN.
  // Own record only: a body speaker_id pointing at another speaker is 403,
  // and a stray `id` field is ignored (it can never retarget the update).
  router.patch('/:slug/me/speaker', requireRole('speaker', 'admin'), async (req, res, next) => {
    try {
      const speaker = await ownSpeaker(req.event.id, req.user.id);
      if (!speaker) return res.status(404).json({ error: 'not_linked' });
      const body = req.body ?? {};
      const requested = body.speaker_id ?? body.speakerId;
      if (requested !== undefined && String(requested) !== speaker.speaker_id) {
        return res.status(403).json({ error: 'forbidden' });
      }

      const updates = {};
      if (body.role !== undefined) {
        const role = body.role === null ? null : String(body.role).trim();
        if (role && role.length > PROFILE_ROLE_MAX) {
          return res.status(400).json({ error: 'invalid_role' });
        }
        updates.role = role || null;
      }
      if (body.bio !== undefined) {
        const bio = body.bio === null ? null : String(body.bio);
        if (bio && bio.length > BIO_MAX) return res.status(400).json({ error: 'invalid_bio' });
        updates.bio = bio || null;
      }
      if (body.photo_url !== undefined) {
        const photo = body.photo_url === null ? null : String(body.photo_url).trim();
        if (photo) {
          if (photo.length > PHOTO_URL_MAX || !(photo.startsWith('/') || isHttpUrl(photo))) {
            return res.status(400).json({ error: 'invalid_photo_url' });
          }
          updates.photo_url = photo;
        } else {
          updates.photo_url = null;
        }
      }

      const keys = Object.keys(updates);
      if (keys.length) {
        const sets = keys.map((key, i) => `${key} = $${i + 3}`);
        await pool.query(
          `update speakers set ${sets.join(', ')}
            where event_id = $1 and id = $2`,
          [req.event.id, speaker.speaker_id, ...keys.map((key) => updates[key])]
        );
      }

      const fresh = await ownSpeaker(req.event.id, req.user.id);
      res.json({
        ok: true,
        speaker: {
          id: fresh.speaker_id,
          name: fresh.name,
          role: fresh.role,
          bio: fresh.bio,
          lang: fresh.lang,
          photo_url: fresh.photo_url,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/materials?session=&speaker= — PUBLIC. The real materials list
  // for attendees: after_session items stay hidden until that session's end
  // time (event config times + server clock; ?t= override in dev only).
  router.get('/:slug/materials', async (req, res, next) => {
    try {
      const sessionFilter = String(req.query.session ?? '').trim();
      const speakerFilter = String(req.query.speaker ?? '').trim();
      // Unknown filter targets are 404 (the caller asked for a real thing).
      if (sessionFilter) {
        const known = await pool.query(
          'select 1 from sessions where event_id = $1 and id = $2',
          [req.event.id, sessionFilter]
        );
        if (!known.rows[0]) return res.status(404).json({ error: 'not_found' });
      }
      if (speakerFilter) {
        const known = await pool.query(
          'select 1 from speakers where event_id = $1 and id = $2',
          [req.event.id, speakerFilter]
        );
        if (!known.rows[0]) return res.status(404).json({ error: 'not_found' });
      }

      const params = [req.event.id];
      let where = 'm.event_id = $1';
      if (sessionFilter) {
        params.push(sessionFilter);
        where += ` and m.session_id = $${params.length}`;
      }
      if (speakerFilter) {
        params.push(speakerFilter);
        where += ` and m.speaker_id = $${params.length}`;
      }
      const { rows } = await pool.query(
        `select m.*, se.title as session_title, se."end" as session_end,
                sp.name as speaker_name
           from materials m
           left join sessions se on se.event_id = m.event_id and se.id = m.session_id
           left join speakers sp on sp.event_id = m.event_id and sp.id = m.speaker_id
          where ${where}
          order by m.created_at, m.id`,
        params
      );

      const now = resolveNow(req, req.event.date);
      const visible = rows.filter((row) => {
        if (row.visible_from !== 'after_session') return true;
        const endAt = sessionEndTime(req.event.date, row.session_end);
        return endAt !== null && now >= endAt;
      });
      res.json(visible.map(materialPublic));
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/me/materials — SPEAKER/ADMIN. The owner's view: everything the
  // account uploaded or is attributed, including still-hidden after_session
  // items (admins see all materials of the event so they can manage them).
  router.get('/:slug/me/materials', requireRole('speaker', 'admin'), async (req, res, next) => {
    try {
      const speaker = await ownSpeaker(req.event.id, req.user.id);
      const params = [req.event.id];
      let where = 'm.event_id = $1';
      if (req.user.role !== 'admin') {
        params.push(speaker?.speaker_id ?? null, req.user.id);
        where += ` and (m.speaker_id = $${params.length - 1} or m.created_by = $${params.length})`;
      }
      const { rows } = await pool.query(
        `select m.*, se.title as session_title, sp.name as speaker_name
           from materials m
           left join sessions se on se.event_id = m.event_id and se.id = m.session_id
           left join speakers sp on sp.event_id = m.event_id and sp.id = m.speaker_id
          where ${where}
          order by m.created_at desc, m.id`,
        params
      );
      res.json(rows.map(materialPublic));
    } catch (err) {
      next(err);
    }
  });

  // POST /:slug/materials — multipart. Allowed: the linked speaker of that
  // session (or of no session, attributed to themselves) and admin/staff.
  // slides/doc carry a file (pdf/pptx/png/jpg/txt <= 10 MB), link carries a
  // URL. Stored under uploads/ with a random name.
  router.post('/:slug/materials', requireAuth, (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        return res.status(400).json({
          error: err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'invalid_file',
        });
      }
      if (err) return res.status(400).json({ error: err.message || 'invalid_file' });
      next();
    });
  }, async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const kind = String(body.kind ?? '').trim();
      if (!KINDS.includes(kind)) return res.status(400).json({ error: 'invalid_kind' });

      const title = String(body.title ?? '').trim();
      if (!title || title.length > TITLE_MAX) {
        return res.status(400).json({ error: 'invalid_title' });
      }

      const visibleFrom = body.visible_from === undefined ? 'now' : String(body.visible_from);
      if (!VISIBILITY.includes(visibleFrom)) {
        return res.status(400).json({ error: 'invalid_visible_from' });
      }

      const sessionId = String(body.session_id ?? '').trim();
      const speaker = await ownSpeaker(req.event.id, req.user.id);
      const isOrganizer = req.user.role === 'admin' || req.user.role === 'staff';

      if (sessionId) {
        const { rows } = await pool.query(
          'select speakers from sessions where event_id = $1 and id = $2',
          [req.event.id, sessionId]
        );
        if (!rows[0]) return res.status(400).json({ error: 'invalid_session' });
        // A speaker may only publish for a session they actually speak in.
        if (!isOrganizer && !(speaker && rows[0].speakers.includes(speaker.speaker_id))) {
          return res.status(403).json({ error: 'forbidden' });
        }
      } else if (!isOrganizer && !speaker) {
        return res.status(403).json({ error: 'forbidden' });
      }

      // Attribution: speakers always own their uploads; admin/staff may
      // attribute to any speaker of the event.
      let speakerId = speaker?.speaker_id ?? null;
      if (isOrganizer && body.speaker_id) {
        const requested = String(body.speaker_id).trim();
        const known = await pool.query(
          'select 1 from speakers where event_id = $1 and id = $2',
          [req.event.id, requested]
        );
        if (!known.rows[0]) return res.status(400).json({ error: 'invalid_speaker' });
        speakerId = requested;
      }

      let filePath = null;
      let url = null;
      if (kind === 'link') {
        url = String(body.url ?? '').trim();
        if (!url || url.length > URL_MAX || !isHttpUrl(url)) {
          return res.status(400).json({ error: 'invalid_url' });
        }
      } else {
        if (!req.file) return res.status(400).json({ error: 'no_file' });
        const mimeExt = MIME_EXT.get(String(req.file.mimetype).toLowerCase());
        const nameExt = EXT_ALIASES.get(extname(req.file.originalname).toLowerCase())
          ?? extname(req.file.originalname).toLowerCase();
        if (!mimeExt || nameExt !== mimeExt) {
          return res.status(400).json({ error: 'invalid_file_type' });
        }
        const dir = uploadDir();
        await mkdir(dir, { recursive: true });
        const filename = `mat-${randomBytes(12).toString('hex')}${mimeExt}`;
        await writeFile(join(dir, filename), req.file.buffer);
        filePath = filename;
      }

      const { rows: [row] } = await pool.query(
        `insert into materials (event_id, session_id, speaker_id, title, kind, file_path, url, visible_from, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         returning *`,
        [
          req.event.id,
          sessionId || null,
          speakerId,
          title,
          kind,
          filePath,
          url,
          visibleFrom,
          req.user.id,
        ]
      );
      res.status(201).json(materialPublic({ ...row, session_title: null, speaker_name: null }));
    } catch (err) {
      next(err);
    }
  });

  // DELETE /:slug/materials/:id — owner (the uploading account) or admin.
  router.delete('/:slug/materials/:id', requireAuth, async (req, res, next) => {
    try {
      if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
      const { rows } = await pool.query(
        'select id, file_path, created_by from materials where id = $1 and event_id = $2',
        [req.params.id, req.event.id]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      if (rows[0].created_by !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'forbidden' });
      }
      await pool.query('delete from materials where id = $1', [rows[0].id]);
      if (rows[0].file_path) {
        unlink(join(uploadDir(), basename(rows[0].file_path))).catch(() => {});
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
