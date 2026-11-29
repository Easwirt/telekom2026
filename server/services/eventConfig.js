// Event config import/export (task 02). `importEventConfig` writes the raw
// config into events.config jsonb and normalizes rooms, speakers, sessions,
// announcements and people into their tables; `getEventConfig` rebuilds the
// EVENT_CONFIG-shaped object from those tables (jsonb supplies `entrance` and
// extra event fields), so the relational schema alone round-trips event.js.
import { randomUUID } from 'node:crypto';

// Serializes concurrent imports/seeds so "events is empty" checks stay atomic.
const EVENT_WRITE_LOCK_ID = 728_911_003;

function compact(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

function slugify(name) {
  const slug = String(name)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `event-${randomUUID().slice(0, 8)}`;
}

function requireItemId(kind, item, index) {
  if (!item || typeof item !== 'object') throw new TypeError(`${kind}[${index}] must be an object`);
  if (item.id === undefined || item.id === null || item.id === '') {
    throw new TypeError(`${kind}[${index}].id is required (stable text id, e.g. "b1")`);
  }
  return String(item.id);
}

// Session access levels (task 13) and the accepted capacity shapes.
export const ACCESS_VALUES = ['open', 'optional', 'invite'];

function capacityOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

async function importEventConfigTx(client, config, { slug, status = 'draft' } = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('config must be an object shaped like window.EVENT_CONFIG');
  }
  const name = config.event?.name;
  if (!name) throw new TypeError('config.event.name is required');
  const eventSlug = slug ?? slugify(name);

  // Replace semantics: re-importing a slug swaps the whole event (children cascade).
  await client.query('delete from events where slug = $1', [eventSlug]);
  const { rows: [eventRow] } = await client.query(
    `insert into events (slug, name, date, status, config)
     values ($1, $2, $3, $4, $5)
     returning id, slug, name, date, status`,
    [eventSlug, name, config.event?.date ?? '', status, config]
  );
  const eventId = eventRow.id;

  const rooms = Array.isArray(config.rooms) ? config.rooms : [];
  for (const [ordinal, room] of rooms.entries()) {
    await client.query(
      `insert into rooms (event_id, id, ordinal, name, building, floor, capacity, x, y, w, h)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        eventId,
        requireItemId('rooms', room, ordinal),
        ordinal,
        room.name ?? '',
        room.building ?? null,
        room.floor ?? null,
        room.capacity ?? 0,
        room.x ?? 0,
        room.y ?? 0,
        room.w ?? 0,
        room.h ?? 0,
      ]
    );
  }

  const speakers = Array.isArray(config.speakers) ? config.speakers : [];
  for (const [ordinal, speaker] of speakers.entries()) {
    await client.query(
      `insert into speakers (event_id, id, ordinal, name, role, bio, lang, photo_url, links)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        eventId,
        requireItemId('speakers', speaker, ordinal),
        ordinal,
        speaker.name ?? '',
        speaker.role ?? null,
        speaker.bio ?? null,
        speaker.lang ?? 'en',
        speaker.photo_url ?? null,
        JSON.stringify(Array.isArray(speaker.links) ? speaker.links : []),
      ]
    );
  }

  const tracks = Array.isArray(config.tracks) ? config.tracks : [];
  for (const [ordinal, track] of tracks.entries()) {
    await client.query(
      `insert into tracks (event_id, id, ordinal, name, color)
       values ($1, $2, $3, $4, $5)`,
      [
        eventId,
        requireItemId('tracks', track, ordinal),
        ordinal,
        track.name ?? '',
        track.color ?? null,
      ]
    );
  }

  const sessions = Array.isArray(config.sessions) ? config.sessions : [];
  const trackIds = new Set(tracks.map((t) => String(t.id)));
  for (const [ordinal, session] of sessions.entries()) {
    const track = session.track == null || session.track === '' ? null : String(session.track);
    if (track && !trackIds.has(track)) {
      throw new TypeError(`sessions[${ordinal}].track "${track}" does not match any tracks[].id`);
    }
    await client.query(
      `insert into sessions (event_id, id, ordinal, title, "start", "end", room, speakers, tags, "desc", track, capacity, access)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        eventId,
        requireItemId('sessions', session, ordinal),
        ordinal,
        session.title ?? '',
        session.start ?? '',
        session.end ?? '',
        session.room ?? null,
        Array.isArray(session.speakers) ? session.speakers : [],
        Array.isArray(session.tags) ? session.tags : [],
        session.desc ?? null,
        track,
        capacityOrNull(session.capacity),
        ACCESS_VALUES.includes(session.access) ? session.access : 'open',
      ]
    );
  }

  const announcements = Array.isArray(config.announcements) ? config.announcements : [];
  for (const [ordinal, announcement] of announcements.entries()) {
    await client.query(
      `insert into config_announcements (event_id, ordinal, "at", "text") values ($1, $2, $3, $4)`,
      [eventId, ordinal, announcement.at ?? '', announcement.text ?? '']
    );
  }

  const people = Array.isArray(config.people) ? config.people : [];
  for (const [ordinal, person] of people.entries()) {
    await client.query(
      `insert into people (event_id, ordinal, name, "from", role, tags, langs)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        eventId,
        ordinal,
        person.name ?? '',
        person.from ?? null,
        person.role ?? null,
        Array.isArray(person.tags) ? person.tags : [],
        Array.isArray(person.langs) ? person.langs : [],
      ]
    );
  }

  return eventRow;
}

