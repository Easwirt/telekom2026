// Event lifecycle (task 19) — admin-only organizer tooling mounted at
// /api/admin/events (one line in app.js; every route here requires the
// admin role: anonymous = 401, any other role = 403).
//
//   POST /:slug/duplicate        {slug,name} — copy config, pages, map
//                                (+ branding files); no users/registrations
//   POST /import                 multipart JSON file or JSON body ->
//                                importEventConfig (+ pages/map rooms from a
//                                task-19 export.json), 409 on slug clash
//   POST /:slug/import/csv       sessions.csv or speakers.csv (documented
//                                columns); ?dry=1 validates without writing
//   POST /:slug/import/sheet     {url} — ONLY https://docs.google.com/
//                                spreadsheets/d/<id>/... rewritten to the
//                                /export?format=csv URL (SSRF guard), 5 s
//                                timeout, 1 MB cap. Mocked OAuth: sheets must
//                                be link-readable (PoC, labelled in UI/README)
//   POST /:slug/branding         multipart logo/hero (png/jpg/webp/
//                                svg-without-script, <=1 MB, stored like the
//                                task-09 map uploads) + accent, kept in
//                                events.config.branding {logo,hero,accent}
//   GET  /:slug/export.json      config + pages + map + announcements =
//                                "all event data" (re-importable via /import)
//   DELETE /:slug                delete the event (children cascade);
//                                the default demo event is protected
import { Router } from 'express';
import multer from 'multer';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, unlink, writeFile } from 'node:fs/promises';
import { join, basename, extname } from 'node:path';
import { requireRole } from '../auth.js';
import { importEventConfig, getEventConfig } from '../services/eventConfig.js';
import { DEFAULT_SEED_SLUG } from '../seed.js';
import { uploadDir, normalizeRooms } from './maps.js';

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CSV_MAX_BYTES = 5 * 1024 * 1024; // uploaded CSV / JSON files
const BRAND_MAX_BYTES = 1024 * 1024;   // branding images: <=1 MB
const SHEET_MAX_BYTES = 1024 * 1024;   // Google-Sheets CSV cap
const SHEET_TIMEOUT_MS = 5000;

// Documented CSV columns (mirrors public/event.js / EVENT_CONFIG).
export const SESSION_CSV_COLUMNS = ['id', 'title', 'start', 'end', 'room', 'speakers', 'tags', 'desc'];
export const SPEAKER_CSV_COLUMNS = ['id', 'name', 'role', 'bio', 'lang'];

function validText(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max;
}

// Same normalization as services/eventConfig.js (kept local: that file is a
// shared task-02 service and must stay untouched).
function slugifyName(name) {
  const slug = String(name)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `event-${randomUUID().slice(0, 8)}`;
}

// --- CSV --------------------------------------------------------------------

// Minimal RFC-4180 parser: quoted fields, "" escapes, CRLF, BOM, blank lines.
export function parseCsv(text) {
  const rows = [];
  let field = '';
  let row = [];
  let inQuotes = false;
  const src = String(text).replace(/^\uFEFF/, '');
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => {
    pushField();
    if (row.length > 1 || row[0].trim() !== '') rows.push(row);
    row = [];
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') pushField();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      pushRow();
    } else field += c;
  }
  if (field !== '' || row.length > 0) pushRow();
  const header = (rows.shift() ?? []).map((h) => h.trim().toLowerCase());
  return { header, rows };
}

