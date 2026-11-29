// Trip planner routes (task 29): the AI trip agent endpoint, saved trips
// (latest / edit checklist+notes / delete), a live view of the agent's tool
// steps while planning, .ics export, admin stats (aggregated, no personal
// data) and the origin autocomplete proxy over Nominatim. All routes are
// signed-in only; planning and geocoding are rate-limited per user.
import { Router } from 'express';
import { requireAuth, requireRole } from '../auth.js';
import { planTrip, ARRIVALS, MODES } from '../services/trip-agent.js';
import { searchPlaces } from '../services/geo.js';

const ORIGIN_MAX = 200;
const NOTES_MAX = 2000;
const PLAN_RATE_MAX = 5;
const SEARCH_RATE_MAX = 30;
const RATE_WINDOW_MS = 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// In-memory sliding window (same approach as the auth router): enough for a
// single-node PoC and honest under load — it errs on the strict side.
const rateBuckets = new Map(); // key -> [timestamps]
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const recent = (rateBuckets.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  rateBuckets.set(key, recent);
  if (rateBuckets.size > 20_000) {
    for (const [k, list] of rateBuckets) {
      if (!list.some((t) => now - t < windowMs)) rateBuckets.delete(k);
    }
  }
  return recent.length <= max;
}

// Live agent steps for the wizard's progress list (one run per user, pruned).
const runs = new Map(); // userId -> { running, steps, started_at }
function pruneRuns() {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [id, run] of runs) {
    if (!run.running && new Date(run.started_at).getTime() < cutoff) runs.delete(id);
  }
}

function validStamp(value) {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(String(value ?? ''));
}

// Response shape: the trip row with the plan fields spread to the top level
// (summary/legs/checklist are directly on the JSON, as the UI expects).
function tripJson(row) {
  const plan = row.plan ?? {};
  return {
    id: row.id,
    input: row.input ?? {},
    created_at: row.created_at,
    updated_at: row.updated_at,
    plan,
    summary: plan.summary ?? '',
    legs: Array.isArray(plan.legs) ? plan.legs : [],
    weather: plan.weather ?? null,
    stay: Array.isArray(plan.stay) ? plan.stay : [],
    food: Array.isArray(plan.food) ? plan.food : [],
    checklist: Array.isArray(plan.checklist) ? plan.checklist : [],
    warnings: Array.isArray(plan.warnings) ? plan.warnings : [],
    sources: Array.isArray(plan.sources) ? plan.sources : [],
    notes: plan.notes ?? '',
    generated_by: plan.generated_by ?? 'fallback',
  };
}

// ---- .ics -----------------------------------------------------------------

function icsEscape(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function icsStamp(datetime) {
  // 'YYYY-MM-DDTHH:MM' (floating local time) -> 'YYYYMMDDTHHMMSS'
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(datetime ?? ''));
  if (!m) return null;
  return `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}00`;
}

function icsEvent({ uid, start, end, summary, location, description }) {
  const dtStart = icsStamp(start);
  if (!dtStart) return null;
  const lines = [
    'BEGIN:VEVENT',
    `UID:${icsEscape(uid)}`,
    `DTSTART:${dtStart}`,
  ];
  const dtEnd = icsStamp(end);
  if (dtEnd) lines.push(`DTEND:${dtEnd}`);
  lines.push(`SUMMARY:${icsEscape(summary)}`);
  if (location) lines.push(`LOCATION:${icsEscape(location)}`);
  if (description) lines.push(`DESCRIPTION:${icsEscape(description).slice(0, 400)}`);
  lines.push('END:VEVENT');
  return lines;
}

