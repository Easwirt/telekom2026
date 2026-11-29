// Event editor API (task 31): everything an organizer edits with FORMS —
// event basics (tagline, venue, attendees, wifi, helpdesk, …), entrance,
// registration, config announcements and networking people — plus event
// templates and the "Ask AI to edit" assistant. Mounted at /api/admin with a
// single line in server/app.js; every route here requires the admin role.
//
//   GET  /templates                     list server/templates/*.json
//   POST /events/from-template          {templateId,name,slug,date,overrides?}
//   PUT  /events/:slug/basics           partial flat basics patch -> config.event
//   PUT  /events/:slug/entrance         {x,y,label} -> config.entrance
//   PUT  /events/:slug/registration     {requireName,requireEmail,inviteOnlyCodes}
//   GET|POST   /events/:slug/announcements           config announcements
//   PUT|DELETE /events/:slug/announcements/:ordinal
//   GET|POST   /events/:slug/people                  networking sample profiles
//   PUT|DELETE /events/:slug/people/:ordinal
//   POST /ai/edit            {eventSlug,instruction} -> {summary,ops} DRAFT ONLY
//   POST /ai/edit/apply      {eventSlug,ops} -> validates with the SAME
//                            validators as the manual forms (builder.js),
//                            applies valid ops in ONE transaction
//   POST /ai/draft-event     {description} -> {draft:{templateId,event}} DRAFT ONLY
//
// Every write keeps events.config jsonb in sync (export round-trip) and
// broadcasts {type:'config_changed', slug} on the event's WS room. LLM calls
// are metered in ai_usage (429 when capped); without LLM_API_KEY the AI
// endpoints answer 503 ai_unavailable. NOTHING an AI endpoint returns is ever
// persisted without an explicit POST /ai/edit/apply (review-before-apply).
import { Router } from 'express';
import { readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { requireRole } from '../auth.js';
import { broadcast } from '../ws.js';
import { importEventConfig } from '../services/eventConfig.js';
import { chatJson, checkLimit, LlmError } from '../llm.js';
import {
  validateSession, validateRoom, validateSpeaker, validateTrack,
} from './builder.js';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const LANGS = ['en', 'sk', 'de'];
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates');

function bad(res, code, extra) {
  return res.status(400).json({ error: code, ...(extra ?? {}) });
}

function str(value, max) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v === '' || v.length > max ? null : v;
}

// Same pick* helpers as builder.js: `key in body` vs null matters on partial
// PUTs (null explicitly clears a field).
function pickString(body, key, max, { required = false, clearable = true } = {}) {
  if (!(key in body)) return required ? { ok: false, code: `invalid_${key}` } : { ok: true, value: undefined };
  const v = str(body[key], max);
  if (v === null && (body[key] === null || body[key] === '') && clearable && !required) {
    return { ok: true, value: null };
  }
  return v === null ? { ok: false, code: `invalid_${key}` } : { ok: true, value: v };
}

function pickInt(body, key, { min = 0 } = {}) {
  if (!(key in body)) return { ok: true, value: undefined };
  if (body[key] === null) return { ok: true, value: null };
  const n = Number(body[key]);
  if (!Number.isInteger(n) || n < min) return { ok: false, code: `invalid_${key}` };
  return { ok: true, value: n };
}

function pickNum(body, key) {
  if (!(key in body)) return { ok: true, value: undefined };
  if (body[key] === null) return { ok: true, value: null };
  const n = Number(body[key]);
  if (!Number.isFinite(n)) return { ok: false, code: `invalid_${key}` };
  return { ok: true, value: n };
}

// ---- basics validator (shared by the form route and AI settings ops) --------