function splitList(value) {
  return String(value ?? '')
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

const TIME_RE = /^\d{1,2}:\d{2}$/;

// Validates one kind of CSV rows against the event's tables. Returns the
// normalized, ready-to-write rows plus per-line errors/warnings (never
// throws). Unknown rooms are NOT errors: the sessions table has an FK to
// rooms, so such rows import with room = NULL and get a warning instead
// (an organizer can import sessions before the floor plan exists).
export function validateCsvRows(kind, { header, rows }, roomIds) {
  const cols = kind === 'sessions' ? SESSION_CSV_COLUMNS : SPEAKER_CSV_COLUMNS;
  const index = Object.fromEntries(cols.map((c) => [c, header.indexOf(c)]));
  const out = [];
  const errors = [];
  const warnings = [];
  for (const [i, cells] of rows.entries()) {
    const line = i + 2; // header is line 1
    const get = (col) => (index[col] >= 0 && index[col] < cells.length ? String(cells[index[col]]).trim() : '');
    if (kind === 'sessions') {
      const id = get('id');
      const title = get('title');
      const start = get('start');
      const end = get('end');
      const room = get('room');
      if (!id) { errors.push({ line, message: 'id is required' }); continue; }
      if (id.length > 80) { errors.push({ line, message: 'id too long (max 80)' }); continue; }
      if (!title) { errors.push({ line, message: 'title is required' }); continue; }
      if (title.length > 200) { errors.push({ line, message: 'title too long (max 200)' }); continue; }
      if (!TIME_RE.test(start)) { errors.push({ line, message: `invalid start "${start}" (HH:MM)` }); continue; }
      if (!TIME_RE.test(end)) { errors.push({ line, message: `invalid end "${end}" (HH:MM)` }); continue; }
      let roomRef = null;
      if (room) {
        if (roomIds.has(room)) roomRef = room;
        else warnings.push({ line, message: `unknown room "${room}" — imported without room` });
      }
      out.push({
        id,
        title,
        start,
        end,
        room: roomRef,
        speakers: splitList(get('speakers')),
        tags: splitList(get('tags')),
        desc: get('desc') || null,
      });
    } else {
      const id = get('id');
      const name = get('name');
      if (!id) { errors.push({ line, message: 'id is required' }); continue; }
      if (id.length > 80) { errors.push({ line, message: 'id too long (max 80)' }); continue; }
      if (!name) { errors.push({ line, message: 'name is required' }); continue; }
      if (name.length > 200) { errors.push({ line, message: 'name too long (max 200)' }); continue; }
      out.push({ id, name, role: get('role') || null, bio: get('bio') || null, lang: get('lang') || 'en' });
    }
  }
  return { out, errors, warnings };
}

// Detects the CSV kind from the header. Sessions CSVs carry a title column,
// speaker CSVs a name column.
export function detectCsvKind(header) {
  const cols = header.map((h) => h.trim().toLowerCase());
  if (cols.includes('title')) return 'sessions';
  if (cols.includes('name')) return 'speakers';
  return null;
}

// Parses + validates a whole CSV document against the event.
export async function analyzeCsv(pool, eventId, csvText) {
  const { header, rows } = parseCsv(csvText);
  const kind = detectCsvKind(header);
  if (!kind) {
    return {
      error: 'invalid_csv',
      message: `header must contain the documented columns: sessions.csv: ${SESSION_CSV_COLUMNS.join(',')} — or speakers.csv: ${SPEAKER_CSV_COLUMNS.join(',')}`,
    };
  }
  const { rows: roomRows } = await pool.query('select id from rooms where event_id = $1', [eventId]);
  const { out, errors, warnings } = validateCsvRows(kind, { header, rows }, new Set(roomRows.map((r) => r.id)));
  return { kind, rows: rows.length, valid: out, errors, warnings };
}

// Writes the valid rows (upsert; new rows keep event order via ordinal).
async function writeCsvRows(pool, eventId, kind, validRows) {
  if (validRows.length === 0) return 0;
  const table = kind === 'sessions' ? 'sessions' : 'speakers';
  const { rows: [maxRow] } = await pool.query(
    `select coalesce(max(ordinal), -1) as max from ${table} where event_id = $1`,
    [eventId]
  );
  let ordinal = Number(maxRow.max) + 1;
  let written = 0;
  for (const row of validRows) {
    if (kind === 'sessions') {
      await pool.query(
        `insert into sessions (event_id, id, ordinal, title, "start", "end", room, speakers, tags, "desc")
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict (event_id, id) do update set
           title = excluded.title, "start" = excluded."start", "end" = excluded."end",
           room = excluded.room, speakers = excluded.speakers, tags = excluded.tags, "desc" = excluded."desc"`,
        [eventId, row.id, ordinal++, row.title, row.start, row.end, row.room, row.speakers, row.tags, row.desc]
      );
    } else {
      await pool.query(
        `insert into speakers (event_id, id, ordinal, name, role, bio, lang)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (event_id, id) do update set
           name = excluded.name, role = excluded.role, bio = excluded.bio, lang = excluded.lang`,
        [eventId, row.id, ordinal++, row.name, row.role, row.bio, row.lang]
      );
    }
    written++;
  }
  return written;
}

function csvResult(res, analysis, { dry, written }) {
  res.json({
    ok: true,
    kind: analysis.kind,
    dry: Boolean(dry),
    rows: analysis.rows,
    imported: dry ? 0 : written,
    errors: analysis.errors,
    warnings: analysis.warnings ?? [],
  });
}

// --- Google Sheets (SSRF-guarded) --------------------------------------------

// ONLY https://docs.google.com/spreadsheets/d/<id>/... is accepted; anything
// else (other hosts, plain http, relative URLs) is rejected before any
// request leaves the server. The URL is rewritten to the public CSV export.
const SHEET_URL_RE = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)(?:\/[^?#]*)?(?:\?|#|$)/;

export function rewriteSheetUrl(rawUrl) {
  const url = String(rawUrl ?? '').trim();
  const match = SHEET_URL_RE.exec(url);
  if (!match) return null;
  let gid = null;
  try {
    gid = new URL(url).searchParams.get('gid');
  } catch { /* keep gid null */ }
  const exportUrl = new URL(`https://docs.google.com/spreadsheets/d/${match[1]}/export`);
  exportUrl.searchParams.set('format', 'csv');
  if (gid !== null) exportUrl.searchParams.set('gid', gid);
  return exportUrl.toString();
}

// Fetches a response body with a hard byte cap (never trusts content-length).
async function readBodyCapped(res, maxBytes) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// --- uploads (branding; stored like the task-09 map uploads) ------------------

const BRAND_MIME_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/svg+xml', '.svg'],
]);

