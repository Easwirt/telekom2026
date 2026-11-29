// Notification core (task 16): quiet-by-default fan-out with per-user
// preferences, the notifyUsers contract other tasks (22, 23) import, and
// schedule diffing for the schedule-changed hook.
//
// Delivery rules (kind -> user_prefs column):
//   ops      -> always delivered (no toggle)
//   schedule -> notify_schedule (default true)
//   workshop -> notify_workshops (default true)
//   reminder -> notify_reminders (default false)
//   general  -> notify_general (default false)
// Every created row is also pushed to the recipient's per-user WS room
// ("user:<id>") as {type:'notification'}.
import { broadcast } from '../ws.js';

export const NOTIFICATION_KINDS = ['schedule', 'reminder', 'workshop', 'general', 'ops'];
export const AUDIENCES = ['all', 'staff', 'speakers', 'registered', 'checked_in'];

// Quiet by default: everything nonessential is OFF, essentials ON.
export const DEFAULT_PREFS = Object.freeze({
  notify_schedule: true,
  notify_reminders: false,
  notify_workshops: true,
  notify_general: false,
  profile_visible: false,
});
export const PREF_KEYS = Object.keys(DEFAULT_PREFS);

const KIND_COLUMN = {
  // [prefs column, default when the user has no row yet] — mirrors DEFAULT_PREFS
  schedule: ['notify_schedule', true],
  reminder: ['notify_reminders', false],
  workshop: ['notify_workshops', true],
  general: ['notify_general', false],
  ops: null, // no user preference may silence ops traffic
};

// Reads a user's prefs, falling back to the defaults when no row exists
// yet. Accepts a pool or a transaction client (both expose .query).
export async function getPrefs(db, userId) {
  const { rows } = await db.query(
    `select notify_schedule, notify_reminders, notify_workshops, notify_general, profile_visible
       from user_prefs
      where user_id = $1`,
    [userId]
  );
  return rows[0] ?? { ...DEFAULT_PREFS };
}

// Creates the prefs row if missing (upsert) and returns the stored values.
export async function ensurePrefs(db, userId) {
  const { rows } = await db.query(
    `insert into user_prefs (user_id) values ($1)
      on conflict (user_id) do nothing
     returning notify_schedule, notify_reminders, notify_workshops, notify_general, profile_visible`,
    [userId]
  );
  if (rows[0]) return rows[0];
  return getPrefs(db, userId);
}

// Applies a partial patch of boolean prefs; caller validates types.
export async function setPrefs(db, userId, patch) {
  await ensurePrefs(db, userId);
  const keys = PREF_KEYS.filter((k) => patch?.[k] !== undefined);
  if (keys.length === 0) return getPrefs(db, userId);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  const { rows } = await db.query(
    `update user_prefs set ${sets} where user_id = $1
      returning notify_schedule, notify_reminders, notify_workshops, notify_general, profile_visible`,
    [userId, ...keys.map((k) => patch[k])]
  );
  return rows[0];
}

// Turns targets into user ids. Accepted shapes:
//   - string[] of user ids
//   - { sql, params } — a query whose rows carry the user id in `id` or
//     `user_id` (e.g. { sql: 'select user_id as id from registrations where event_id = $1', params: [eventId] })
async function resolveTargets(db, targets) {
  if (Array.isArray(targets)) {
    if (targets.length === 0) return [];
    const { rows } = await db.query(
      `select id::text as id from users where id = any($1::uuid[])`,
      [targets]
    );
    return rows.map((r) => r.id);
  }
  if (targets && typeof targets === 'object' && typeof targets.sql === 'string') {
    const { rows } = await db.query(targets.sql, targets.params ?? []);
    return rows
      .map((r) => String(r.id ?? r.user_id ?? ''))
      .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
  }
  throw new TypeError('targets must be an array of user ids or { sql, params }');
}