function buildTripICS(trip, event, venue) {
  const plan = trip.plan ?? {};
  const eventDate = event.date || String(trip.input?.date ?? '');
  const firstStart = `${eventDate}T${plan.first_start ?? '09:00'}`;
  const lastEnd = `${eventDate}T${plan.last_end ?? '18:00'}`;
  const vevents = [];

  for (const [i, leg] of (plan.legs ?? []).entries()) {
    const v = icsEvent({
      uid: `${trip.id}-leg${i + 1}@${event.slug}.evvy`,
      start: leg.depart,
      end: leg.arrive || leg.depart,
      summary: `Trip (${leg.mode}): ${leg.from} → ${leg.to}`,
      location: leg.from,
      description: [leg.note, leg.estimated ? 'estimated' : ''].filter(Boolean).join(' — '),
    });
    if (v) vevents.push(v);
  }

  const main = icsEvent({
    uid: `${trip.id}-event@${event.slug}.evvy`,
    start: firstStart,
    end: lastEnd,
    summary: event.name,
    location: venue?.address || venue?.name || '',
    description: plan.summary ?? '',
  });
  if (main) vevents.unshift(main);

  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Evvy//Trip planner//EN', 'CALSCALE:GREGORIAN']
    .concat(...vevents, ['END:VCALENDAR'])
    .join('\r\n')
    .concat('\r\n');
}