// Magic-byte sniffing for png/jpeg/webp (same approach as maps.js).
function sniffRaster(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// SVG is text: allowed only without scripts or javascript: URLs.
function sniffSvg(buf) {
  if (buf.length > BRAND_MAX_BYTES) return null;
  const text = buf.toString('utf8');
  if (!/<svg[\s>]/i.test(text)) return null;
  if (/<script[\s>]/i.test(text) || /javascript:/i.test(text) || /\son\w+\s*=/i.test(text)) return null;
  return 'image/svg+xml';
}

function sniffImage(buf) {
  return sniffRaster(buf) ?? sniffSvg(buf);
}

const brandUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: BRAND_MAX_BYTES, files: 2 },
  fileFilter: (_req, file, cb) => {
    if (!BRAND_MIME_EXT.has(file.mimetype)) return cb(new Error('invalid_type'));
    cb(null, true);
  },
});

const fileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CSV_MAX_BYTES, files: 1 },
});

// Maps multer failures onto 400 so the generic 500 handler never fires for
// client mistakes; on success the wrapped handler runs.
function withUpload(middleware, handler) {
  return (req, res, next) => {
    middleware(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'invalid_file' });
      }
      if (err) return res.status(400).json({ error: err.message || 'invalid_file' });
      handler(req, res, next);
    });
  };
}

// Copies an uploaded file under a fresh random name; returns its /uploads URL
// or null when the source does not exist (best effort — duplicates must not
// fail because a replaced upload vanished).
async function copyUploadFile(urlPath, prefix) {
  try {
    const src = basename(new URL(urlPath, 'file:///').pathname);
    const dest = `${prefix}-${randomBytes(8).toString('hex')}${extname(src) || '.bin'}`;
    await copyFile(join(uploadDir(), src), join(uploadDir(), dest));
    return `/uploads/${dest}`;
  } catch {
    return null;
  }
}

async function saveUploadFile(buffer, mime, prefix) {
  const dir = uploadDir();
  await mkdir(dir, { recursive: true });
  const filename = `${prefix}-${randomBytes(8).toString('hex')}${BRAND_MIME_EXT.get(mime)}`;
  await writeFile(join(dir, filename), buffer);
  return `/uploads/${filename}`;
}

function safeUnlink(urlPath) {
  if (typeof urlPath !== 'string' || !urlPath.startsWith('/uploads/')) return;
  unlink(join(uploadDir(), basename(urlPath))).catch(() => {});
}

// Copies one event's normalized rows to another event (same ids/order).
async function copyChild(client, toEventId, fromEventId, table, cols) {
  await client.query(
    `insert into ${table} (event_id, ${cols.join(', ')})
     select $1, ${cols.join(', ')} from ${table} where event_id = $2`,
    [toEventId, fromEventId]
  );
}