// Flat field names so forms and the LLM share one contract. Returns
// { ok, code?, eventPatch, columnPatch }: eventPatch merges into
// config.event (null/undefined clears keys), columnPatch mirrors name/date.
export function validateBasics(body, existingEvent = {}) {
  const eventPatch = {};
  const columnPatch = {};
  let r = pickString(body, 'name', 200, { clearable: false });
  if (!r.ok) return { ok: false, code: r.code };
  if (r.value !== undefined) {
    columnPatch.name = r.value;
    eventPatch.name = r.value;
  }

  if ('date' in body) {
    if (body.date === null) columnPatch.date = '';
    else if (typeof body.date === 'string' && body.date.length <= 40) columnPatch.date = body.date;
    else return { ok: false, code: 'invalid_date' };
    eventPatch.date = columnPatch.date;
  }

  for (const [key, max] of [['tagline', 200], ['dateLabel', 80], ['helpdesk', 200]]) {
    r = pickString(body, key, max);
    if (!r.ok) return { ok: false, code: r.code };
    if (r.value !== undefined) eventPatch[key] = r.value;
  }

  // venue is a nested object in event.js { name, address, lat, lon }
  if (['venueName', 'venueAddress', 'venueLat', 'venueLon'].some((k) => k in body)) {
    const venue = { ...(existingEvent.venue && typeof existingEvent.venue === 'object' ? existingEvent.venue : {}) };
    r = pickString(body, 'venueName', 200);
    if (!r.ok) return { ok: false, code: 'invalid_venueName' };
    if (r.value !== undefined) { if (r.value === null) delete venue.name; else venue.name = r.value; }
    r = pickString(body, 'venueAddress', 200);
    if (!r.ok) return { ok: false, code: 'invalid_venueAddress' };
    if (r.value !== undefined) { if (r.value === null) delete venue.address; else venue.address = r.value; }
    for (const [key, target] of [['venueLat', 'lat'], ['venueLon', 'lon']]) {
      r = pickNum(body, key);
      if (!r.ok) return { ok: false, code: `invalid_${key}` };
      if (r.value !== undefined) { if (r.value === null) delete venue[target]; else venue[target] = r.value; }
    }
    // undefined removes the key on merge (JSON.stringify drops it)
    eventPatch.venue = Object.keys(venue).length ? venue : undefined;
  }

  // wifi is a nested object { ssid, password }
  if ('wifiSsid' in body || 'wifiPassword' in body) {
    const wifi = { ...(existingEvent.wifi && typeof existingEvent.wifi === 'object' ? existingEvent.wifi : {}) };
    r = pickString(body, 'wifiSsid', 120);
    if (!r.ok) return { ok: false, code: 'invalid_wifiSsid' };
    if (r.value !== undefined) { if (r.value === null) delete wifi.ssid; else wifi.ssid = r.value; }
    r = pickString(body, 'wifiPassword', 120);
    if (!r.ok) return { ok: false, code: 'invalid_wifiPassword' };
    if (r.value !== undefined) { if (r.value === null) delete wifi.password; else wifi.password = r.value; }
    eventPatch.wifi = Object.keys(wifi).length ? wifi : undefined;
  }

  if ('attendees' in body) {
    r = pickInt(body, 'attendees', { min: 0 });
    if (!r.ok) return { ok: false, code: 'invalid_attendees' };
    if (r.value !== undefined) eventPatch.attendees = r.value;
  }

  if ('timezone' in body) {
    if (body.timezone === null || body.timezone === '') {
      eventPatch.timezone = null;
    } else if (typeof body.timezone === 'string' && body.timezone.length <= 60) {
      try {
        new Intl.DateTimeFormat('en', { timeZone: body.timezone.trim() });
        eventPatch.timezone = body.timezone.trim();
      } catch {
        return { ok: false, code: 'invalid_timezone' };
      }
    } else {
      return { ok: false, code: 'invalid_timezone' };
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
      return { ok: false, code: 'invalid_languages' };
    }
    eventPatch.languages = langs;
  }

  if ('accent' in body) {
    if (body.accent === null || body.accent === '') {
      eventPatch.accent = null;
    } else if (typeof body.accent === 'string' && COLOR_RE.test(body.accent.trim())) {
      eventPatch.accent = body.accent.trim().toLowerCase();
    } else {
      return { ok: false, code: 'invalid_accent' };
    }
  }

  return { ok: true, eventPatch, columnPatch };
}

// ---- entrance / registration validators --------------------------------------

export function validateEntrance(body) {
  const fields = {};
  for (const key of ['x', 'y']) {
    if (!(key in body)) continue;
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < 0 || n > 100) return { ok: false, code: `invalid_${key}` };
    fields[key] = n;
  }
  const r = pickString(body, 'label', 120);
  if (!r.ok) return { ok: false, code: r.code };
  if (r.value !== undefined) fields.label = r.value;
  if (!Object.keys(fields).length) return { ok: false, code: 'invalid_entrance' };
  return { ok: true, fields };
}

export function validateRegistration(body) {
  const fields = {};
  if ('requireName' in body) {
    if (typeof body.requireName !== 'boolean') return { ok: false, code: 'invalid_requireName' };
    fields.requireName = body.requireName;
  }
  if ('requireEmail' in body) {
    if (typeof body.requireEmail !== 'boolean') return { ok: false, code: 'invalid_requireEmail' };
    fields.requireEmail = body.requireEmail;
  }
  if ('inviteOnlyCodes' in body) {
    const codes = body.inviteOnlyCodes;
    if (
      !Array.isArray(codes) ||
      codes.length > 20 ||
      !codes.every((c) => typeof c === 'string' && c.trim() !== '' && c.trim().length <= 40)
    ) {
      return { ok: false, code: 'invalid_inviteOnlyCodes' };
    }
    fields.inviteOnlyCodes = codes.map((c) => c.trim());
  }
  if (!Object.keys(fields).length) return { ok: false, code: 'invalid_registration' };
  return { ok: true, fields };
}

// ---- announcement / person validators ----------------------------------------

export function validateAnnouncement(body, existing) {
  const fields = {};
  if ('at' in body) {
    if (body.at === null || body.at === '') fields.at = '';
    else if (typeof body.at === 'string' && TIME_RE.test(body.at.trim())) fields.at = body.at.trim();
    else return { ok: false, code: 'invalid_at' };
  }
  const r = pickString(body, 'text', 500, { required: !existing, clearable: false });
  if (!r.ok) return { ok: false, code: r.code };
  if (r.value !== undefined) fields.text = r.value;
  return { ok: true, fields };
}

export function validatePerson(body, existing) {
  const fields = {};
  let r = pickString(body, 'name', 120, { required: !existing, clearable: false });
  if (!r.ok) return { ok: false, code: r.code };
  if (r.value !== undefined) fields.name = r.value;
  for (const key of ['from', 'role']) {
    r = pickString(body, key, 120);
    if (!r.ok) return { ok: false, code: r.code };
    if (r.value !== undefined) fields[key] = r.value;
  }
  for (const key of ['tags', 'langs']) {
    if (!(key in body)) continue;
    const list = body[key];
    if (!Array.isArray(list) || list.length > 20 || !list.every((v) => typeof v === 'string' && v.trim() !== '' && v.trim().length <= 40)) {
      return { ok: false, code: `invalid_${key}` };
    }
    if (key === 'langs' && !list.every((v) => LANGS.includes(v.trim()))) return { ok: false, code: 'invalid_langs' };
    fields[key] = list.map((v) => v.trim());
  }
  return { ok: true, fields };
}

// ---- raw-config sync ----------------------------------------------------------
// The normalized tables are the source of truth; these helpers mirror them
// back into events.config so the raw jsonb (and the JSON import/export
// round-trip) stays faithful to event.js.