export function createTripRouter(pool) {
  const router = Router();

  const loadEvent = async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select id, slug, name, date, config from events where slug = $1 limit 1',
        [req.params.slug]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  };

  router.use('/:slug/geo/search', requireAuth, loadEvent);
  router.use('/:slug/trip', requireAuth, loadEvent);

  // ---- origin autocomplete proxy (Nominatim behind the server) -------------
  router.get('/:slug/geo/search', async (req, res, next) => {
    const q = String(req.query.q ?? '').trim().slice(0, 200);
    if (!q) return res.status(400).json({ error: 'bad_request' });
    if (!rateLimit(`search:${req.user.id}`, SEARCH_RATE_MAX, RATE_WINDOW_MS)) {
      return res.status(429).json({ error: 'rate_limited' });
    }
    try {
      const r = await searchPlaces(pool, q, 5);
      res.json({ ok: r.ok, results: r.ok ? r.results : [] });
    } catch (err) {
      next(err);
    }
  });

  // ---- plan my trip ----------------------------------------------------------
  router.post('/:slug/trip/plan', async (req, res, next) => {
    const body = req.body ?? {};
    const origin = String(body.origin ?? '').trim().slice(0, ORIGIN_MAX);
    if (!origin) return res.status(400).json({ error: 'invalid_origin' });
    const arrival = body.arrival ?? 'same_day';
    if (!ARRIVALS.includes(arrival)) return res.status(400).json({ error: 'invalid_arrival' });
    const mode = body.mode ?? 'car';
    if (!MODES.includes(mode)) return res.status(400).json({ error: 'invalid_mode' });
    const departAfter = body.departAfter == null ? null : String(body.departAfter);
    if (departAfter != null && !validStamp(departAfter)) {
      return res.status(400).json({ error: 'invalid_depart_after' });
    }
    const lang = body.lang ?? req.user.lang ?? 'en';
    if (!['en', 'sk', 'de'].includes(lang)) return res.status(400).json({ error: 'invalid_lang' });
    if (!rateLimit(`plan:${req.user.id}`, PLAN_RATE_MAX, RATE_WINDOW_MS)) {
      return res.status(429).json({ error: 'rate_limited' });
    }

    const input = { origin, arrival, mode, departAfter, lang };
    const run = { running: true, steps: [], started_at: new Date().toISOString() };
    runs.set(req.user.id, run);
    pruneRuns();

    try {
      const { plan } = await planTrip({
        pool,
        user: req.user,
        event: req.event,
        input,
        onStep: (stepInfo) => {
          if (run.steps.length < 40) run.steps.push(stepInfo);
        },
      });
      const { rows } = await pool.query(
        `insert into trips (event_id, user_id, input, plan)
         values ($1, $2, $3, $4)
         returning id, input, plan, created_at, updated_at`,
        [req.event.id, req.user.id, JSON.stringify(input), JSON.stringify(plan)]
      );
      run.running = false;
      res.status(201).json(tripJson(rows[0]));
    } catch (err) {
      run.running = false;
      next(err);
    }
  });

  // ---- live agent steps for the progress list --------------------------------
  router.get('/:slug/trip/steps', (req, res) => {
    const run = runs.get(req.user.id);
    res.json({ running: run?.running ?? false, steps: run?.steps ?? [] });
  });

  // ---- my latest trip ----------------------------------------------------------
  router.get('/:slug/trip', async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select id, input, plan, created_at, updated_at
           from trips
          where user_id = $1 and event_id = $2
          order by created_at desc
          limit 1`,
        [req.user.id, req.event.id]
      );
      if (!rows[0]) return res.json(null);
      res.json(tripJson(rows[0]));
    } catch (err) {
      next(err);
    }
  });

  // ---- admin stats: aggregate counts only, never personal data ----------------
  router.get('/:slug/trip/stats', requireRole('admin'), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select coalesce(input->>'origin', '') as origin, count(*)::int as count
           from trips
          where event_id = $1
          group by coalesce(input->>'origin', '')`,
        [req.event.id]
      );
      // Origins reduced to city-level: only the text before the first comma.
      const cities = new Map();
      for (const row of rows) {
        const city = String(row.origin).split(',')[0].trim().slice(0, 80) || 'unknown';
        cities.set(city, (cities.get(city) ?? 0) + row.count);
      }
      const origins = [...cities.entries()]
        .map(([city, count]) => ({ city, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 20);
      res.json({ plans: rows.reduce((sum, r) => sum + r.count, 0), origins });
    } catch (err) {
      next(err);
    }
  });

  // ---- .ics export --------------------------------------------------------------
  router.get('/:slug/trip/:id.ics', async (req, res, next) => {
    try {
      if (!UUID_RE.test(String(req.params.id ?? ''))) return res.status(404).json({ error: 'not_found' });
      const { rows } = await pool.query(
        `select id, input, plan, created_at, updated_at
           from trips
          where id = $1 and user_id = $2 and event_id = $3`,
        [req.params.id, req.user.id, req.event.id]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      const plan = rows[0].plan ?? {};
      // Event start/end times for the main VEVENT come from the event program.
      const { rows: times } = await pool.query(
        `select min("start") as first_start, max("end") as last_end from sessions where event_id = $1`,
        [req.event.id]
      );
      plan.first_start = plan.first_start ?? times[0]?.first_start ?? '09:00';
      plan.last_end = times[0]?.last_end ?? '18:00';
      const venue = req.event.config?.event?.venue;
      const venueOut = venue && typeof venue === 'object' ? venue : { address: typeof venue === 'string' ? venue : '' };
      const ics = buildTripICS(rows[0], req.event, venueOut);
      res.set('content-type', 'text/calendar; charset=utf-8');
      res.set('content-disposition', `attachment; filename="trip-${rows[0].id}.ics"`);
      res.send(ics);
    } catch (err) {
      next(err);
    }
  });

  // ---- edit checklist / notes ------------------------------------------------------
  router.put('/:slug/trip/:id', async (req, res, next) => {
    try {
      if (!UUID_RE.test(String(req.params.id ?? ''))) return res.status(404).json({ error: 'not_found' });
      const { rows } = await pool.query(
        `select id, input, plan, created_at, updated_at
           from trips
          where id = $1 and user_id = $2 and event_id = $3`,
        [req.params.id, req.user.id, req.event.id]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });

      const plan = rows[0].plan ?? {};
      const body = req.body ?? {};

      if (body.checklist !== undefined) {
        if (!Array.isArray(body.checklist)) return res.status(400).json({ error: 'bad_request' });
        const checklist = [];
        for (const item of body.checklist.slice(0, 30)) {
          const text = String(item?.text ?? '').trim().slice(0, 200);
          if (!text) continue;
          checklist.push({ text, done: item?.done === true });
        }
        plan.checklist = checklist;
      }
      if (body.notes !== undefined) {
        if (typeof body.notes !== 'string' || body.notes.length > NOTES_MAX) {
          return res.status(400).json({ error: 'bad_request' });
        }
        plan.notes = body.notes;
      }

      const { rows: updated } = await pool.query(
        `update trips set plan = $2, updated_at = now()
          where id = $1
          returning id, input, plan, created_at, updated_at`,
        [rows[0].id, JSON.stringify(plan)]
      );
      res.json(tripJson(updated[0]));
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:slug/trip/:id', async (req, res, next) => {
    try {
      if (!UUID_RE.test(String(req.params.id ?? ''))) return res.status(404).json({ error: 'not_found' });
      const deleted = await pool.query(
        'delete from trips where id = $1 and user_id = $2 and event_id = $3',
        [req.params.id, req.user.id, req.event.id]
      );
      if (!deleted.rowCount) return res.status(404).json({ error: 'not_found' });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