export async function importEventConfig(pool, config, options = {}) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock($1)', [EVENT_WRITE_LOCK_ID]);
    const event = await importEventConfigTx(client, config, options);
    await client.query('commit');
    return event;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

export async function getEventConfig(pool, slugOrId) {
  const { rows: [eventRow] } = await pool.query(
    'select * from events where slug = $1 or id::text = $1 limit 1',
    [String(slugOrId)]
  );
  if (!eventRow) return null;

  const [rooms, speakers, sessions, announcements, people, tracks] = await Promise.all([
    pool.query('select * from rooms where event_id = $1 order by ordinal', [eventRow.id]),
    pool.query('select * from speakers where event_id = $1 order by ordinal', [eventRow.id]),
    pool.query('select * from sessions where event_id = $1 order by ordinal', [eventRow.id]),
    pool.query('select * from config_announcements where event_id = $1 order by ordinal', [eventRow.id]),
    pool.query('select * from people where event_id = $1 order by ordinal', [eventRow.id]),
    pool.query('select * from tracks where event_id = $1 order by ordinal', [eventRow.id]),
  ]);
  const raw = eventRow.config ?? {};
  // Session extras that live only in the config jsonb (task 18): per-session
  // signup access/capacity. The sessions table keeps schedule data only.
  const rawSessions = new Map(
    (Array.isArray(raw.sessions) ? raw.sessions : []).map((s) => [String(s?.id), s ?? {}])
  );

  // Task 13 contract: track/capacity/access/photo_url/links are OPTIONAL when
  // read — defaults (no track, open access, empty links) and an empty tracks
  // table are omitted, so a fresh event.js import still round-trips 1:1.
  const out = compact({
    event: compact({ ...(raw.event ?? {}), name: eventRow.name, date: eventRow.date }),
    rooms: rooms.rows.map((r) =>
      compact({ id: r.id, name: r.name, building: r.building, floor: r.floor, capacity: r.capacity, x: r.x, y: r.y, w: r.w, h: r.h })
    ),
    entrance: raw.entrance,
    speakers: speakers.rows.map((s) =>
      compact({
        id: s.id, name: s.name, role: s.role, bio: s.bio, lang: s.lang, photo_url: s.photo_url,
        ...(Array.isArray(s.links) && s.links.length ? { links: s.links } : {}),
      })
    ),
    sessions: sessions.rows.map((s) =>
      compact({
        id: s.id, title: s.title, start: s.start, end: s.end, room: s.room, speakers: s.speakers, tags: s.tags, desc: s.desc,
        track: s.track,
        // Task 13 columns win; task 18 config-only extras are the fallback.
        capacity: s.capacity ?? rawSessions.get(String(s.id))?.capacity,
        ...((s.access && s.access !== 'open') ? { access: s.access }
          : rawSessions.get(String(s.id))?.access ? { access: rawSessions.get(String(s.id)).access } : {}),
      })
    ),
    // Signup requirements (task 18) are config-only: stored in events.config
    // jsonb on import and replayed here, so export round-trips event.js.
    registration: raw.registration,
    announcements: announcements.rows.map((a) => compact({ at: a.at, text: a.text })),
    people: people.rows.map((p) =>
      compact({ name: p.name, from: p.from, role: p.role, tags: p.tags, langs: p.langs })
    ),
  });
  if (tracks.rows.length) {
    out.tracks = tracks.rows.map((t) => compact({ id: t.id, name: t.name, color: t.color }));
  }
  return out;
}

export async function listPublishedEvents(pool) {
  const { rows } = await pool.query(
    `select id, slug, name, date from events where status = 'published' order by created_at, id`
  );
  return rows;
}
