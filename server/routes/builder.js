// Organizer builder API (task 13): admin-only CRUD for sessions, rooms,
// speakers and tracks plus event settings — the forms behind the organizer
// dashboard. Every write validates its fields (400 invalid_*), touches the
// event's updated_at and broadcasts {type:'config_changed', slug} on the
// event's WS room so open attendee screens refresh.
import { Router } from 'express';
import { requireRole } from '../auth.js';
import { broadcast } from '../ws.js';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const LANGS = ['en', 'sk', 'de'];
const ACCESS = ['open', 'optional', 'invite'];

function bad(res, code) {
  return res.status(400).json({ error: code });
}

function str(value, max) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v === '' || v.length > max ? null : v;
}

// `body[key] in body` vs null matters on PUT: null explicitly clears a field.
// `required` also rejects the key being absent (POST needs it, partial PUT does not).
function pickString(body, key, max, { required = false, clearable = true } = {}) {
  if (!(key in body)) {
    return required ? { ok: false, code: `invalid_${key}` } : { ok: true, value: undefined };
  }
  const v = str(body[key], max);
  if (v === null && (body[key] === null || body[key] === '') && clearable && !required) {
    return { ok: true, value: null };
  }
  return v === null ? { ok: false, code: `invalid_${key}` } : { ok: true, value: v };
}

function pickInt(body, key, { min = 0, clearable = true } = {}) {
  if (!(key in body)) return { ok: true, value: undefined };
  if (body[key] === null && clearable) return { ok: true, value: null };
  const n = Number(body[key]);
  if (!Number.isInteger(n) || n < min) return { ok: false, code: `invalid_${key}` };
  return { ok: true, value: n };
}

function pickNum(body, key) {
  if (!(key in body)) return { ok: true, value: undefined };
  const n = Number(body[key]);
  if (!Number.isFinite(n)) return { ok: false, code: `invalid_${key}` };
  return { ok: true, value: n };
}

