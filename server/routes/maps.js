// Floor-plan maps (task 09): admin uploads a floor-plan image, draws named
// rectangle rooms on it (normalized 0..1 coordinates), and both are served
// publicly per event. Images live on disk under UPLOAD_DIR (a docker volume);
// the DB stores only their relative filename. Magic bytes are re-checked so
// a renamed payload cannot masquerade as an image.
import express, { Router } from 'express';
import multer from 'multer';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { requireRole } from '../auth.js';

const MAX_BYTES = 5 * 1024 * 1024;

// Resolved at call time (like auth.js reads SESSION_SECRET) so tests can set
// UPLOAD_DIR after importing the module.
export function uploadDir() {
  return process.env.UPLOAD_DIR || join(process.cwd(), 'uploads');
}

const MIME_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
]);

// --- image sniffing: real type + pixel size (PNG / JPEG / WebP) ---

function detectImage(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let off = 2;
    while (off + 4 < buf.length) {
      if (buf[off] !== 0xff) { off += 1; continue; }
      const marker = buf[off + 1];
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9) || marker === 0x01) { off += 2; continue; }
      const len = buf.readUInt16BE(off + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: 'image/jpeg', height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
      }
      off += 2 + len;
    }
    return { mime: 'image/jpeg', width: 0, height: 0 };
  }
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const cc = buf.toString('latin1', 12, 16);
    if (cc === 'VP8 ' && buf.length >= 30) return { mime: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (cc === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (cc === 'VP8X' && buf.length >= 30) {
      return { mime: 'image/webp', width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    }
    return { mime: 'image/webp', width: 0, height: 0 };
  }
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!MIME_EXT.has(file.mimetype)) return cb(new Error('invalid_type'));
    cb(null, true);
  },
});

// Maps multer failures (wrong field, too big, bad type, non-multipart body)
// onto 400 so the generic 500 handler never fires for client mistakes.
// On success the wrapped handler runs — not next(), which would fall through
// to the Express 404 (there is no later route for this path).
function withUpload(handler) {
  return (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'invalid_file' });
      }
      if (err) return res.status(400).json({ error: err.message || 'invalid_file' });
      handler(req, res, next);
    });
  };
}

// Rooms must be [{id,name,x,y,w,h}] with 0 <= x,y and x+w <= 1, y+h <= 1.
// Returns the cleaned list or null when the input is not a valid rectangle set.
export function normalizeRooms(input) {
  if (!Array.isArray(input)) return null;
  const rooms = [];
  const seen = new Set();
  for (const [i, raw] of input.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!id || id.length > 80 || !name || name.length > 120) return null;
    if (seen.has(id)) return null;
    seen.add(id);
    const { x, y, w, h } = raw;
    if ([x, y, w, h].some((n) => typeof n !== 'number' || !Number.isFinite(n))) return null;
    if (w <= 0 || h <= 0 || w > 1 || h > 1) return null;
    if (x < 0 || y < 0 || x + w > 1 || y + h > 1) return null;
    const r6 = (n) => Math.round(n * 1e6) / 1e6;
    rooms.push({ id, name, x: r6(x), y: r6(y), w: r6(w), h: r6(h) });
  }
  return rooms;
}

export function createMapsRouter(pool) {
  const router = Router();

  async function findEvent(slug) {
    const { rows: [event] } = await pool.query('select id from events where slug = $1', [slug]);
    return event ?? null;
  }

  async function getMapRow(eventId) {
    const { rows: [row] } = await pool.query(
      'select id, image_path, width, height, rooms from maps where event_id = $1',
      [eventId]
    );
    return row ?? null;
  }

  function toPublic(row) {
    return {
      image_url: row?.image_path ? `/uploads/${basename(row.image_path)}` : null,
      width: row?.width ?? null,
      height: row?.height ?? null,
      rooms: row?.rooms ?? [],
    };
  }

  // Public: the floor plan for an event (image URL + rooms). Events without a
  // map still answer 200 with empty rooms so the viewer can render a hint.
  router.get('/:slug/map', async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      res.json(toPublic(await getMapRow(event.id)));
    } catch (err) {
      next(err);
    }
  });

  // Admin: replace the room rectangles for an event's map.
  router.put('/:slug/map/rooms', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const rooms = normalizeRooms(req.body);
      if (!rooms) return res.status(400).json({ error: 'invalid_rooms' });
      await pool.query(
        `insert into maps (event_id, rooms) values ($1, $2::jsonb)
         on conflict (event_id) do update set rooms = excluded.rooms, updated_at = now()`,
        [event.id, JSON.stringify(rooms)]
      );
      res.json(toPublic(await getMapRow(event.id)));
    } catch (err) {
      next(err);
    }
  });

  // Admin: upload the floor-plan image (multipart field "file").
  router.post('/:slug/map/image', requireRole('admin'), withUpload(async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      if (!req.file) return res.status(400).json({ error: 'no_file' });

      const sniffed = detectImage(req.file.buffer);
      if (!sniffed || !MIME_EXT.has(sniffed.mime)) {
        return res.status(400).json({ error: 'invalid_file' });
      }

      const dir = uploadDir();
      await mkdir(dir, { recursive: true });
      const filename = `map-${randomBytes(8).toString('hex')}${MIME_EXT.get(sniffed.mime)}`;
      await writeFile(join(dir, filename), req.file.buffer);

      // The previous image path must be read BEFORE the upsert: afterwards
      // the row already holds the new filename, so the old file would never
      // be found and deleted.
      const previous = await getMapRow(event.id);

      const { rows: [row] } = await pool.query(
        `insert into maps (event_id, image_path, width, height)
         values ($1, $2, $3, $4)
         on conflict (event_id) do update
           set image_path = excluded.image_path, width = excluded.width,
               height = excluded.height, updated_at = now()
         returning id, image_path, width, height, rooms, (xmax = 0) as inserted`,
        [event.id, filename, sniffed.width, sniffed.height]
      );

      // Best-effort cleanup of the replaced image (never the new one).
      if (previous?.image_path && previous.image_path !== filename) {
        unlink(join(dir, basename(previous.image_path))).catch(() => {});
      }

      res.status(row.inserted ? 201 : 200).json({ ok: true, ...toPublic(row) });
    } catch (err) {
      next(err);
    }
  }));

  return router;
}

// Static serving for uploaded images at /uploads/<name>.
export function uploadsStatic() {
  return express.static(uploadDir(), { fallthrough: false, maxAge: '1h' });
}
