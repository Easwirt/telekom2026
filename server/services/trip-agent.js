// Trip agent (task 29): a tool-calling agent loop over the OpenAI-compatible
// /chat/completions (via server/llm.js chatWithTools) that plans the whole
// door-to-door trip to the event — route, weather, parking/transit, hotels
// and food near the venue, an arrival buffer before the attendee's first
// saved session, and a checklist.
//
// Guardrails:
//   - max 8 tool steps inside a 60 s budget;
//   - the final answer must be the strict JSON plan shape; it is validated
//     server-side (normalizePlan) before it is ever stored or shown;
//   - if the LLM is unreachable or returns unusable output, a deterministic
//     fallback planner builds the same structure from the raw tool results,
//     so the feature works without any LLM;
//   - public-transport timetables are not available through free APIs, so
//     train/bus legs are estimated and labelled accordingly.

import { chatWithTools, chat } from '../llm.js';
import * as geo from './geo.js';

export const MODES = ['car', 'train', 'plane', 'bus', 'foot'];
export const ARRIVALS = ['day_before', 'same_day'];
const MAX_STEPS = 8;
const BUDGET_MS = 60_000;
const TOOL_TIMEOUT_MS = 20_000;
const ARRIVAL_BUFFER_MIN = 60; // arrive this long before the first session
const DAY_BEFORE_ARRIVE_MIN = 19 * 60; // 19:00 on the day before

// ---- small helpers -----------------------------------------------------------

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// 'YYYY-MM-DD' + minutes -> 'YYYY-MM-DDTHH:MM' (all-UTC math, no TZ drift).
function eventDateParts(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.test(String(date ?? '')) ? date.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  return m ? { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) } : null;
}

function shiftDate(date, days) {
  const p = eventDateParts(date);
  if (!p) return date;
  const t = Date.UTC(p.y, p.mo - 1, p.d) + days * 86_400_000;
  const nd = new Date(t);
  return nd.toISOString().slice(0, 10);
}

function stamp(date, minutes) {
  const p = eventDateParts(date);
  if (!p) return `${date ?? ''}T${fmtMin(minutes)}`;
  const t = Date.UTC(p.y, p.mo - 1, p.d) + Math.floor(minutes / 1440) * 86_400_000;
  const day = new Date(t).toISOString().slice(0, 10);
  return `${day}T${fmtMin(((minutes % 1440) + 1440) % 1440)}`;
}