async function mirrorConfigArrays(db, eventId) {
  // Sequential reads: `db` may be a transaction client, which must never run
  // concurrent queries (node-pg would pipeline them on one connection).
  const rooms = await db.query('select id, name, building, floor, capacity, x, y, w, h from rooms where event_id = $1 order by ordinal', [eventId]);
  const speakers = await db.query('select id, name, role, bio, lang, photo_url, links from speakers where event_id = $1 order by ordinal', [eventId]);
  const sessions = await db.query('select id, title, "start", "end", room, speakers, tags, "desc", track, capacity, access from sessions where event_id = $1 order by ordinal', [eventId]);
  const tracks = await db.query('select id, name, color from tracks where event_id = $1 order by ordinal', [eventId]);
  const announcements = await db.query('select "at", "text" from config_announcements where event_id = $1 order by ordinal', [eventId]);
  const people = await db.query('select name, "from", role, tags, langs from people where event_id = $1 order by ordinal', [eventId]);
  // Chained jsonb_set: each call sets one top-level config array.
  await db.query(
    `update events set config =
       jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(
         config,
         '{rooms}', $2::jsonb, true),
         '{speakers}', $3::jsonb, true),
         '{sessions}', $4::jsonb, true),
         '{tracks}', $5::jsonb, true),
         '{announcements}', $6::jsonb, true),
         '{people}', $7::jsonb, true),
       updated_at = now()
     where id = $1`,
    [
      eventId,
      JSON.stringify(rooms.rows),
      JSON.stringify(speakers.rows.map((s) => ({ ...s, links: s.links ?? [] }))),
      JSON.stringify(sessions.rows),
      JSON.stringify(tracks.rows),
      JSON.stringify(announcements.rows),
      JSON.stringify(people.rows),
    ]
  );
}

function compact(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(compact);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== null && v !== undefined) out[k] = Array.isArray(v) || typeof v === 'object' ? compact(v) : v;
  }
  return out;
}

async function writeConfigPatch(db, eventId, patch) {
  // patch: { event?, entrance?, registration? } — merged over the raw config.
  const { rows: [row] } = await db.query('select config from events where id = $1 for update', [eventId]);
  const raw = row.config ?? {};
  const next = { ...raw };
  if (patch.event) {
    const merged = { ...(raw.event ?? {}), ...patch.event };
    for (const [k, v] of Object.entries(merged)) {
      if (v === undefined) delete merged[k];
    }
    next.event = merged;
  }
  for (const key of ['entrance', 'registration']) {
    if (patch[key]) next[key] = { ...(raw[key] ?? {}), ...compact(patch[key]) };
  }
  await db.query('update events set config = $2::jsonb, updated_at = now() where id = $1', [eventId, JSON.stringify(next)]);
}

function notify(slug) {
  broadcast(`event:${slug}`, 'config_changed', { slug });
}

// ---- templates ----------------------------------------------------------------

const TEMPLATE_META_OK = (meta) => meta && typeof meta === 'object' && typeof meta.id === 'string' && meta.id.trim() !== '';

async function loadTemplates() {
  let names = [];
  try {
    names = (await readdir(TEMPLATES_DIR)).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const file of names) {
    try {
      const parsed = JSON.parse(await readFile(join(TEMPLATES_DIR, file), 'utf8'));
      const config = parsed && typeof parsed === 'object' ? parsed : {};
      const meta = TEMPLATE_META_OK(config.template) ? config.template : { id: file.replace(/\.json$/, ''), name: file.replace(/\.json$/, ''), description: '' };
      out.push({
        raw: config,
        id: meta.id.trim(),
        name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : meta.id,
        description: typeof meta.description === 'string' ? meta.description : '',
        counts: {
          sessions: Array.isArray(config.sessions) ? config.sessions.length : 0,
          rooms: Array.isArray(config.rooms) ? config.rooms.length : 0,
          speakers: Array.isArray(config.speakers) ? config.speakers.length : 0,
        },
      });
    } catch {
      /* a broken template file must not break the list */
    }
  }
  return out;
}

// ---- AI ops -------------------------------------------------------------------

const ENTITIES = ['session', 'room', 'speaker', 'track', 'announcement', 'person', 'settings', 'registration', 'entrance'];
const TABLE_FOR = { session: 'sessions', room: 'rooms', speaker: 'speakers', track: 'tracks' };

class OpError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// Shapes an LLM-proposed (or client-submitted) op; returns null when malformed.
function normalizeOp(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const op = typeof raw.op === 'string' ? raw.op : '';
  const entity = typeof raw.entity === 'string' ? raw.entity : '';
  if (!['update', 'add', 'delete', 'settings'].includes(op)) return null;
  if (!ENTITIES.includes(entity)) return null;
  const fields = raw.fields && typeof raw.fields === 'object' && !Array.isArray(raw.fields) ? raw.fields : {};
  if (op !== 'delete' && !Object.keys(fields).length) return null;
  const out = { op, entity, fields };
  if (raw.id !== undefined && raw.id !== null) {
    if (typeof raw.id !== 'string' || raw.id.length > 80) return null;
    out.id = raw.id;
  }
  if (raw.ordinal !== undefined && raw.ordinal !== null) {
    const n = Number(raw.ordinal);
    if (!Number.isInteger(n) || n < 0) return null;
    out.ordinal = n;
  }
  if ((op === 'update' || op === 'delete') && out.id === undefined && out.ordinal === undefined) return null;
  return out;
}

function normalizeOps(list, max = 100) {
  if (!Array.isArray(list)) return null;
  const ops = [];
  for (const raw of list.slice(0, max)) {
    const op = normalizeOp(raw);
    if (!op) return null;
    ops.push(op);
  }
  return ops;
}

function aiConfigured() {
  return Boolean(process.env.LLM_API_KEY && process.env.LLM_BASE_URL);
}