// --- router -------------------------------------------------------------------

export function createLifecycleRouter(pool) {
  const router = Router();
  router.use(requireRole('admin'));

  const loadEvent = async (req, res, next) => {
    try {
      const { rows: [event] } = await pool.query(
        'select id, slug, name, date, status, config from events where slug = $1 limit 1',
        [req.params.slug]
      );
      if (!event) return res.status(404).json({ error: 'not_found' });
      req.event = event;
      next();
    } catch (err) {
      next(err);
    }
  };

  // DELETE /:slug — removes the event; all children (sessions, pages, map,
  // registrations, …) follow via ON DELETE CASCADE. The default demo event
  // is protected (it re-seeds from public/event.js on refresh). Used by the
  // smoke script to clean up events it created (e.g. the re-branded copy).
  router.delete('/:slug', loadEvent, async (req, res, next) => {
    try {
      if (req.event.slug === DEFAULT_SEED_SLUG) {
        return res.status(409).json({ error: 'protected_event' });
      }
      await pool.query('delete from events where id = $1', [req.event.id]);
      res.json({ ok: true, deleted: req.event.slug });
    } catch (err) {
      next(err);
    }
  });

  // POST /:slug/duplicate {slug,name} — 201
  router.post('/:slug/duplicate', loadEvent, async (req, res, next) => {
    try {
      const src = req.event;
      const slug = req.body?.slug;
      if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.length > 80) {
        return res.status(400).json({ error: 'invalid_slug' });
      }
      const name = req.body?.name ?? `${src.name} (copy)`;
      if (!validText(name, 200)) return res.status(400).json({ error: 'invalid_name' });
      const { rows: [clash] } = await pool.query('select 1 from events where slug = $1', [slug]);
      if (clash) return res.status(409).json({ error: 'slug_taken' });

      const client = await pool.connect();
      let newId;
      try {
        await client.query('begin');
        const { rows: [copy] } = await client.query(
          `insert into events (slug, name, date, status, config)
           values ($1, $2, $3, 'draft', $4)
           returning id`,
          [slug, name.trim(), src.date, src.config ?? {}]
        );
        newId = copy.id;
        // Normalized content: rooms/speakers/sessions/announcements/people
        // keep their stable ids and order. No users/registrations — those
        // live in other tables and are never copied.
        await copyChild(client, newId, src.id, 'rooms', ['id', 'ordinal', 'name', 'building', 'floor', 'capacity', 'x', 'y', 'w', 'h']);
        await copyChild(client, newId, src.id, 'speakers', ['id', 'ordinal', 'name', 'role', 'bio', 'lang']);
        await copyChild(client, newId, src.id, 'sessions', ['id', 'ordinal', 'title', '"start"', '"end"', 'room', 'speakers', 'tags', '"desc"']);
        await copyChild(client, newId, src.id, 'config_announcements', ['ordinal', '"at"', '"text"']);
        await copyChild(client, newId, src.id, 'people', ['ordinal', 'name', '"from"', 'role', 'tags', 'langs']);

        // Pages: same slugs/titles/blocks under the new event.
        await client.query(
          `insert into pages (event_id, slug, title, blocks)
           select $1, slug, title, blocks from pages where event_id = $2`,
          [newId, src.id]
        );

        // Map: rooms/size are copied; the image file is duplicated so the
        // two events never share (and later delete) one floor plan.
        const { rows: [map] } = await client.query(
          'select image_path, width, height, rooms from maps where event_id = $1',
          [src.id]
        );
        if (map) {
          const imagePath = map.image_path ? await copyUploadFile(`/uploads/${basename(map.image_path)}`, 'map') : null;
          await client.query(
            `insert into maps (event_id, image_path, width, height, rooms)
             values ($1, $2, $3, $4, $5::jsonb)`,
            // NB: rooms came back from jsonb as a JS array — node-pg would
            // serialize a plain array as a Postgres array literal (invalid
            // JSON), so it must be stringified explicitly.
            [newId, imagePath, map.width, map.height, JSON.stringify(map.rooms ?? [])]
          );
        }
        await client.query('commit');

        // Branding files referenced from the config jsonb get their own
        // copies too (best effort, outside the transaction).
        const config = JSON.parse(JSON.stringify(src.config ?? {}));
        const branding = config.branding;
        if (branding && typeof branding === 'object') {
          if (branding.logo) branding.logo = (await copyUploadFile(branding.logo, 'brand')) ?? branding.logo;
          if (branding.hero) branding.hero = (await copyUploadFile(branding.hero, 'brand')) ?? branding.hero;
          await pool.query('update events set config = $2::jsonb where id = $1', [newId, JSON.stringify(config)]);
        }
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }

      res.status(201).json({ event: { id: newId, slug, name: name.trim(), date: src.date, status: 'draft' } });
    } catch (err) {
      next(err);
    }
  });

  // POST /import — multipart JSON file (field "file") or JSON body. 201.
  router.post('/import', withUpload(fileUpload.single('file'), async (req, res, next) => {
    try {
      let config = req.body;
      if (req.file) {
        try {
          config = JSON.parse(req.file.buffer.toString('utf8'));
        } catch {
          return res.status(400).json({ error: 'invalid_json' });
        }
      }
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return res.status(400).json({ error: 'invalid_config', message: 'body must be an object shaped like window.EVENT_CONFIG' });
      }
      if (!config.event?.name) {
        return res.status(400).json({ error: 'invalid_config', message: 'config.event.name is required' });
      }
      // Slug: explicit field wins, otherwise derived from the name — checked
      // BEFORE the import, because importEventConfig replaces an existing slug.
      const slug = validText(req.body?.slug, 80) && SLUG_RE.test(req.body.slug)
        ? req.body.slug
        : slugifyName(config.event.name);
      const { rows: [clash] } = await pool.query('select 1 from events where slug = $1', [slug]);
      if (clash) return res.status(409).json({ error: 'slug_taken', slug });

      let event;
      try {
        event = await importEventConfig(pool, config, { slug, status: 'draft' });
      } catch (err) {
        if (err instanceof TypeError) {
          return res.status(400).json({ error: 'invalid_config', message: err.message });
        }
        throw err;
      }

      // Full-fidelity round-trip of a task-19 export.json: pages and map
      // rooms live outside importEventConfig, so they are restored here.
      if (Array.isArray(config.pages)) {
        for (const page of config.pages.slice(0, 100)) {
          if (!page || typeof page !== 'object') continue;
          if (typeof page.slug !== 'string' || !SLUG_RE.test(page.slug) || page.slug.length > 120) continue;
          if (!validText(page.title, 200)) continue;
          if (!Array.isArray(page.blocks)) continue;
          await pool.query(
            `insert into pages (event_id, slug, title, blocks) values ($1, $2, $3, $4::jsonb)
             on conflict (event_id, slug) do update set title = excluded.title, blocks = excluded.blocks`,
            [event.id, page.slug, page.title.trim(), JSON.stringify(page.blocks)]
          );
        }
      }
      const mapRooms = normalizeRooms(config.map?.rooms);
      if (mapRooms) {
        await pool.query(
          `insert into maps (event_id, rooms) values ($1, $2::jsonb)
           on conflict (event_id) do update set rooms = excluded.rooms, updated_at = now()`,
          [event.id, JSON.stringify(mapRooms)]
        );
      }

      res.status(201).json({ event: { id: event.id, slug: event.slug, name: event.name, date: event.date, status: event.status } });
    } catch (err) {
      next(err);
    }
  }));

  // POST /:slug/import/csv?dry=1 — multipart CSV file (field "file").
  router.post('/:slug/import/csv', loadEvent, withUpload(fileUpload.single('file'), async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'no_file' });
      const dry = ['1', 'true'].includes(String(req.query.dry ?? ''));
      const analysis = await analyzeCsv(pool, req.event.id, req.file.buffer.toString('utf8'));
      if (analysis.error) return res.status(400).json({ error: analysis.error, message: analysis.message });
      const written = dry ? 0 : await writeCsvRows(pool, req.event.id, analysis.kind, analysis.valid);
      csvResult(res, analysis, { dry, written });
    } catch (err) {
      next(err);
    }
  }));

  // POST /:slug/import/sheet {url} — Google-Sheets CSV (link-readable).
  router.post('/:slug/import/sheet', loadEvent, async (req, res, next) => {
    try {
      const exportUrl = rewriteSheetUrl(req.body?.url);
      if (!exportUrl) {
        return res.status(400).json({ error: 'invalid_url', message: 'only https://docs.google.com/spreadsheets/d/<id>/... URLs are allowed' });
      }
      const dry = ['1', 'true'].includes(String(req.query.dry ?? ''));
      let res2;
      try {
        res2 = await fetch(exportUrl, {
          redirect: 'follow',
          signal: AbortSignal.timeout(SHEET_TIMEOUT_MS),
          headers: { accept: 'text/csv' },
        });
      } catch {
        return res.status(502).json({ error: 'sheet_fetch_failed', url: exportUrl });
      }
      if (!res2.ok) {
        return res.status(502).json({ error: 'sheet_fetch_failed', status: res2.status, url: exportUrl });
      }
      const body = await readBodyCapped(res2, SHEET_MAX_BYTES);
      if (body === null) return res.status(400).json({ error: 'file_too_large' });

      const analysis = await analyzeCsv(pool, req.event.id, body.toString('utf8'));
      if (analysis.error) return res.status(400).json({ error: analysis.error, message: analysis.message });
      const written = dry ? 0 : await writeCsvRows(pool, req.event.id, analysis.kind, analysis.valid);
      csvResult(res, analysis, { dry, written });
    } catch (err) {
      next(err);
    }
  });

  // POST /:slug/branding — multipart logo and/or hero (+ optional accent).
  router.post('/:slug/branding', loadEvent, withUpload(
    brandUpload.fields([
      { name: 'logo', maxCount: 1 },
      { name: 'hero', maxCount: 1 },
    ]),
    async (req, res, next) => {
      try {
        const files = req.files ?? {};
        const logo = files.logo?.[0];
        const hero = files.hero?.[0];
        if (!logo && !hero && req.body?.accent === undefined) {
          return res.status(400).json({ error: 'no_file' });
        }

        const prepared = [];
        for (const [field, file] of [['logo', logo], ['hero', hero]]) {
          if (!file) continue;
          const mime = sniffImage(file.buffer);
          // The sniffed type must match what the client declared: a text/SVG
          // file renamed to logo.png (fake png) is rejected here.
          if (!mime || mime !== file.mimetype) return res.status(400).json({ error: 'invalid_file', field });
          prepared.push([field, await saveUploadFile(file.buffer, mime, 'brand')]);
        }

        let accent;
        if (req.body?.accent !== undefined && req.body.accent !== '') {
          if (typeof req.body.accent !== 'string' || !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(req.body.accent)) {
            return res.status(400).json({ error: 'invalid_accent' });
          }
          accent = req.body.accent;
        }

        // Merge with the existing branding (unprovided keys are kept).
        const previous = req.event.config?.branding ?? {};
        const branding = { ...previous };
        for (const [field, url] of prepared) {
          branding[field] = url;
        }
        if (accent !== undefined) branding.accent = accent;

        await pool.query(
          'update events set config = config || $2::jsonb, updated_at = now() where id = $1',
          [req.event.id, JSON.stringify({ branding })]
        );

        // Best-effort cleanup of replaced files (never the just-saved ones).
        for (const [field, file] of [['logo', logo], ['hero', hero]]) {
          if (file && previous[field] && previous[field] !== branding[field]) safeUnlink(previous[field]);
        }

        res.json({ ok: true, branding });
      } catch (err) {
        next(err);
      }
    }
  ));

  // GET /:slug/export.json — config + pages + map + announcements.
  router.get('/:slug/export.json', loadEvent, async (req, res, next) => {
    try {
      const event = req.event;
      const config = await getEventConfig(pool, event.slug);
      const [pages, mapRow] = await Promise.all([
        pool.query(
          'select slug, title, blocks from pages where event_id = $1 order by created_at, slug',
          [event.id]
        ),
        pool.query('select image_path, width, height, rooms from maps where event_id = $1', [event.id]),
      ]);
      const map = mapRow.rows[0];
      res.json({
        ...config,
        slug: event.slug,
        status: event.status,
        branding: event.config?.branding ?? null,
        pages: pages.rows,
        map: map
          ? {
              image_url: map.image_path ? `/uploads/${basename(map.image_path)}` : null,
              width: map.width,
              height: map.height,
              rooms: map.rooms ?? [],
            }
          : null,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
