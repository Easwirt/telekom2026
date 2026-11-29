// Geo clients (task 29): thin, timeout-guarded wrappers around free
// OpenStreetMap-family APIs — Nominatim (geocoding), OSRM (driving/foot
// routes), Open-Meteo (forecast) and Overpass (hotels/restaurants/parking/
// transit near the venue). Everything is cached in the geo_cache table so
// repeated plans stay inside the fair-use limits.
//
// Privacy rules (checked by unit tests):
//   - every request uses the generic User-Agent "Evvy/0.1 (event companion)";
//   - no user ids, emails or session data are ever sent — only the place
//     query / coordinates the feature itself needs.
//
// Every client degrades gracefully: on timeout, HTTP error or missing network
// it returns { ok: false, source: 'unavailable' } so the trip agent continues
// with what it has (results are then labelled "estimated").
//
// Env is read at call time (like server/llm.js) so tests can point the base
// URLs at stubs after import. Defaults overridable via .env:
//   GEO_NOMINATIM_URL, GEO_OSRM_URL, GEO_OPENMETEO_URL, GEO_OVERPASS_URL.

const TIMEOUT_MS = 5_000;
export const USER_AGENT = 'Evvy/0.1 (event companion)';

export const DEFAULTS = {
  nominatim: 'https://nominatim.openstreetmap.org',
  osrm: 'https://router.project-osrm.org',
  openmeteo: 'https://api.open-meteo.com',
  overpass: 'https://overpass-api.de',
};

function baseUrl(kind) {
  const value = process.env[`GEO_${kind.toUpperCase()}_URL`];
  return (value && value.trim()) || DEFAULTS[kind];
}

function unavailable(source = 'unavailable') {
  return { ok: false, source };
}

export { unavailable };

function cleanQuery(value) {
  return String(value ?? '').trim().slice(0, 200);
}

// ---- in-DB cache -----------------------------------------------------------

function ttlMsFor(key) {
  if (key.startsWith('meteo:')) return 6 * 60 * 60 * 1000; // weather changes
  if (key.startsWith('osrm:')) return 7 * 24 * 60 * 60 * 1000;
  if (key.startsWith('overpass:')) return 24 * 60 * 60 * 1000;
  return 7 * 24 * 60 * 60 * 1000; // geocodes are stable
}

async function cacheGet(pool, key) {
  if (!pool) return null;
  try {
    const { rows } = await pool.query('select value, created_at from geo_cache where key = $1', [key]);
    if (!rows[0]) return null;
    const age = Date.now() - new Date(rows[0].created_at).getTime();
    if (age > ttlMsFor(key)) return null;
    return rows[0].value;
  } catch {
    return null; // cache must never break a request
  }
}

async function cacheSet(pool, key, value) {
  if (!pool) return;
  try {
    await pool.query(
      `insert into geo_cache (key, value) values ($1, $2)
       on conflict (key) do update set value = excluded.value, created_at = now()`,
      [key, JSON.stringify(value)]
    );
  } catch { /* cache write failures are non-fatal */ }
}

// ---- Nominatim 1 req/s queue ------------------------------------------------

// Nominatim asks for at most one request per second per client. A tiny
// promise chain spaces every outbound geocode call accordingly.
let chain = Promise.resolve();
let lastNominatimAt = 0;
const NOMINATIM_MIN_GAP_MS = 1100;

function queueNominatim(fn) {
  const run = chain.then(async () => {
    const wait = lastNominatimAt + NOMINATIM_MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNominatimAt = Date.now();
    return fn();
  });
  // keep the chain alive after failures
  chain = run.then(() => undefined, () => undefined);
  return run;
}

// ---- shared fetch with timeout ----------------------------------------------

