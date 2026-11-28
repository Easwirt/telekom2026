// Reminder sweep (task 16): an in-process interval job (no queue — this is a
// labelled PoC mock) that turns bookmarks into `reminder` notifications
// ~10 minutes before their session starts.
//
// Bookmarks live in `agenda_items` (task 13's smart agenda). That table does
// not exist until task 13 merges, so the sweep no-ops while it is missing;
// once present, it is read in two passes:
//   1. rows that carry their own timestamp column (starts_at/start_at/
//      start_time/start), or
//   2. rows referencing sessions — the time is then derived from
//      sessions."start" (text, e.g. "09:00") + events.date.
// Anything unexpected is skipped with a console warning, never a crash.
import { notifyUsers } from './notify.js';

const OWN_TIME_COLUMNS = ['starts_at', 'start_at', 'start_time', 'start'];
const USER_COLUMNS = ['user_id', 'attendee_id', 'owner_id'];
const SESSION_COLUMNS = ['session_id', 'session', 'item_id'];

export const REMINDER_LEAD_MINUTES = 10;
export const REMINDER_INTERVAL_MS = 60_000;

async function tableExists(pool, name) {
  const { rows } = await pool.query('select to_regclass($1) as reg', [`public.${name}`]);
  return Boolean(rows[0]?.reg);
}

// Best-effort detection of the bookmark table's shape; returns null when the
// expected columns are absent.
async function detectShape(pool) {
  const { rows } = await pool.query(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'agenda_items'`
  );
  const names = new Set(rows.map((r) => r.column_name));
  const userCol = USER_COLUMNS.find((c) => names.has(c));
  const sessionCol = SESSION_COLUMNS.find((c) => names.has(c));
  const ownTimeCol = OWN_TIME_COLUMNS.find((c) => names.has(c));
  if (!userCol || !(sessionCol || names.has('title'))) return null;
  return { userCol, sessionCol: sessionCol ?? null, ownTimeCol: ownTimeCol ?? null };
}

// Returns [{ user_id, event_id, session_id, title, starts_at }] for bookmarks
// starting inside the window, or null when the table/shape is unusable.
export async function loadDueBookmarks(pool, windowStart, windowEnd) {
  if (!(await tableExists(pool, 'agenda_items'))) return null;
  const shape = await detectShape(pool);
  if (!shape) return null;
  const { userCol, sessionCol, ownTimeCol } = shape;

  // Pass 1: the table carries its own timestamps.
  if (ownTimeCol) {
    try {
      const { rows } = await pool.query(
        `select ${userCol}::text as user_id, event_id::text as event_id,
                ${sessionCol ? `${sessionCol} as session_id` : "'' as session_id"},
                coalesce(title, '') as title,
                ${ownTimeCol} as starts_at
           from agenda_items
          where ${ownTimeCol} >= $1 and ${ownTimeCol} < $2`,
        [windowStart, windowEnd]
      );
      return rows;
    } catch {
      // column types unusable — fall through to the sessions join
    }
  }

  // Pass 2: derive times from sessions."start" (text) + events.date.
  if (!sessionCol) return null;
  try {
    const { rows } = await pool.query(
      `select ai.${userCol}::text as user_id, ai.event_id::text as event_id,
              ai.${sessionCol} as session_id,
              coalesce(nullif(s.title, ''), ai.${sessionCol}) as title,
              (e.date || 'T' || s.start || ':00')::timestamptz as starts_at
         from agenda_items ai
         join sessions s on s.event_id = ai.event_id and s.id = ai.${sessionCol}
         join events e on e.id = ai.event_id
        where (e.date || 'T' || s.start || ':00')::timestamptz >= $1
          and (e.date || 'T' || s.start || ':00')::timestamptz < $2`,
      [windowStart, windowEnd]
    );
    return rows;
  } catch (err) {
    console.warn('[evvy] reminder sweep could not read agenda_items:', err.message);
    return null;
  }
}

// One sweep pass. Returns a small report ({checked, sent, skipped}) — safe to
// call manually (tests) or from the interval below.
export async function runReminderSweep(pool, { now = new Date(), leadMinutes = REMINDER_LEAD_MINUTES } = {}) {
  const windowStart = now;
  const windowEnd = new Date(now.getTime() + leadMinutes * 60_000);
  const bookmarks = await loadDueBookmarks(pool, windowStart, windowEnd);
  if (bookmarks == null) return { skipped: true, sent: 0, checked: 0 };

  let sent = 0;
  for (const b of bookmarks) {
    const { rows: [event] } = await pool.query('select slug from events where id::text = $1', [b.event_id]);
    if (!event) continue;
    const minutes = Math.max(1, Math.round((new Date(b.starts_at).getTime() - now.getTime()) / 60_000));
    const created = await notifyUsers(
      pool,
      b.event_id,
      [b.user_id],
      {
        kind: 'reminder',
        title: b.title || 'Your session starts soon',
        body: `Starts in ~${minutes} min`,
        link: event ? `/index.html?event=${encodeURIComponent(event.slug)}&session=${encodeURIComponent(b.session_id ?? '')}` : null,
        dedupe: true,
      }
    );
    sent += created.length;
  }
  return { skipped: false, sent, checked: bookmarks.length };
}

// Starts the in-process reminder job; returns a stop function. The timer is
// unref'd so it never keeps the process (or a test run) alive.
export function startReminders(pool, { intervalMs = REMINDER_INTERVAL_MS, leadMinutes = REMINDER_LEAD_MINUTES } = {}) {
  const tick = () =>
    runReminderSweep(pool, { leadMinutes }).catch((err) =>
      console.error('[evvy] reminder sweep failed:', err.message)
    );
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