// Fan-out: creates one notification per recipient that has the given kind
// enabled, pushes each over WS, and returns the inserted rows.
//   notifyUsers(pool, eventId, userIdsOrQuery, { kind, title, body, link, dedupe })
// dedupe: skip recipients that already have a notification with the same
// (user, event, kind, link) — used by the reminder sweep.
export async function notifyUsers(db, eventId, targets, { kind, title, body = '', link = null, dedupe = false } = {}) {
  if (!NOTIFICATION_KINDS.includes(kind)) {
    throw new TypeError(`kind must be one of ${NOTIFICATION_KINDS.join(', ')}`);
  }
  if (typeof title !== 'string' || title.trim() === '' || title.length > 200) {
    throw new TypeError('title must be a non-empty string of at most 200 chars');
  }

  const ids = await resolveTargets(db, targets);
  if (ids.length === 0) return [];

  const columnDef = KIND_COLUMN[kind];
  // $1 ids, $2 kind, $3 title, $4 body, $5 link, $6 event id.
  const dedupeFilter = dedupe
    ? `and not exists (
         select 1 from notifications n
          where n.user_id = u.id and n.event_id = $6::uuid and n.kind = $2
            and coalesce(n.link, '') = coalesce($5, '')
       )`
    : '';
  const prefFilter = columnDef ? `and coalesce(p.${columnDef[0]}, ${columnDef[1]}) = true` : '';
  const sql = `
    insert into notifications (user_id, event_id, kind, title, body, link)
    select u.id, $6::uuid, $2, $3, $4, $5
      from users u
      ${columnDef ? 'left join user_prefs p on p.user_id = u.id' : ''}
     where u.id::text = any($1) ${prefFilter} ${dedupeFilter}
     returning id, user_id::text as user_id, event_id::text as event_id, kind, title, body, link, created_at, read_at`;

  const { rows } = await db.query(sql, [ids, kind, title, body, link ?? null, eventId]);
  for (const row of rows) {
    broadcast(`user:${row.user_id}`, 'notification', { notification: row });
  }
  return rows;
}

// Schedule-change detection: compares two EVENT_CONFIG-shaped objects and
// returns a list of human-readable changes (added / removed / time / room /
// renamed). Sessions are matched by their stable text id.
export function diffSchedule(oldConfig = {}, newConfig = {}) {
  const oldSessions = Array.isArray(oldConfig?.sessions) ? oldConfig.sessions : [];
  const newSessions = Array.isArray(newConfig?.sessions) ? newConfig.sessions : [];
  const oldById = new Map(oldSessions.map((s) => [String(s?.id), s]));
  const newById = new Map(newSessions.map((s) => [String(s?.id), s]));

  const changes = [];
  for (const session of newSessions) {
    const id = String(session?.id ?? '');
    if (!id || !newById.has(id)) continue;
    const prev = oldById.get(id);
    if (!prev) {
      changes.push({ type: 'added', session_id: id, title: session.title ?? id });
      continue;
    }
    if ((prev.start ?? '') !== (session.start ?? '') || (prev.end ?? '') !== (session.end ?? '')) {
      changes.push({
        type: 'time',
        session_id: id,
        title: session.title ?? id,
        from: `${prev.start ?? ''}–${prev.end ?? ''}`,
        to: `${session.start ?? ''}–${session.end ?? ''}`,
      });
    }
    if ((prev.room ?? null) !== (session.room ?? null)) {
      changes.push({ type: 'room', session_id: id, title: session.title ?? id, from: prev.room ?? null, to: session.room ?? null });
    }
    if ((prev.title ?? '') !== (session.title ?? '')) {
      changes.push({ type: 'renamed', session_id: id, from: prev.title ?? '', to: session.title ?? '' });
    }
  }
  for (const session of oldSessions) {
    const id = String(session?.id ?? '');
    if (id && !newById.has(id)) {
      changes.push({ type: 'removed', session_id: id, title: session.title ?? id });
    }
  }
  return changes;
}

// Compact human summary for notification bodies (max ~2 changes inline).
export function summarizeChanges(changes, max = 2) {
  const parts = changes.slice(0, max).map((c) => {
    if (c.type === 'added') return `${c.title} added`;
    if (c.type === 'removed') return `${c.title} removed`;
    if (c.type === 'time') return `${c.title} moved ${c.from} → ${c.to}`;
    if (c.type === 'room') return `${c.title} moved to ${c.to ?? 'another room'}`;
    if (c.type === 'renamed') return `${c.from} → ${c.to}`;
    return c.title;
  });
  const extra = changes.length - parts.length;
  let text = parts.join(', ');
  if (extra > 0) text += ` (+${extra} more)`;
  return text;
}