// Maps LlmError to the task-31 contract: not configured -> 503 ai_unavailable,
// cap reached -> 429 ai_limit_reached, anything else -> 502.
function handleEditorAiError(err, req, res, next) {
  if (err instanceof LlmError) {
    if (err.code === 'ai_limit_reached') return res.status(429).json({ error: 'ai_limit_reached' });
    if (err.code === 'llm_not_configured') return res.status(503).json({ error: 'ai_unavailable' });
    return res.status(502).json({ error: err.code || 'ai_bad_response' });
  }
  next(err);
}

function editSystemPrompt() {
  return [
    'You edit event configs for Evvy through small operations. Reply with ONLY a JSON object, no markdown:',
    '{ "summary": string, "ops": [ ... ] }',
    'Op shapes:',
    '{ "op": "update", "entity": "session"|"room"|"speaker"|"track", "id": "<existing id>", "fields": { ... } }',
    '{ "op": "add", "entity": "session"|"room"|"speaker"|"track"|"announcement"|"person", "fields": { ... } }',
    '{ "op": "delete", "entity": "session"|"room"|"speaker"|"track"|"announcement"|"person", "id": "<existing id>" }',
    '{ "op": "update"|"delete", "entity": "announcement"|"person", "ordinal": <number>, "fields"?: { ... } }',
    '{ "op": "settings", "entity": "settings"|"registration"|"entrance", "fields": { ... } }',
    'Field names:',
    '- session: title, start "HH:MM", end "HH:MM", room <room id>, track <track id>, speakers [<speaker ids>], tags [string], desc, capacity <int>, access "open"|"optional"|"invite"',
    '- room: name, building, floor, capacity <int>, x, y, w, h <numbers>',
    '- speaker: name, role, bio, lang "en"|"sk"|"de", photo_url',
    '- track: name, color "#rrggbb"',
    '- announcement: at "HH:MM", text',
    '- person: name, from, role, tags [string], langs ["en"|"sk"|"de"]',
    '- settings: name, date "YYYY-MM-DD", tagline, dateLabel, venueName, venueAddress, venueLat, venueLon, attendees <int>, wifiSsid, wifiPassword, helpdesk, timezone, languages ["en"|"sk"|"de"], accent "#rrggbb"',
    '- registration: requireName <bool>, requireEmail <bool>, inviteOnlyCodes [string]',
    '- entrance: x, y <0-100>, label',
    'Rules: reference ONLY ids that exist in the data below; times are 24h "HH:MM" with end after start;',
    'prefer updating existing sessions over delete+add; one op per change; only include fields that must change;',
    'never invent speaker/room/track ids — add the entity first when needed; summary is 1-3 short sentences in the user language.',
  ].join('\n');
}

function draftEventSystemPrompt(templateIds) {
  return [
    'You design events for Evvy. Pick the best starting template and fill in the basics. Reply with ONLY a JSON object, no markdown:',
    `{ "summary": string, "templateId": ${templateIds.map((t) => `"${t}"`).join('|')},`,
    '  "event": { "name": string, "slug": string, "date": "YYYY-MM-DD"|"", "tagline": string, "venueName": string, "venueAddress": string, "attendees": <int> } }',
    'Rules: slug is lowercase kebab-case (a-z, 0-9, hyphens); date "YYYY-MM-DD" only when the description pins one, else "";',
    'tagline <= 80 chars; attendees a sensible number; use only facts from the description, no invented companies or speakers;',
    'summary is 1-2 short sentences in the user language explaining the template choice.',
  ].join('\n');
}

async function eventEditContext(pool, event) {
  const [cfgRes, sessions, rooms, speakers, tracks, announcements, people] = await Promise.all([
    pool.query('select config from events where id = $1', [event.id]),
    pool.query('select id, title, "start", "end", room, speakers, tags, "desc", track, capacity, access from sessions where event_id = $1 order by ordinal', [event.id]),
    pool.query('select id, name, capacity from rooms where event_id = $1 order by ordinal', [event.id]),
    pool.query('select id, name, lang from speakers where event_id = $1 order by ordinal', [event.id]),
    pool.query('select id, name, color from tracks where event_id = $1 order by ordinal', [event.id]),
    pool.query('select ordinal, "at", "text" from config_announcements where event_id = $1 order by ordinal', [event.id]),
    pool.query('select ordinal, name, "from", role, tags, langs from people where event_id = $1 order by ordinal', [event.id]),
  ]);
  const raw = cfgRes.rows[0]?.config ?? {};
  return {
    instruction_target: 'the event below',
    event: {
      name: event.name,
      date: event.date,
      ...(raw.event ?? {}),
    },
    entrance: raw.entrance ?? null,
    registration: raw.registration ?? null,
    rooms: rooms.rows,
    speakers: speakers.rows,
    tracks: tracks.rows,
    sessions: sessions.rows,
    announcements: announcements.rows,
    people: people.rows,
  };
}

// Generates a free table id derived from a title (AI "add" ops without id).
async function generateRowId(client, eventId, table, base) {
  const clean = String(base ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-/g, '')
    .slice(0, 40) || 'item';
  for (let n = 0; n < 50; n++) {
    const candidate = n === 0 ? clean : `${clean}${n + 1}`;
    const { rowCount } = await client.query(`select 1 from ${table} where event_id = $1 and id = $2`, [eventId, candidate]);
    if (!rowCount) return candidate;
  }
  return `${clean}-${randomUUID().slice(0, 6)}`;
}

async function nextOrdinal(client, eventId, table) {
  const { rows } = await client.query(`select coalesce(max(ordinal) + 1, 0) as next from ${table} where event_id = $1`, [eventId]);
  return Number(rows[0].next);
}