async function getJson(url, { headers = {}, method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    body,
    headers: { 'user-agent': USER_AGENT, accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ---- haversine ---------------------------------------------------------------

export function distanceM(lat1, lon1, lat2, lon2) {
  const R = 6_371_000;
  const rad = (d) => (Number(d) * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

// ---- Nominatim ---------------------------------------------------------------

function nominatimResult(item) {
  const lat = Number(item?.lat);
  const lon = Number(item?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { label: String(item?.display_name ?? '').slice(0, 300), lat, lon };
}

// One place. { ok, source, label, lat, lon } | { ok:false, source }
export async function geocode(pool, query) {
  const q = cleanQuery(query);
  if (!q) return unavailable();
  const key = `nominatim:${q.toLowerCase()}`;
  const cached = await cacheGet(pool, key);
  if (cached) return { ok: true, source: 'nominatim', cached: true, ...cached };

  try {
    const url = `${baseUrl('nominatim')}/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`;
    const rows = await queueNominatim(() => getJson(url));
    const first = Array.isArray(rows) ? nominatimResult(rows[0]) : null;
    if (!first) return unavailable();
    await cacheSet(pool, key, first);
    return { ok: true, source: 'nominatim', ...first };
  } catch {
    return unavailable();
  }
}

// Autocomplete list for the wizard. { ok, source, results:[{label,lat,lon}] }
export async function searchPlaces(pool, query, limit = 5) {
  const q = cleanQuery(query);
  if (!q) return unavailable();
  const key = `nominatim:${q.toLowerCase()}#${limit}`;
  const cached = await cacheGet(pool, key);
  if (cached) return { ok: true, source: 'nominatim', cached: true, results: cached };

  try {
    const url = `${baseUrl('nominatim')}/search?format=jsonv2&limit=${Math.min(10, Math.max(1, limit))}&q=${encodeURIComponent(q)}`;
    const rows = await queueNominatim(() => getJson(url));
    const results = (Array.isArray(rows) ? rows : [])
      .map(nominatimResult)
      .filter(Boolean)
      .slice(0, limit);
    if (!results.length) return unavailable();
    await cacheSet(pool, key, results);
    return { ok: true, source: 'nominatim', results };
  } catch {
    return unavailable();
  }
}

// ---- OSRM ---------------------------------------------------------------------

// OSRM demo server only exposes car and foot profiles; train/bus/plane legs
// are estimated by the trip agent instead. from/to: {lat, lon}.
export async function route(pool, from, to, mode = 'driving') {
  const profile = mode === 'foot' ? 'foot' : 'driving';
  // OSRM's coordinate format is "lon,lat;lon,lat" — one lon/lat pair per
  // waypoint, in travel order (mixing them yields routes thousands of km long).
  const coords = [from, to].map((p) => {
    const lon = Number(p?.lon?.toFixed?.(6) ?? p?.lon);
    const lat = Number(p?.lat?.toFixed?.(6) ?? p?.lat);
    return `${lon},${lat}`;
  });
  if (coords.some((c) => c.includes('NaN') || c.includes('undefined'))) return unavailable();
  const key = `osrm:${profile}:${coords.join(';')}`;
  const cached = await cacheGet(pool, key);
  if (cached) return { ok: true, source: 'osrm', cached: true, ...cached };

  try {
    const url = `${baseUrl('osrm')}/route/v1/${profile}/${coords.join(';')}?overview=false`;
    const data = await getJson(url);
    const r = data?.routes?.[0];
    if (!r || !Number.isFinite(r.duration) || !Number.isFinite(r.distance)) return unavailable();
    // Plausibility guard: some OSRM deployments return huge detours on flaky
    // backends. Anything far beyond 4x the straight-line distance is treated
    // as unavailable so the agent estimates instead of planning nonsense.
    const straight = distanceM(from.lat, from.lon, to.lat, to.lon);
    if (r.distance > Math.max(100_000, straight * 4 + 10_000)) return unavailable();
    const out = { duration_min: Math.max(1, Math.round(r.duration / 60)), distance_km: Math.round(r.distance / 100) / 10 };
    await cacheSet(pool, key, out);
    return { ok: true, source: 'osrm', ...out };
  } catch {
    return unavailable();
  }
}

// ---- Open-Meteo -----------------------------------------------------------------

const WEATHER_CODES = {
  0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'fog',
  51: 'drizzle', 53: 'drizzle', 55: 'drizzle', 61: 'rain', 63: 'rain', 65: 'rain',
  66: 'freezing rain', 67: 'freezing rain', 71: 'snow', 73: 'snow', 75: 'snow', 77: 'snow',
  80: 'showers', 81: 'showers', 82: 'showers', 85: 'snow showers', 86: 'snow showers',
  95: 'thunderstorm', 96: 'thunderstorm', 99: 'thunderstorm',
};

export function weatherSummary(code) {
  return WEATHER_CODES[code] ?? 'mixed';
}

// date: 'YYYY-MM-DD'. { ok, source, date, summary, temp_max_c, temp_min_c, precip_prob }
export async function weather(pool, lat, lon, date) {
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return unavailable();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? date : null;
  if (!d) return unavailable();
  const key = `meteo:${Number(lat).toFixed(3)},${Number(lon).toFixed(3)},${d}`;
  const cached = await cacheGet(pool, key);
  if (cached) return { ok: true, source: 'open-meteo', cached: true, ...cached };

  try {
    const url =
      `${baseUrl('openmeteo')}/v1/forecast?latitude=${Number(lat).toFixed(4)}&longitude=${Number(lon).toFixed(4)}` +
      `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weathercode` +
      `&timezone=auto&start_date=${d}&end_date=${d}`;
    const data = await getJson(url);
    const daily = data?.daily;
    const i = Array.isArray(daily?.time) ? daily.time.indexOf(d) : -1;
    if (i < 0) return unavailable();
    const out = {
      date: d,
      summary: weatherSummary(daily.weathercode?.[i]),
      temp_max_c: Math.round(daily.temperature_2m_max?.[i]),
      temp_min_c: Math.round(daily.temperature_2m_min?.[i]),
      precip_prob: Math.round(daily.precipitation_probability_max?.[i] ?? 0),
    };
    await cacheSet(pool, key, out);
    return { ok: true, source: 'open-meteo', ...out };
  } catch {
    return unavailable();
  }
}

// ---- Overpass ---------------------------------------------------------------------

const OVERPASS_QUERIES = {
  hotel: '["tourism"="hotel"]',
  restaurant: '["amenity"="restaurant"]',
  parking: '["amenity"="parking"]',
  transit: '["railway"="station"]',
};

export const NEARBY_KINDS = Object.keys(OVERPASS_QUERIES);

// Returns up to `limit` named places within 1.5 km of the venue.
// { ok, source, items:[{name, kind, lat, lon, distance_m}] }
export async function nearby(pool, kind, lat, lon, limit = 8) {
  const q = OVERPASS_QUERIES[kind];
  if (!q || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return unavailable();
  const la = Number(lat).toFixed(5);
  const lo = Number(lon).toFixed(5);
  const key = `overpass:${kind}:${la},${lo}`;
  const cached = await cacheGet(pool, key);
  if (cached) return { ok: true, source: 'overpass', cached: true, items: cached };

  const query =
    `[out:json][timeout:10];(node${q}(around:1500,${la},${lo});way${q}(around:1500,${la},${lo}););out center ${limit};`;

  try {
    // Overpass QL travels as the `data` parameter — POST body form-encoded
    // (the recommended way for queries of this size). Without it the API
    // answers HTTP 400 "parameter data is required".
    const data = await getJson(`${baseUrl('overpass')}/api/interpreter`, {
      method: 'POST',
      body: `data=${encodeURIComponent(query)}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    const elements = Array.isArray(data?.elements) ? data.elements : [];
    const items = [];
    for (const el of elements) {
      const elLat = el?.lat ?? el?.center?.lat;
      const elLon = el?.lon ?? el?.center?.lon;
      if (!Number.isFinite(elLat) || !Number.isFinite(elLon)) continue;
      items.push({
        name: String(el?.tags?.name ?? '').slice(0, 120),
        kind,
        lat: elLat,
        lon: elLon,
        distance_m: distanceM(Number(lat), Number(lon), elLat, elLon),
      });
      if (items.length >= limit) break;
    }
    if (!items.length) return unavailable();
    await cacheSet(pool, key, items);
    return { ok: true, source: 'overpass', items };
  } catch {
    return unavailable();
  }
}

// ---- venue coordinates ---------------------------------------------------------------

function venueOf(config) {
  const venue = config?.event?.venue;
  if (venue && typeof venue === 'object') return venue;
  if (typeof venue === 'string' && venue.trim()) return { address: venue.trim() };
  return null;
}

// Resolves venue.lat/lon for the trip planner. When the event config carries
// a venue address but no coordinates, geocodes it once (cached + 1 req/s
// queue) and persists the result into events.config — the config "save"
// effect the task asks for, applied lazily so imports never block on network.
// Returns { name, address, lat, lon } (lat/lon null when unavailable).
export async function ensureVenue(pool, eventRow) {
  const config = eventRow?.config ?? {};
  const venue = venueOf(config) ?? { address: eventRow?.name ?? '' };
  let { lat, lon } = venue;
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) {
    const address = venue.address ?? venue.name ?? '';
    const geo = address ? await geocode(pool, address) : unavailable();
    if (geo.ok) {
      lat = geo.lat;
      lon = geo.lon;
      const next = {
        ...config,
        event: {
          ...(config.event ?? {}),
          venue: { ...(venue.name ? { name: venue.name } : {}), address: venue.address ?? address, lat, lon },
        },
      };
      try {
        await pool.query('update events set config = $2::jsonb, updated_at = now() where id = $1', [eventRow.id, JSON.stringify(next)]);
      } catch { /* persistence is best-effort */ }
    }
  }
  return {
    name: venue.name ?? eventRow?.name ?? '',
    address: venue.address ?? '',
    lat: Number.isFinite(Number(lat)) ? Number(lat) : null,
    lon: Number.isFinite(Number(lon)) ? Number(lon) : null,
  };
}