function fmtMin(min) {
  const m = Number.isFinite(min) ? Math.round(min) : 0;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function toMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// ---- context built before the agent loop -------------------------------------

// The attendee's saved (Plan A) sessions for this event, earliest first.
export async function loadAgenda(pool, userId, eventId) {
  try {
    const { rows } = await pool.query(
      `select s.id, s.title, s.start, s.end, coalesce(r.name, s.room) as room
         from agenda_items a
         join sessions s on s.event_id = a.event_id and s.id = a.session_id
         left join rooms r on r.event_id = s.event_id and r.id = s.room
        where a.user_id = $1 and a.event_id = $2 and a.plan = 'A'
        order by s.start asc`,
      [userId, eventId]
    );
    return rows.map((r) => ({ id: r.id, title: r.title, start: r.start, end: r.end, room: r.room }));
  } catch {
    return [];
  }
}

async function loadEventTimes(pool, eventId) {
  try {
    const { rows } = await pool.query(
      `select min("start") as first_start, max("end") as last_end from sessions where event_id = $1`,
      [eventId]
    );
    return { first_start: rows[0]?.first_start ?? null, last_end: rows[0]?.last_end ?? null };
  } catch {
    return { first_start: null, last_end: null };
  }
}

export async function buildContext({ pool, user, event, input, onStep = () => {} }) {
  const venue = await geo.ensureVenue(pool, event);
  const agenda = await loadAgenda(pool, user.id, event.id);
  const eventTimes = await loadEventTimes(pool, event.id);
  const originGeo = input.origin ? await geo.geocode(pool, input.origin) : geo.unavailable();
  if (input.origin) onStep({ tool: 'geocode', args: { query: input.origin }, ok: originGeo.ok, summary: toolResultSummary(originGeo), at: new Date().toISOString() });

  // Route: OSRM only knows car/foot — other modes are estimated by the planner.
  const route =
    originGeo.ok && venue.lat != null
      ? await geo.route(pool, originGeo, venue, input.mode === 'foot' ? 'foot' : 'driving')
      : geo.unavailable();
  onStep({ tool: 'route', args: { from: input.origin, to: venue.address || event.name, mode: input.mode }, ok: route.ok, summary: toolResultSummary(route), at: new Date().toISOString() });

  const eventDate = event.date || new Date().toISOString().slice(0, 10);
  const weatherDate = input.arrival === 'day_before' ? shiftDate(eventDate, -1) : eventDate;
  const weather =
    venue.lat != null ? await geo.weather(pool, venue.lat, venue.lon, weatherDate) : geo.unavailable();
  onStep({ tool: 'weather', args: { date: weatherDate }, ok: weather.ok, summary: toolResultSummary(weather), at: new Date().toISOString() });

  const hotels = await geo.nearby(pool, 'hotel', venue.lat, venue.lon);
  onStep({ tool: 'nearby', args: { kind: 'hotel' }, ok: hotels.ok, summary: toolResultSummary(hotels), at: new Date().toISOString() });
  const restaurants = await geo.nearby(pool, 'restaurant', venue.lat, venue.lon);
  onStep({ tool: 'nearby', args: { kind: 'restaurant' }, ok: restaurants.ok, summary: toolResultSummary(restaurants), at: new Date().toISOString() });
  const parking = await geo.nearby(pool, 'parking', venue.lat, venue.lon);
  onStep({ tool: 'nearby', args: { kind: 'parking' }, ok: parking.ok, summary: toolResultSummary(parking), at: new Date().toISOString() });

  return { pool, user, event, input, venue, agenda, eventTimes, originGeo, route, weather, hotels, restaurants, parking, weatherDate, eventDate };
}

// ---- tools exposed to the LLM ---------------------------------------------------

const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'geocode',
      description: 'Resolve a free-text place name to {label, lat, lon}.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'route',
      description: 'Driving/walking route between two places: returns duration_min and distance_km only. Train/bus/plane are estimated.',
      parameters: {
        type: 'object',
        properties: { from: { type: 'string' }, to: { type: 'string' }, mode: { type: 'string', enum: ['car', 'foot'] } },
        required: ['from', 'to'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'weather',
      description: 'Daily forecast at the venue for a date (YYYY-MM-DD): summary, min/max temperature, rain probability.',
      parameters: { type: 'object', properties: { date: { type: 'string' } }, required: ['date'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'nearby',
      description: 'Named places within 1.5 km of the venue, from OpenStreetMap.',
      parameters: {
        type: 'object',
        properties: { kind: { type: 'string', enum: ['hotel', 'restaurant', 'parking', 'transit'] } },
        required: ['kind'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'my_agenda',
      description: 'The attendee\'s saved sessions (title, start, end, room) plus the event-wide first/last session times.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'event_info',
      description: 'Event name, date, venue name/address/coordinates.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

function toolResultSummary(result) {
  if (!result || result.ok === false) return 'unavailable';
  if (result.results) return `${result.results.length} results`;
  if (result.items) return `${result.items.length} places`;
  if (result.duration_min != null) return `${result.duration_min} min / ${result.distance_km} km`;
  if (result.summary) return `${result.summary}, ${result.temp_min_c}–${result.temp_max_c}°C`;
  if (result.label) return result.label;
  return 'ok';
}

// Executes one tool call; never throws (errors become unavailable results).
async function runTool(ctx, name, args) {
  const a = args && typeof args === 'object' ? args : {};
  try {
    switch (name) {
      case 'geocode': {
        const q = str(a.query, 200) || ctx.input.origin;
        const r = q ? await geo.geocode(ctx.pool, q) : geo.unavailable();
        if (r.ok) ctx.geoByQuery[q] = r;
        return r;
      }
      case 'route': {
        const from = str(a.from, 200) || ctx.input.origin;
        const to = str(a.to, 200) || ctx.venue.address || ctx.event.name;
        const mode = a.mode === 'foot' ? 'foot' : 'driving';
        const gFrom = ctx.geoByQuery[from] ?? (await geo.geocode(ctx.pool, from));
        const gTo = ctx.geoByQuery[to] ?? (await geo.geocode(ctx.pool, to));
        ctx.geoByQuery[from] = gFrom;
        ctx.geoByQuery[to] = gTo;
        if (!gFrom.ok || !gTo.ok) return geo.unavailable();
        return await geo.route(ctx.pool, gFrom, gTo, mode);
      }
      case 'weather': {
        const date = /^\d{4}-\d{2}-\d{2}$/.test(String(a.date ?? '')) ? a.date : ctx.weatherDate;
        if (ctx.venue.lat == null) return geo.unavailable();
        return await geo.weather(ctx.pool, ctx.venue.lat, ctx.venue.lon, date);
      }
      case 'nearby': {
        const kind = ['hotel', 'restaurant', 'parking', 'transit'].includes(a.kind) ? a.kind : 'restaurant';
        if (ctx.venue.lat == null) return geo.unavailable();
        if (ctx.nearbyByKind[kind]) return ctx.nearbyByKind[kind];
        const r = await geo.nearby(ctx.pool, kind, ctx.venue.lat, ctx.venue.lon);
        ctx.nearbyByKind[kind] = r;
        return r;
      }
      case 'my_agenda':
        return { ok: true, source: 'db', sessions: ctx.agenda, event_times: ctx.eventTimes };
      case 'event_info':
        return {
          ok: true,
          source: 'db',
          name: ctx.event.name,
          date: ctx.event.date,
          venue: { name: ctx.venue.name, address: ctx.venue.address, lat: ctx.venue.lat, lon: ctx.venue.lon },
        };
      default:
        return geo.unavailable();
    }
  } catch {
    return geo.unavailable();
  }
}

// ---- prompts -----------------------------------------------------------------

function systemPrompt(ctx) {
  const { input, venue, event } = ctx;
  return (
    'You are the Evvy trip planner for event attendees. You plan a door-to-door trip: ' +
    'departure time, route and duration, weather at the venue, parking/transit note, hotels (only if staying ' +
    'overnight), food near the venue, an arrival buffer before the first saved session, and a short checklist. ' +
    'Call the tools you need (max 8 steps), then reply with ONLY a JSON object, no markdown, in this exact shape:\n' +
    '{"summary": string, "legs": [{"mode": "car|train|plane|bus|foot", "from": string, "to": string, ' +
    '"depart": "YYYY-MM-DDTHH:MM", "arrive": "YYYY-MM-DDTHH:MM", "duration_min": number, "distance_km": number, ' +
    '"note": string}], "weather": {"summary": string, "temp_max_c": number, "temp_min_c": number, "precip_prob": number} | null, ' +
    '"stay": [{"name": string, "lat": number, "lon": number, "distance_m": number}], ' +
    '"food": [{"name": string, "lat": number, "lon": number, "distance_m": number}], ' +
    '"checklist": [string], "warnings": [string], "sources": [string]}\n' +
    'Rules: at least one leg; local times without timezone suffix; train/bus/plane legs have no live timetable, ' +
    'so their note must say "estimated"; never invent hotel/restaurant names — only use nearby() results; ' +
    `write summary/checklist in language "${input.lang ?? 'en'}" (en|sk|de).`
  );
}

function userPrompt(ctx) {
  const { input, venue, event, agenda, eventTimes } = ctx;
  const lines = [
    `Event: ${event.name}, date ${event.date}, venue: ${venue.name || venue.address || 'unknown'}${venue.address ? ` (${venue.address})` : ''}${venue.lat != null ? ` @ ${venue.lat},${venue.lon}` : ''}.`,
    `Event-wide program: first session ${eventTimes.first_start ?? '09:00'}, last ends ${eventTimes.last_end ?? '17:00'}.`,
    `My saved sessions: ${agenda.length ? agenda.map((s) => `${s.title} ${s.start}–${s.end}${s.room ? ` in ${s.room}` : ''}`).join('; ') : 'none — use the event start'}.`,
    `I travel from: ${input.origin}. Arrival: ${input.arrival === 'day_before' ? 'the evening before the event (staying overnight)' : 'on the event day'}. Mode: ${input.mode}.`,
  ];
  if (input.departAfter) lines.push(`I cannot leave before ${input.departAfter}.`);
  lines.push('Plan my trip.');
  return lines.join('\n');
}

// ---- plan normalization (the LLM is untrusted input) -----------------------------

function normalizePlaceList(raw, fallback) {
  const out = [];
  for (const item of (Array.isArray(raw) ? raw : []).slice(0, 8)) {
    const name = str(item?.name ?? (typeof item === 'string' ? item : ''), 120);
    if (!name) continue;
    out.push({
      name,
      lat: num(item?.lat) ?? null,
      lon: num(item?.lon) ?? null,
      distance_m: num(item?.distance_m) ?? null,
    });
  }
  return out.length || !fallback ? out : fallback;
}

function normalizeChecklist(raw) {
  const out = [];
  for (const item of (Array.isArray(raw) ? raw : []).slice(0, 30)) {
    const text = str(item?.text ?? (typeof item === 'string' ? item : ''), 200);
    if (!text) continue;
    out.push({ text, done: item?.done === true });
  }
  return out;
}

function normalizeLeg(raw, index) {
  const mode = MODES.includes(raw?.mode) ? raw.mode : 'car';
  const depart = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(raw?.depart ?? '')) ? String(raw.depart).slice(0, 16) : '';
  const arrive = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(raw?.arrive ?? '')) ? String(raw.arrive).slice(0, 16) : '';
  return {
    mode,
    from: str(raw?.from, 200) || 'start',
    to: str(raw?.to, 200) || 'venue',
    depart,
    arrive,
    duration_min: num(raw?.duration_min) ?? null,
    distance_km: num(raw?.distance_km) ?? null,
    note: str(raw?.note, 300),
    estimated: (mode === 'train' || mode === 'bus' || mode === 'plane') || /estimated/i.test(String(raw?.note ?? '')) || !depart,
    key: `leg${index + 1}`,
  };
}

// Validates/repairs the model's JSON. Anything unusable switches to fallback.
function normalizePlan(raw, ctx, { fallback }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const legs = (Array.isArray(raw.legs) ? raw.legs : []).slice(0, 10).map(normalizeLeg).filter((l) => l.from && l.to);
  const weatherRaw = raw.weather && typeof raw.weather === 'object' ? raw.weather : null;
  const plan = {
    summary: str(raw.summary, 800) || (fallback?.summary ?? ''),
    legs: legs.length ? legs : (fallback?.legs ?? []),
    weather: weatherRaw
      ? {
          summary: str(weatherRaw.summary, 60) || fallback?.weather?.summary || 'mixed',
          temp_max_c: num(weatherRaw.temp_max_c) ?? fallback?.weather?.temp_max_c ?? null,
          temp_min_c: num(weatherRaw.temp_min_c) ?? fallback?.weather?.temp_min_c ?? null,
          precip_prob: num(weatherRaw.precip_prob) ?? 0,
          date: str(weatherRaw.date, 10) || ctx.weatherDate,
        }
      : (fallback?.weather ?? null),
    stay: normalizePlaceList(raw.stay, fallback?.stay ?? []),
    food: normalizePlaceList(raw.food, fallback?.food ?? []),
    checklist: normalizeChecklist(raw.checklist).length
      ? normalizeChecklist(raw.checklist)
      : (fallback?.checklist ?? []),
    warnings: (Array.isArray(raw.warnings) ? raw.warnings : []).map((w) => str(w, 300)).filter(Boolean).slice(0, 10)
      .concat(fallback?.warnings ?? []).slice(0, 12),
    sources: [...new Set([
      ...(Array.isArray(raw.sources) ? raw.sources : []).map((s) => str(s, 60)).filter(Boolean),
      ...(fallback?.sources ?? []),
    ])].slice(0, 8),
    notes: '',
    generated_by: 'llm',
  };
  if (!plan.summary || !plan.legs.length) return null;
  return plan;
}

// ---- deterministic fallback planner -------------------------------------------

function estimateDistanceKm(ctx) {
  if (ctx.originGeo.ok && ctx.venue.lat != null) {
    const m = geo.distanceM(ctx.originGeo.lat, ctx.originGeo.lon, ctx.venue.lat, ctx.venue.lon);
    return Math.round((m / 1000) * 1.25 * 10) / 10; // road factor
  }
  return null;
}

const EST_SPEED_KMH = { car: 75, bus: 55, train: 80, plane: 0, foot: 5 };

function estimateDurationMin(ctx) {
  const km = estimateDistanceKm(ctx);
  const { mode } = ctx.input;
  if (mode === 'plane') return km ? Math.round((km / 700) * 60) + 120 : 150;
  if (km == null) return { car: 120, bus: 180, train: 180, plane: 150, foot: 30 }[mode] ?? 120;
  return Math.max(mode === 'foot' ? 5 : 20, Math.round((km / (EST_SPEED_KMH[mode] ?? 75)) * 60));
}

// The moment the attendee should be at the venue.
function arrivalTarget(ctx) {
  const { input, agenda, eventTimes, eventDate } = ctx;
  if (input.arrival === 'day_before') {
    return { date: shiftDate(eventDate, -1), min: DAY_BEFORE_ARRIVE_MIN, overnight: true, firstSession: null };
  }
  const firstStart = toMin(agenda[0]?.start) ?? toMin(eventTimes.first_start) ?? 9 * 60;
  return { date: eventDate, min: Math.max(0, firstStart - ARRIVAL_BUFFER_MIN), overnight: false, firstSession: agenda[0] ?? null };
}

export function buildFallbackPlan(ctx) {
  const { input, venue, originGeo, route, weather, hotels, restaurants, parking } = ctx;
  const warnings = [];
  const sources = new Set();

  const originLabel = originGeo.ok ? originGeo.label.split(',').slice(0, 2).join(',') || originGeo.label : input.origin;
  const venueLabel = venue.name || venue.address || ctx.event.name;

  // main leg
  const target = arrivalTarget(ctx);
  const duration = route.ok ? route.duration_min : estimateDurationMin(ctx);
  const distance = route.ok ? route.distance_km : estimateDistanceKm(ctx);
  let departMin = target.min - duration;
  let departDate = target.date;
  let arriveDate = target.date;
  let arriveMin = target.min;
  if (departMin < 0) {
    departDate = shiftDate(target.date, Math.floor(departMin / 1440));
    departMin = ((departMin % 1440) + 1440) % 1440;
  }
  if (input.departAfter) {
    const earliest = toMin(input.departAfter);
    if (earliest != null && departMin < earliest) {
      arriveMin = earliest + duration;
      departMin = earliest;
      warnings.push(`Departure shifted to ${stamp(target.date, departMin).slice(11)} because you cannot leave earlier — you arrive ${arriveMin > target.min ? 'later than planned' : 'on time'}.`);
      if (departDate !== target.date) departDate = target.date;
    }
  }

  const notes = [];
  if (route.ok) {
    sources.add('osrm');
    notes.push(`route from OSRM (${route.cached ? 'cached' : 'live'})`);
  } else {
    notes.push('estimated — routing service unavailable');
    warnings.push('Route duration is estimated (no routing service reachable).');
  }
  if (originGeo.ok) sources.add('nominatim');
  if (input.mode === 'train' || input.mode === 'bus') {
    notes.push('estimated — no live public-transport timetable');
    warnings.push('Public-transport times are estimated; check the operator timetable.');
  }
  if (input.mode === 'plane') {
    notes.push('estimated — no live flight data');
    warnings.push('Flight times are estimated; check your flight for the real schedule.');
  }
  if (!originGeo.ok) warnings.push('Origin could not be geocoded — check the spelling of your starting point.');

  const legs = [
    {
      key: 'leg1',
      mode: input.mode,
      from: originLabel,
      to: venueLabel,
      depart: stamp(departDate, departMin),
      arrive: stamp(arriveDate, arriveMin),
      duration_min: duration,
      distance_km: distance,
      note: notes.join('; '),
      estimated: !route.ok || ['train', 'bus', 'plane'].includes(input.mode),
    },
  ];

  if (input.mode === 'car' && parking.ok) {
    const p = parking.items[0];
    legs.push({
      key: 'leg2',
      mode: 'foot',
      from: p.name || 'Parking',
      to: venueLabel,
      depart: stamp(arriveDate, arriveMin),
      arrive: stamp(arriveDate, arriveMin + Math.max(2, Math.round((p.distance_m ?? 300) / 80))),
      duration_min: Math.max(2, Math.round((p.distance_m ?? 300) / 80)),
      distance_km: Math.round((p.distance_m ?? 300) / 100) / 10,
      note: 'short walk from parking (approx.)',
      estimated: true,
    });
    sources.add('overpass');
  }

  // weather
  let weatherOut = null;
  if (weather.ok) {
    sources.add('open-meteo');
    weatherOut = {
      summary: weather.summary,
      temp_max_c: weather.temp_max_c,
      temp_min_c: weather.temp_min_c,
      precip_prob: weather.precip_prob,
      date: weather.date,
    };
  } else {
    warnings.push('Weather unavailable (forecast service unreachable).');
  }

  // stay & food
  const places = (r) => (r.ok ? r.items.map((i) => ({ name: i.name, lat: i.lat, lon: i.lon, distance_m: i.distance_m })) : []);
  if (hotels.ok || restaurants.ok) sources.add('overpass');
  const stay = target.overnight ? places(hotels).slice(0, 5) : [];
  const food = places(restaurants).slice(0, 5);

  // checklist
  const checklist = ['Event ticket + photo ID', 'Phone charger and power bank'];
  if (target.overnight) checklist.push('Hotel booking confirmation');
  if (input.mode === 'car') checklist.push('Park near the venue — check parking fees');
  if (input.mode === 'car') checklist.push('Fuel / charge before the trip');
  if (input.mode === 'train') checklist.push('Seat reservation and platform info');
  if (input.mode === 'plane') checklist.push('Boarding pass and carry-on rules');
  if (input.mode === 'bus') checklist.push('Bus ticket (printed or in the app)');
  if (weatherOut && weatherOut.precip_prob >= 50) checklist.push('Umbrella or rain jacket');
  if (ctx.agenda.length) checklist.push(`First saved session: ${ctx.agenda[0].title} at ${ctx.agenda[0].start}`);

  const summaryBits = [
    `Trip from ${originLabel} to ${venueLabel} on ${arriveDate}`,
    `departing ${stamp(departDate, departMin).slice(11)}`,
    `~${duration} min${distance != null ? ` / ${distance} km` : ''} by ${input.mode}`,
    target.overnight ? 'with an overnight stay' : `arriving ${ARRIVAL_BUFFER_MIN} min before your first session`,
  ];
  if (weatherOut) summaryBits.push(`${weatherOut.summary}, ${weatherOut.temp_min_c}–${weatherOut.temp_max_c}°C`);

  return {
    summary: summaryBits.join(', ') + '.',
    legs,
    weather: weatherOut,
    stay,
    food,
    checklist: checklist.map((text) => ({ text, done: false })),
    warnings: [...new Set(warnings)],
    sources: [...sources],
    generated_by: 'fallback',
  };
}

// ---- agent loop -------------------------------------------------------------

// onStep({ tool, args, ok, summary }) is called for every executed tool so
// the UI can show the agent working live (polled via GET /:slug/trip/steps).
export async function planTrip({ pool, user, event, input, onStep = () => {} }) {
  const ctx = await buildContext({ pool, user, event, input, onStep });
  ctx.geoByQuery = input.origin && ctx.originGeo.ok ? { [input.origin]: ctx.originGeo } : {};
  ctx.nearbyByKind = {};

  const fallback = buildFallbackPlan(ctx);
  const step = (name, args, result) =>
    onStep({ tool: name, args, ok: result?.ok !== false, summary: toolResultSummary(result), at: new Date().toISOString() });

  let finalRaw = null;
  const started = Date.now();
  try {
    const messages = [
      { role: 'system', content: systemPrompt(ctx) },
      { role: 'user', content: userPrompt(ctx) },
    ];

    for (let stepIndex = 0; stepIndex <= MAX_STEPS; stepIndex++) {
      if (Date.now() - started > BUDGET_MS) break;
      let message;
      try {
        message = await chatWithTools({ messages, tools: TOOL_SCHEMAS, model: 'fast', timeoutMs: TOOL_TIMEOUT_MS });
      } catch {
        break; // unreachable / timeout / bad response -> fallback
      }

      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (!calls.length) {
        finalRaw = typeof message.content === 'string' ? message.content : null;
        break;
      }
      messages.push(message);
      for (const call of calls.slice(0, 4)) {
        if (stepIndex >= MAX_STEPS || Date.now() - started > BUDGET_MS) {
          messages.push({ role: 'tool', tool_call_id: call.id, content: '{"ok":false,"error":"step_budget_exhausted"}' });
          continue;
        }
        let args = {};
        try {
          args = JSON.parse(String(call?.function?.arguments ?? '{}'));
        } catch { /* treated as {} */ }
        const name = str(call?.function?.name, 60);
        const result = await runTool(ctx, name, args);
        step(name, args, result);
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 4000) });
      }
    }

    if (finalRaw == null && Date.now() - started <= BUDGET_MS) {
      // The loop ran out of steps or the model only called tools: one last
      // JSON-mode completion to turn the collected facts into the plan.
      try {
        finalRaw = await chat({
          messages: [
            ...messages,
            { role: 'user', content: 'Using the tool results above, reply now with ONLY the JSON plan object.' },
          ],
          json: true,
          model: 'fast',
          timeoutMs: TOOL_TIMEOUT_MS,
        });
      } catch { /* fallback below */ }
    }
  } catch {
    finalRaw = null; // any unexpected failure -> deterministic fallback
  }

  let rawPlan = null;
  if (finalRaw) {
    try {
      const trimmed = String(finalRaw).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
      rawPlan = JSON.parse(trimmed);
    } catch {
      rawPlan = null;
    }
  }

  const plan = normalizePlan(rawPlan, ctx, { fallback }) ?? { ...fallback, generated_by: 'fallback' };
  plan.steps = (plan.steps ?? []).concat();
  return { plan, fallback, ctx };
}

export { stamp as tripStamp, shiftDate as tripShiftDate, toMin as tripToMin };