// Applies ONE validated op inside the open transaction. Throws OpError with a
// validator code when the op must be reported (never partially applied).
async function applyOp(client, eventId, op) {
  const { op: kind, entity } = op;

  if (entity === 'settings' || entity === 'registration' || entity === 'entrance') {
    const { rows: [row] } = await client.query('select config from events where id = $1 for update', [eventId]);
    const raw = row.config ?? {};
    const patch = {};
    if (entity === 'settings') {
      const v = validateBasics(op.fields, raw.event ?? {});
      if (!v.ok) throw new OpError(v.code);
      if (!Object.keys(v.eventPatch).length && !Object.keys(v.columnPatch).length) throw new OpError('invalid_settings');
      const sets = ['updated_at = now()'];
      const params = [eventId];
      if (v.columnPatch.name !== undefined) {
        sets.push(`name = $${params.length + 1}`);
        params.push(v.columnPatch.name);
      }
      if (v.columnPatch.date !== undefined) {
        sets.push(`date = $${params.length + 1}`);
        params.push(v.columnPatch.date);
      }
      await writeConfigPatch(client, eventId, { event: v.eventPatch });
      await client.query(`update events set ${sets.join(', ')} where id = $1`, params);
      return { entity, changed: Object.keys(v.eventPatch).length + Object.keys(v.columnPatch).length };
    }
    const v = entity === 'registration' ? validateRegistration(op.fields) : validateEntrance(op.fields);
    if (!v.ok) throw new OpError(v.code);
    patch[entity] = v.fields;
    await writeConfigPatch(client, eventId, patch);
    return { entity, changed: Object.keys(v.fields).length };
  }

  if (entity === 'announcement') {
    if (kind === 'add') {
      const v = validateAnnouncement(op.fields, null);
      if (!v.ok) throw new OpError(v.code);
      const ordinal = await nextOrdinal(client, eventId, 'config_announcements');
      const at = v.fields.at ?? '';
      const text = v.fields.text ?? '';
      await client.query(
        'insert into config_announcements (event_id, ordinal, "at", "text") values ($1, $2, $3, $4)',
        [eventId, ordinal, at, text]
      );
      return { entity, id: String(ordinal), ordinal };
    }
    const ordinal = op.ordinal;
    if (!Number.isInteger(ordinal)) throw new OpError('invalid_ordinal');
    const { rows: [existing] } = await client.query(
      'select ordinal, "at", "text" from config_announcements where event_id = $1 and ordinal = $2',
      [eventId, ordinal]
    );
    if (!existing) throw new OpError('not_found');
    if (kind === 'delete') {
      await client.query('delete from config_announcements where event_id = $1 and ordinal = $2', [eventId, ordinal]);
      return { entity, ordinal };
    }
    const v = validateAnnouncement(op.fields, existing);
    if (!v.ok) throw new OpError(v.code);
    const at = v.fields.at ?? existing.at;
    const text = v.fields.text ?? existing.text;
    await client.query(
      'update config_announcements set "at" = $3, "text" = $4 where event_id = $1 and ordinal = $2',
      [eventId, ordinal, at, text]
    );
    return { entity, ordinal };
  }

  if (entity === 'person') {
    if (kind === 'add') {
      const v = validatePerson(op.fields, null);
      if (!v.ok) throw new OpError(v.code);
      const ordinal = await nextOrdinal(client, eventId, 'people');
      await client.query(
        `insert into people (event_id, ordinal, name, "from", role, tags, langs) values ($1, $2, $3, $4, $5, $6, $7)`,
        [eventId, ordinal, v.fields.name ?? '', v.fields.from ?? null, v.fields.role ?? null, v.fields.tags ?? [], v.fields.langs ?? []]
      );
      return { entity, ordinal };
    }
    const ordinal = op.ordinal;
    if (!Number.isInteger(ordinal)) throw new OpError('invalid_ordinal');
    const { rows: [existing] } = await client.query(
      'select ordinal, name, "from", role, tags, langs from people where event_id = $1 and ordinal = $2',
      [eventId, ordinal]
    );
    if (!existing) throw new OpError('not_found');
    if (kind === 'delete') {
      await client.query('delete from people where event_id = $1 and ordinal = $2', [eventId, ordinal]);
      return { entity, ordinal };
    }
    const v = validatePerson(op.fields, existing);
    if (!v.ok) throw new OpError(v.code);
    const merged = {
      name: v.fields.name ?? existing.name,
      from: 'from' in v.fields ? v.fields.from : existing.from,
      role: 'role' in v.fields ? v.fields.role : existing.role,
      tags: 'tags' in v.fields ? v.fields.tags : existing.tags,
      langs: 'langs' in v.fields ? v.fields.langs : existing.langs,
    };
    await client.query(
      `update people set name = $3, "from" = $4, role = $5, tags = $6, langs = $7 where event_id = $1 and ordinal = $2`,
      [eventId, ordinal, merged.name, merged.from, merged.role, merged.tags, merged.langs]
    );
    return { entity, ordinal };
  }

  // ---- table-backed entities: session / room / speaker / track ----
  const table = TABLE_FOR[entity];
  const validators = {
    sessions: (body, existing) => validateSession(client, eventId, body, existing),
    rooms: (body, existing) => validateRoom(body, existing),
    speakers: (body, existing) => validateSpeaker(body, existing),
    tracks: (body, existing) => validateTrack(body, existing),
  };
  const validate = validators[table];

  if (kind === 'add') {
    const body = { ...op.fields };
    if (body.id === undefined || body.id === null || body.id === '') {
      if (table === 'sessions') body.id = await generateRowId(client, eventId, table, body.title);
      else if (table === 'rooms') body.id = await generateRowId(client, eventId, table, body.name);
      else if (table === 'speakers') body.id = await generateRowId(client, eventId, table, body.name);
      else body.id = await generateRowId(client, eventId, table, body.name);
    } else if (typeof body.id !== 'string' || !ID_RE.test(body.id)) {
      throw new OpError('invalid_id');
    }
    const { rowCount } = await client.query(`select 1 from ${table} where event_id = $1 and id = $2`, [eventId, body.id]);
    if (rowCount) throw new OpError('id_taken');
    const result = await validate(body, null);
    if (!result.ok) throw new OpError(result.code);
    const ordinal = await nextOrdinal(client, eventId, table);
    const fields = { ...result.fields };
    const keys = Object.keys(fields);
    const colsSql = ['event_id', 'id', 'ordinal', ...keys];
    const params = [eventId, body.id, ordinal, ...keys.map((k) => fields[k])];
    const placeholders = colsSql.map((_, i) => `$${i + 1}`);
    await client.query(
      `insert into ${table} (${colsSql.map((k) => `"${k}"`).join(', ')})
       values (${placeholders.join(', ')})`,
      params
    );
    return { entity, id: body.id };
  }

  if (kind === 'update') {
    if (typeof op.id !== 'string' || !ID_RE.test(op.id)) throw new OpError('invalid_id');
    const { rows: [existing] } = await client.query(
      `select * from ${table} where event_id = $1 and id = $2`,
      [eventId, op.id]
    );
    if (!existing) throw new OpError('not_found');
    const result = await validate(op.fields, existing);
    if (!result.ok) throw new OpError(result.code);
    const keys = Object.keys(result.fields);
    if (keys.length) {
      const sets = keys.map((k, i) => `"${k}" = $${i + 3}`);
      await client.query(
        `update ${table} set ${sets.join(', ')} where event_id = $1 and id = $2`,
        [eventId, op.id, ...keys.map((k) => result.fields[k])]
      );
    }
    return { entity, id: op.id };
  }

  // kind === 'delete'
  if (typeof op.id !== 'string' || !ID_RE.test(op.id)) throw new OpError('invalid_id');
  // Clear references first (same reasoning as builder.js deletes).
  if (table === 'rooms') {
    await client.query('update sessions set room = null where event_id = $1 and room = $2', [eventId, op.id]);
  }
  if (table === 'tracks') {
    await client.query('update sessions set track = null where event_id = $1 and track = $2', [eventId, op.id]);
  }
  if (table === 'speakers') {
    await client.query('update sessions set speakers = array_remove(speakers, $2) where event_id = $1', [eventId, op.id]);
  }
  const { rowCount } = await client.query(`delete from ${table} where event_id = $1 and id = $2`, [eventId, op.id]);
  if (!rowCount) throw new OpError('not_found');
  return { entity, id: op.id };
}