function timeToMin(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

// ---- validators: body -> { ok, fields?, code? } ----------------------------
// Exported for task 31 (editor.js): the AI edit assistant applies ops through
// the exact same validators the manual forms use. Read-only reuse — no
// behaviour change here.

export function validateRoom(body, existing) {
  const fields = {};
  let r = pickString(body, 'name', 200, { required: !existing, clearable: false });
  if (!r.ok) return r;
  if (r.value !== undefined) fields.name = r.value;
  for (const key of ['building', 'floor']) {
    r = pickString(body, key, 120);
    if (!r.ok) return r;
    if (r.value !== undefined) fields[key] = r.value;
  }
  r = pickInt(body, 'capacity');
  if (!r.ok) return r;
  if (r.value !== undefined) fields.capacity = r.value;
  for (const key of ['x', 'y', 'w', 'h']) {
    r = pickNum(body, key);
    if (!r.ok) return r;
    if (r.value !== undefined) fields[key] = r.value;
  }
  return { ok: true, fields };
}

export function validateSpeaker(body, existing) {
  const fields = {};
  let r = pickString(body, 'name', 200, { required: !existing, clearable: false });
  if (!r.ok) return r;
  if (r.value !== undefined) fields.name = r.value;
  for (const key of ['role', 'bio', 'photo_url']) {
    r = pickString(body, key, 2000);
    if (!r.ok) return r;
    if (r.value !== undefined) fields[key] = r.value;
  }
  if ('lang' in body) {
    if (!LANGS.includes(body.lang)) return { ok: false, code: 'invalid_lang' };
    fields.lang = body.lang;
  }
  if ('links' in body) {
    const links = body.links;
    if (!Array.isArray(links) || links.length > 20) return { ok: false, code: 'invalid_links' };
    for (const link of links) {
      if (!link || typeof link !== 'object' || Array.isArray(link)) return { ok: false, code: 'invalid_links' };
      if (typeof link.url !== 'string' || link.url.trim() === '' || link.url.length > 500) {
        return { ok: false, code: 'invalid_links' };
      }
      if (link.label !== undefined && link.label !== null && typeof link.label !== 'string') {
        return { ok: false, code: 'invalid_links' };
      }
    }
    fields.links = JSON.stringify(links);
  }
  return { ok: true, fields };
}

export function validateTrack(body, existing) {
  const fields = {};
  let r = pickString(body, 'name', 120, { required: !existing, clearable: false });
  if (!r.ok) return r;
  if (r.value !== undefined) fields.name = r.value;
  if ('color' in body) {
    if (body.color === null || body.color === '') {
      fields.color = null;
    } else if (typeof body.color === 'string' && COLOR_RE.test(body.color.trim())) {
      fields.color = body.color.trim().toLowerCase();
    } else {
      return { ok: false, code: 'invalid_color' };
    }
  }
  return { ok: true, fields };
}

// Session fields are validated against the event's rooms/speakers/tracks,
// and times are checked after merging with the existing row (partial PUTs).
export async function validateSession(pool, eventId, body, existing) {
  const fields = {};
  let r = pickString(body, 'title', 200, { required: !existing, clearable: false });
  if (!r.ok) return r;
  if (r.value !== undefined) fields.title = r.value;
  for (const key of ['start', 'end']) {
    r = pickString(body, key, 5, { required: !existing, clearable: false });
    if (!r.ok) return r;
    if (r.value !== undefined) fields[key] = r.value;
  }

  const start = fields.start ?? existing?.start;
  const end = fields.end ?? existing?.end;
  if (!TIME_RE.test(start ?? '')) return { ok: false, code: 'invalid_start' };
  if (!TIME_RE.test(end ?? '')) return { ok: false, code: 'invalid_end' };
  if (timeToMin(end) <= timeToMin(start)) return { ok: false, code: 'invalid_time_range' };

  r = pickString(body, 'desc', 4000);
  if (!r.ok) return r;
  if (r.value !== undefined) fields.desc = r.value;

  const { rows: roomRows } = await pool.query('select id from rooms where event_id = $1', [eventId]);
  const roomIds = new Set(roomRows.map((row) => row.id));
  if ('room' in body) {
    if (body.room === null || body.room === '') fields.room = null;
    else if (typeof body.room === 'string' && roomIds.has(body.room)) fields.room = body.room;
    else return { ok: false, code: 'invalid_room' };
  }

  if ('speakers' in body) {
    const list = body.speakers;
    if (!Array.isArray(list)) return { ok: false, code: 'invalid_speakers' };
    const { rows: speakerRows } = await pool.query('select id from speakers where event_id = $1', [eventId]);
    const speakerIds = new Set(speakerRows.map((row) => row.id));
    if (!list.every((id) => typeof id === 'string' && speakerIds.has(id))) {
      return { ok: false, code: 'invalid_speakers' };
    }
    fields.speakers = list;
  }

  if ('tags' in body) {
    const tags = body.tags;
    if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === 'string' && tag.trim() !== '' && tag.length <= 40)) {
      return { ok: false, code: 'invalid_tags' };
    }
    fields.tags = tags.map((tag) => tag.trim());
  }

  const { rows: trackRows } = await pool.query('select id from tracks where event_id = $1', [eventId]);
  const trackIds = new Set(trackRows.map((row) => row.id));
  if ('track' in body) {
    if (body.track === null || body.track === '') fields.track = null;
    else if (typeof body.track === 'string' && trackIds.has(body.track)) fields.track = body.track;
    else return { ok: false, code: 'invalid_track' };
  }

  r = pickInt(body, 'capacity');
  if (!r.ok) return r;
  if (r.value !== undefined) fields.capacity = r.value;

  if ('access' in body) {
    if (!ACCESS.includes(body.access)) return { ok: false, code: 'invalid_access' };
    fields.access = body.access;
  }

  return { ok: true, fields };
}

// ---- router ----------------------------------------------------------------