// ---- router -------------------------------------------------------------------

export function createEditorRouter(pool) {
  const router = Router();
  // Admin-only, applied PER ROUTE (not router.use): requests for paths this
  // router does not own (e.g. /api/admin/ai/event-draft) must keep falling
  // through to the routers mounted after this one — their role gates are
  // wider (staff may use the admin AI routes, task 10).
  const adminOnly = requireRole('admin');

  // Loads the event for every /events/:slug/... route (404 when unknown).
  router.param('slug', async (req, res, next, slug) => {
    try {
      const { rows } = await pool.query('select id, slug, name, date, status, config from events where slug = $1', [slug]);
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  // ---- templates --------------------------------------------------------------

  router.get('/templates', adminOnly, async (_req, res, next) => {
    try {
      const templates = await loadTemplates();
      res.json(templates.map(({ id, name, description, counts }) => ({ id, name, description, counts })));
    } catch (err) {
      next(err);
    }
  });

  router.post('/events/from-template', adminOnly, async (req, res, next) => {
    try {
      const templateId = typeof req.body?.templateId === 'string' ? req.body.templateId.trim() : '';
      const name = req.body?.name;
      const slug = req.body?.slug;
      const date = req.body?.date;
      const validText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;
      if (!validText(name, 200)) return bad(res, 'invalid_name');
      if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.length > 80) return bad(res, 'invalid_slug');
      if (date !== undefined && date !== null && (typeof date !== 'string' || date.length > 40)) {
        return bad(res, 'invalid_date');
      }

      const templates = await loadTemplates();
      const template = templates.find((t) => t.id === templateId);
      if (!template) return bad(res, 'invalid_template');

      const { rows: [clash] } = await pool.query('select 1 from events where slug = $1', [slug]);
      if (clash) return res.status(409).json({ error: 'slug_taken' });

      // Clone the template (dropping the meta key) and stamp the basics.
      const config = JSON.parse(JSON.stringify(template.raw));
      delete config.template;
      config.event ??= {};
      config.event.name = name.trim();
      if (date !== undefined) config.event.date = date === null ? '' : date;

      // Optional form overrides (tagline, venue, wifi, …) validated with the
      // same validator the basics form uses.
      if (req.body?.overrides && typeof req.body.overrides === 'object' && !Array.isArray(req.body.overrides)) {
        const v = validateBasics(req.body.overrides, config.event);
        if (!v.ok) return bad(res, v.code);
        Object.assign(config.event, v.eventPatch);
        for (const [k, val] of Object.entries(v.eventPatch)) {
          if (val === undefined) delete config.event[k];
        }
        if (v.columnPatch.date !== undefined) config.event.date = v.columnPatch.date;
      }

      const event = await importEventConfig(pool, config, { slug, status: 'draft' });
      notify(slug);
      res.status(201).json({
        event: { id: event.id, slug: event.slug, name: event.name, date: event.date, status: event.status },
        template: template.id,
      });
    } catch (err) {
      next(err);
    }
  });

  // ---- basics / entrance / registration ---------------------------------------

  router.put('/events/:slug/basics', adminOnly, async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const raw = req.event.config ?? {};
      const v = validateBasics(body, raw.event ?? {});
      if (!v.ok) return bad(res, v.code);
      if (!Object.keys(v.eventPatch).length && !Object.keys(v.columnPatch).length) {
        return bad(res, 'invalid_basics');
      }
      await writeConfigPatch(pool, req.event.id, { event: v.eventPatch });
      const sets = ['updated_at = now()'];
      const params = [req.event.id];
      if (v.columnPatch.name !== undefined) {
        sets.push(`name = $${params.length + 1}`);
        params.push(v.columnPatch.name);
      }
      if (v.columnPatch.date !== undefined) {
        sets.push(`date = $${params.length + 1}`);
        params.push(v.columnPatch.date);
      }
      await pool.query(`update events set ${sets.join(', ')} where id = $1`, params);

      const { rows: [updated] } = await pool.query('select config, name, date from events where id = $1', [req.event.id]);
      notify(req.event.slug);
      res.json({ event: updated.config?.event ?? {}, name: updated.name, date: updated.date });
    } catch (err) {
      next(err);
    }
  });

  router.put('/events/:slug/entrance', adminOnly, async (req, res, next) => {
    try {
      const v = validateEntrance(req.body ?? {});
      if (!v.ok) return bad(res, v.code);
      await writeConfigPatch(pool, req.event.id, { entrance: v.fields });
      notify(req.event.slug);
      res.json({ entrance: v.fields });
    } catch (err) {
      next(err);
    }
  });

  router.put('/events/:slug/registration', adminOnly, async (req, res, next) => {
    try {
      const v = validateRegistration(req.body ?? {});
      if (!v.ok) return bad(res, v.code);
      await writeConfigPatch(pool, req.event.id, { registration: v.fields });
      notify(req.event.slug);
      res.json({ registration: v.fields });
    } catch (err) {
      next(err);
    }
  });

  // ---- config announcements ----------------------------------------------------

  router.get('/events/:slug/announcements', adminOnly, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select ordinal, "at", "text" from config_announcements where event_id = $1 order by ordinal',
        [req.event.id]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.post('/events/:slug/announcements', adminOnly, async (req, res, next) => {
    try {
      const v = validateAnnouncement(req.body ?? {}, null);
      if (!v.ok) return bad(res, v.code);
      const ordinal = await nextOrdinal(pool, req.event.id, 'config_announcements');
      const { rows: [row] } = await pool.query(
        'insert into config_announcements (event_id, ordinal, "at", "text") values ($1, $2, $3, $4) returning ordinal, "at", "text"',
        [req.event.id, ordinal, v.fields.at ?? '', v.fields.text ?? '']
      );
      await mirrorConfigArrays(pool, req.event.id);
      notify(req.event.slug);
      res.status(201).json(row);
    } catch (err) {
      next(err);
    }
  });

  router.put('/events/:slug/announcements/:ordinal', adminOnly, async (req, res, next) => {
    try {
      const ordinal = Number(req.params.ordinal);
      if (!Number.isInteger(ordinal) || ordinal < 0) return bad(res, 'invalid_ordinal');
      const { rows: [existing] } = await pool.query(
        'select ordinal, "at", "text" from config_announcements where event_id = $1 and ordinal = $2',
        [req.event.id, ordinal]
      );
      if (!existing) return res.status(404).json({ error: 'not_found' });
      const v = validateAnnouncement(req.body ?? {}, existing);
      if (!v.ok) return bad(res, v.code);
      const { rows: [row] } = await pool.query(
        'update config_announcements set "at" = $3, "text" = $4 where event_id = $1 and ordinal = $2 returning ordinal, "at", "text"',
        [req.event.id, ordinal, v.fields.at ?? existing.at, v.fields.text ?? existing.text]
      );
      await mirrorConfigArrays(pool, req.event.id);
      notify(req.event.slug);
      res.json(row);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/events/:slug/announcements/:ordinal', adminOnly, async (req, res, next) => {
    try {
      const ordinal = Number(req.params.ordinal);
      if (!Number.isInteger(ordinal) || ordinal < 0) return bad(res, 'invalid_ordinal');
      const { rowCount } = await pool.query(
        'delete from config_announcements where event_id = $1 and ordinal = $2',
        [req.event.id, ordinal]
      );
      if (!rowCount) return res.status(404).json({ error: 'not_found' });
      await mirrorConfigArrays(pool, req.event.id);
      notify(req.event.slug);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ---- networking people --------------------------------------------------------

  router.get('/events/:slug/people', adminOnly, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select ordinal, name, "from", role, tags, langs from people where event_id = $1 order by ordinal',
        [req.event.id]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.post('/events/:slug/people', adminOnly, async (req, res, next) => {
    try {
      const v = validatePerson(req.body ?? {}, null);
      if (!v.ok) return bad(res, v.code);
      const ordinal = await nextOrdinal(pool, req.event.id, 'people');
      const { rows: [row] } = await pool.query(
        `insert into people (event_id, ordinal, name, "from", role, tags, langs)
         values ($1, $2, $3, $4, $5, $6, $7) returning ordinal, name, "from", role, tags, langs`,
        [req.event.id, ordinal, v.fields.name ?? '', v.fields.from ?? null, v.fields.role ?? null, v.fields.tags ?? [], v.fields.langs ?? []]
      );
      await mirrorConfigArrays(pool, req.event.id);
      notify(req.event.slug);
      res.status(201).json(row);
    } catch (err) {
      next(err);
    }
  });

  router.put('/events/:slug/people/:ordinal', adminOnly, async (req, res, next) => {
    try {
      const ordinal = Number(req.params.ordinal);
      if (!Number.isInteger(ordinal) || ordinal < 0) return bad(res, 'invalid_ordinal');
      const { rows: [existing] } = await pool.query(
        'select ordinal, name, "from", role, tags, langs from people where event_id = $1 and ordinal = $2',
        [req.event.id, ordinal]
      );
      if (!existing) return res.status(404).json({ error: 'not_found' });
      const v = validatePerson(req.body ?? {}, existing);
      if (!v.ok) return bad(res, v.code);
      const merged = {
        name: v.fields.name ?? existing.name,
        from: 'from' in v.fields ? v.fields.from : existing.from,
        role: 'role' in v.fields ? v.fields.role : existing.role,
        tags: 'tags' in v.fields ? v.fields.tags : existing.tags,
        langs: 'langs' in v.fields ? v.fields.langs : existing.langs,
      };
      const { rows: [row] } = await pool.query(
        `update people set name = $3, "from" = $4, role = $5, tags = $6, langs = $7
          where event_id = $1 and ordinal = $2 returning ordinal, name, "from", role, tags, langs`,
        [req.event.id, ordinal, merged.name, merged.from, merged.role, merged.tags, merged.langs]
      );
      await mirrorConfigArrays(pool, req.event.id);
      notify(req.event.slug);
      res.json(row);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/events/:slug/people/:ordinal', adminOnly, async (req, res, next) => {
    try {
      const ordinal = Number(req.params.ordinal);
      if (!Number.isInteger(ordinal) || ordinal < 0) return bad(res, 'invalid_ordinal');
      const { rowCount } = await pool.query('delete from people where event_id = $1 and ordinal = $2', [req.event.id, ordinal]);
      if (!rowCount) return res.status(404).json({ error: 'not_found' });
      await mirrorConfigArrays(pool, req.event.id);
      notify(req.event.slug);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ---- AI edit assistant (draft -> review -> apply) ------------------------------

  router.post('/ai/edit', adminOnly, async (req, res, next) => {
    try {
      if (!aiConfigured()) return res.status(503).json({ error: 'ai_unavailable' });
      const eventSlug = str(req.body?.eventSlug, 120);
      const instruction = str(req.body?.instruction, 2000);
      if (!eventSlug || !instruction) return bad(res, 'invalid_request');
      const { rows: [event] } = await pool.query(
        'select id, slug, name, date, status, config from events where slug = $1 limit 1',
        [eventSlug]
      );
      if (!event) return res.status(404).json({ error: 'not_found' });

      const context = await eventEditContext(pool, event);
      await checkLimit(pool, { userId: req.user.id });
      const parsed = await chatJson({
        messages: [
          { role: 'system', content: editSystemPrompt() },
          { role: 'user', content: JSON.stringify({ instruction, event: context }) },
        ],
        meter: { pool, eventId: event.id, userId: req.user.id, feature: 'editor_ai_edit' },
      });

      const summary = typeof parsed?.summary === 'string' ? parsed.summary.trim().slice(0, 1000) : '';
      const ops = normalizeOps(parsed?.ops);
      if (ops === null) return res.status(502).json({ error: 'ai_bad_response' });
      res.json({ summary, ops, eventSlug: event.slug });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ai/edit/apply', adminOnly, async (req, res, next) => {
    try {
      const eventSlug = str(req.body?.eventSlug, 120);
      if (!eventSlug) return bad(res, 'invalid_request');
      const ops = normalizeOps(req.body?.ops);
      if (ops === null) return bad(res, 'invalid_ops');
      const { rows: [event] } = await pool.query(
        'select id, slug, name, date, status, config from events where slug = $1 limit 1',
        [eventSlug]
      );
      if (!event) return res.status(404).json({ error: 'not_found' });

      const client = await pool.connect();
      const applied = [];
      const failed = [];
      try {
        await client.query('begin');
        for (const [index, op] of ops.entries()) {
          try {
            const result = await applyOp(client, event.id, op);
            applied.push({ index, ...result });
          } catch (err) {
            if (err instanceof OpError) failed.push({ index, error: err.code, op });
            else throw err;
          }
        }
        if (applied.length) {
          await mirrorConfigArrays(client, event.id);
        }
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
      if (applied.length) notify(event.slug);
      res.json({ applied, failed });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ai/draft-event', adminOnly, async (req, res, next) => {
    try {
      if (!aiConfigured()) return res.status(503).json({ error: 'ai_unavailable' });
      const description = str(req.body?.description, 2000);
      if (!description) return bad(res, 'invalid_request');
      const templates = await loadTemplates();
      if (!templates.length) return bad(res, 'invalid_template');

      await checkLimit(pool, { userId: req.user.id });
      const parsed = await chatJson({
        messages: [
          { role: 'system', content: draftEventSystemPrompt(templates.map((t) => t.id)) },
          { role: 'user', content: description },
        ],
        meter: { pool, eventId: null, userId: req.user.id, feature: 'editor_draft_event' },
      });

      const templateId = typeof parsed?.templateId === 'string' ? parsed.templateId.trim() : '';
      const template = templates.find((t) => t.id === templateId);
      if (!template) return res.status(502).json({ error: 'ai_bad_response' });
      const ev = parsed?.event && typeof parsed.event === 'object' ? parsed.event : {};
      const name = str(ev.name, 200);
      if (!name) return res.status(502).json({ error: 'ai_bad_response' });
      const slug = typeof ev.slug === 'string' && SLUG_RE.test(ev.slug.trim()) && ev.slug.trim().length <= 80
        ? ev.slug.trim()
        : name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || `event-${randomUUID().slice(0, 8)}`;
      const date = typeof ev.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ev.date.trim()) ? ev.date.trim() : '';
      const draft = {
        templateId: template.id,
        templateName: template.name,
        summary: typeof parsed?.summary === 'string' ? parsed.summary.trim().slice(0, 1000) : '',
        event: {
          name,
          slug,
          date,
          tagline: str(ev.tagline, 200) ?? '',
          venueName: str(ev.venueName, 200) ?? '',
          venueAddress: str(ev.venueAddress, 200) ?? '',
          attendees: Number.isInteger(Number(ev.attendees)) && Number(ev.attendees) >= 0 ? Number(ev.attendees) : null,
        },
      };
      res.json({ draft });
    } catch (err) {
      next(err);
    }
  });

  router.use(handleEditorAiError);
  return router;
}