const KINDS = {
  sessions: {
    table: 'sessions',
    cols: 'id, ordinal, title, "start", "end", room, speakers, tags, "desc" AS "desc", track, capacity, access',
    validate: (pool, eventId, body, existing) => validateSession(pool, eventId, body, existing),
  },
  rooms: {
    table: 'rooms',
    cols: 'id, ordinal, name, building, floor, capacity, x, y, w, h',
    validate: (_pool, _eventId, body, existing) => Promise.resolve(validateRoom(body, existing)),
  },
  speakers: {
    table: 'speakers',
    cols: 'id, ordinal, name, role, bio, lang, photo_url, links',
    validate: (_pool, _eventId, body, existing) => Promise.resolve(validateSpeaker(body, existing)),
  },
  tracks: {
    table: 'tracks',
    cols: 'id, ordinal, name, color',
    validate: (_pool, _eventId, body, existing) => Promise.resolve(validateTrack(body, existing)),
  },
};

// All generated SQL quotes column names — "start"/"end"/"desc" are reserved.
const col = (k) => `"${k}"`;

function notify(slug) {
  broadcast(`event:${slug}`, 'config_changed', { slug });
}

export function createBuilderRouter(pool) {
  const router = Router();
  router.use(requireRole('admin'));

  // Loads the event for every /:slug/... route (404 when unknown).
  router.param('slug', async (req, res, next, slug) => {
    try {
      const { rows } = await pool.query('select id, slug, name, date, status from events where slug = $1', [slug]);
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  // ---- event settings (name, date, venue, timezone, languages, accent) ----

  router.put('/:slug/settings', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const configFields = {};
      const columnFields = {};

      const rName = pickString(body, 'name', 200, { clearable: false });
      if (!rName.ok) return bad(res, rName.code);
      if (rName.value !== undefined) {
        columnFields.name = rName.value;
        configFields.name = rName.value;
      }

      if ('date' in body) {
        if (body.date === null) columnFields.date = '';
        else if (typeof body.date === 'string' && body.date.length <= 40) columnFields.date = body.date;
        else return bad(res, 'invalid_date');
        configFields.date = columnFields.date;
      }

      for (const key of ['venue', 'timezone']) {
        const r = pickString(body, key, 200);
        if (!r.ok) return bad(res, r.code);
        if (r.value !== undefined) configFields[key] = r.value;
      }

      if ('timezone' in body && configFields.timezone) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: configFields.timezone });
        } catch {
          return bad(res, 'invalid_timezone');
        }
      }

      if ('languages' in body) {
        const langs = body.languages;
        if (
          !Array.isArray(langs) ||
          langs.length === 0 ||
          !langs.every((l) => LANGS.includes(l)) ||
          new Set(langs).size !== langs.length
        ) {
          return bad(res, 'invalid_languages');
        }
        configFields.languages = langs;
      }

      if ('accent' in body) {
        if (body.accent === null || body.accent === '') {
          configFields.accent = null;
        } else if (typeof body.accent === 'string' && COLOR_RE.test(body.accent.trim())) {
          configFields.accent = body.accent.trim().toLowerCase();
        } else {
          return bad(res, 'invalid_accent');
        }
      }

      // Merge into events.config.event (raw JSON keeps entrance, wifi, …);
      // name/date are mirrored into their own columns.
      const { rows } = await pool.query('select config from events where id = $1', [req.event.id]);
      const raw = rows[0].config ?? {};
      const nextEvent = { ...(raw.event ?? {}), ...configFields };
      if (nextEvent.name === null) delete nextEvent.name;
      const nextConfig = { ...raw, event: nextEvent };

      const sets = ['config = $2', 'updated_at = now()'];
      const params = [req.event.id, JSON.stringify(nextConfig)];
      if (columnFields.name !== undefined) {
        sets.push(`name = $${params.length + 1}`);
        params.push(columnFields.name);
      }
      if (columnFields.date !== undefined) {
        sets.push(`date = $${params.length + 1}`);
        params.push(columnFields.date);
      }
      await pool.query(`update events set ${sets.join(', ')} where id = $1`, params);

      const { rows: [updated] } = await pool.query(
        'select id, slug, name, date, status, config from events where id = $1',
        [req.event.id]
      );
      notify(req.event.slug);
      res.json({
        event: { id: updated.id, slug: updated.slug, name: updated.name, date: updated.date, status: updated.status },
        settings: updated.config?.event ?? {},
      });
    } catch (err) {
      next(err);
    }
  });

  // ---- collections: sessions / rooms / speakers / tracks --------------------

  for (const [name, kind] of Object.entries(KINDS)) {
    const { table, cols, validate } = kind;

    router.get(`/:slug/${name}`, async (req, res, next) => {
      try {
        const { rows } = await pool.query(
          `select ${cols} from ${table} where event_id = $1 order by ordinal`,
          [req.event.id]
        );
        res.json(rows);
      } catch (err) {
        next(err);
      }
    });

    router.post(`/:slug/${name}`, async (req, res, next) => {
      try {
        const body = req.body ?? {};
        const id = body?.id;
        if (typeof id !== 'string' || !ID_RE.test(id)) return bad(res, 'invalid_id');

        const { rows: existing } = await pool.query(
          `select 1 from ${table} where event_id = $1 and id = $2`,
          [req.event.id, id]
        );
        if (existing[0]) return res.status(409).json({ error: 'id_taken' });

        const result = await validate(pool, req.event.id, body, null);
        if (!result.ok) return bad(res, result.code);

        const { rows: [maxRow] } = await pool.query(
          `select coalesce(max(ordinal) + 1, 0) as next from ${table} where event_id = $1`,
          [req.event.id]
        );
        const fields = { ...result.fields };
        const keys = Object.keys(fields);
        const colsSql = ['event_id', 'id', 'ordinal', ...keys];
        const params = [req.event.id, id, maxRow.next, ...keys.map((k) => fields[k])];
        const placeholders = colsSql.map((_, i) => `$${i + 1}`);
        const { rows } = await pool.query(
          `insert into ${table} (${colsSql.map(col).join(', ')})
           values (${placeholders.join(', ')})
           returning ${cols}`,
          params
        );
        notify(req.event.slug);
        res.status(201).json(rows[0]);
      } catch (err) {
        next(err);
      }
    });

    router.put(`/:slug/${name}/:id`, async (req, res, next) => {
      try {
        const { rows: [current] } = await pool.query(
          `select * from ${table} where event_id = $1 and id = $2`,
          [req.event.id, req.params.id]
        );
        if (!current) return res.status(404).json({ error: 'not_found' });

        const result = await validate(pool, req.event.id, req.body ?? {}, current);
        if (!result.ok) return bad(res, result.code);

        const keys = Object.keys(result.fields);
        let row = current;
        if (keys.length) {
          const sets = keys.map((k, i) => `${col(k)} = $${i + 3}`);
          const { rows } = await pool.query(
            `update ${table} set ${sets.join(', ')} where event_id = $1 and id = $2 returning ${cols}`,
            [req.event.id, req.params.id, ...keys.map((k) => result.fields[k])]
          );
          row = rows[0];
        }
        notify(req.event.slug);
        res.json(row);
      } catch (err) {
        next(err);
      }
    });

    router.delete(`/:slug/${name}/:id`, async (req, res, next) => {
      try {
        // Clear references before the delete: the sessions→rooms FK is a
        // composite (event_id, room) key whose ON DELETE SET NULL would also
        // null event_id, so sessions.room/track/speakers are cleaned here.
        if (name === 'rooms') {
          await pool.query('update sessions set room = null where event_id = $1 and room = $2', [
            req.event.id, req.params.id,
          ]);
        }
        if (name === 'tracks') {
          await pool.query('update sessions set track = null where event_id = $1 and track = $2', [
            req.event.id, req.params.id,
          ]);
        }
        if (name === 'speakers') {
          await pool.query(
            'update sessions set speakers = array_remove(speakers, $2) where event_id = $1',
            [req.event.id, req.params.id]
          );
        }
        const { rowCount } = await pool.query(
          `delete from ${table} where event_id = $1 and id = $2`,
          [req.event.id, req.params.id]
        );
        if (!rowCount) return res.status(404).json({ error: 'not_found' });
        notify(req.event.slug);
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    });
  }

  return router;
}
