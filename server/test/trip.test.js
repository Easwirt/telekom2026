// Trip planner tests (task 29). All external APIs (Nominatim, OSRM,
// Open-Meteo, Overpass and the LLM) are mocked via a stubbed global fetch —
// no test touches the real network. Covers: auth (401), planning with a
// tool-calling LLM, the deterministic fallback when the LLM is unreachable,
// the saved-trip CRUD, the .ics export, admin stats (no personal data),
// the geo autocomplete proxy, the per-user rate limit and the geo.js
// privacy rules (generic User-Agent, no personal data on the wire).
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

// All geo clients read their base URL from env at call time.
process.env.GEO_NOMINATIM_URL = 'http://geo.test/nominatim';
process.env.GEO_OSRM_URL = 'http://geo.test/osrm';
process.env.GEO_OPENMETEO_URL = 'http://geo.test/meteo';
process.env.GEO_OVERPASS_URL = 'http://geo.test/overpass';
process.env.LLM_BASE_URL = 'http://llm.test';
delete process.env.LLM_API_KEY;
process.env.LLM_MODEL = 'test-model';

const pool = createPool();
await runMigrations(pool);

const realFetch = globalThis.fetch;
const envSnapshot = { ...process.env };

after(async () => {
  globalThis.fetch = realFetch;
  process.env = envSnapshot;
});

// ---- stubbed fetch -----------------------------------------------------------

const outbound = []; // every request geo.js/llm.js made while stubbed

function stubFetch(handler) {
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    // requests to the local test server (the app under test) stay real
    if (u.includes('127.0.0.1') || u.includes('localhost')) return realFetch(url, opts);
    outbound.push({ url: u, headers: opts.headers ?? {}, body: typeof opts.body === 'string' ? opts.body : '' });
    return handler(u, opts);
  };
}

function geoHandler({ failGeo = false } = {}) {
  return (url, opts = {}) => {
    if (failGeo) return Promise.reject(new Error('network down'));
    if (url.includes('/nominatim')) {
      const q = decodeURIComponent(/q=([^&]+)/.exec(url)?.[1] ?? '');
      return Promise.resolve(Response.json([
        { lat: '48.2082', lon: '16.3738', display_name: `${q || 'Nowhere'}, test region` },
        { lat: '48.21', lon: '16.38', display_name: `${q || 'Nowhere'} 2, test region` },
      ]));
    }
    if (url.includes('/osrm')) {
      return Promise.resolve(Response.json({ code: 'Ok', routes: [{ duration: 4500, distance: 80_000 }] }));
    }
    if (url.includes('/meteo')) {
      const date = /start_date=(\d{4}-\d{2}-\d{2})/.exec(url)?.[1] ?? '2027-05-12';
      return Promise.resolve(Response.json({
        daily: {
          time: [date],
          temperature_2m_max: [22.4],
          temperature_2m_min: [11.2],
          precipitation_probability_max: [60],
          weathercode: [61],
        },
      }));
    }
    if (url.includes('/overpass')) {
      // Mirror the real API: it answers HTTP 400 "parameter data is required"
      // when the QL query is missing (GET ?data=… or POST body data=…).
      const dataParam =
        /(?:^|[?&])data=([^&]+)/.exec(url)?.[1] ??
        /(?:^|&)data=([^&]+)/.exec(String(opts.body ?? ''))?.[1] ??
        '';
      if (!dataParam) return Promise.resolve(new Response('parameter data is required', { status: 400 }));
      return Promise.resolve(Response.json({
        elements: [
          { type: 'node', lat: 48.1455, lon: 17.1411, tags: { name: 'Hotel Danube' } },
          { type: 'way', center: { lat: 48.1461, lon: 17.142 }, tags: { name: 'Restaurant U Pramena' } },
        ],
      }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
}

// Fake LLM: sequence of OpenAI-style responses, or network failure.
// Non-LLM, non-local URLs fall through to the geo stub.
function llmHandler(sequence) {
  let call = 0;
  const geo = geoHandler();
  return (url, opts = {}) => {
    if (!url.includes('llm.test')) return geo(url, opts);
    const step = sequence[Math.min(call, sequence.length - 1)];
    call++;
    if (step === 'unreachable') return Promise.reject(new Error('connection refused'));
    return Promise.resolve(Response.json({ choices: [{ message: step }] }));
  };
}

const TOOL_CALL = {
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'route', arguments: '{"from":"Vienna","to":"Bratislava","mode":"car"}' } }],
};
const FINAL_PLAN = {
  role: 'assistant',
  content: JSON.stringify({
    summary: 'AI plan: leave Vienna at 07:35, arrive with an hour to spare.',
    legs: [{
      mode: 'car', from: 'Vienna, Austria', to: 'BCT Forum, Bratislava',
      depart: '2027-05-12T07:35', arrive: '2027-05-12T08:00', duration_min: 75, distance_km: 80, note: 'A4 motorway',
    }],
    weather: { summary: 'rain', temp_max_c: 22, temp_min_c: 11, precip_prob: 60, date: '2027-05-12' },
    stay: [{ name: 'Fake Hotel', lat: 48.15, lon: 17.14, distance_m: 400 }],
    food: [{ name: 'Fake Bistro', lat: 48.15, lon: 17.15, distance_m: 250 }],
    checklist: ['Boarding pass'],
    warnings: ['Traffic expected.'],
    sources: ['llm'],
  }),
};

// ---- helpers -------------------------------------------------------------------

function jar() {
  return { cookie: '' };
}

async function call(base, path, { method = 'GET', body, jar: j } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (j?.cookie) headers.cookie = j.cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  if (j) {
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      if (name === 'evvy_sid') j.cookie = `evvy_sid=${pair.slice(eq + 1)}`;
    }
  }
  return res;
}

async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}

async function devLogin(base, email, jarHandle) {
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email }, jar: jarHandle });
  assert.equal(res.status, 200, `dev-login for ${email} succeeded`);
  return (await res.json()).user;
}

beforeEach(async () => {
  await pool.query('delete from trips');
  await pool.query('delete from geo_cache');
  await pool.query('delete from users');
});

// ---- geo.js unit tests: privacy + headers ---------------------------------------

test('geo.js sends the generic User-Agent and no personal data', async () => {
  stubFetch(geoHandler());
  outbound.length = 0;

  const geo = await import('../services/geo.js');
  const r = await geo.geocode(pool, 'Bratislava Old Town');
  assert.equal(r.ok, true);

  for (const req of outbound) {
    assert.equal(req.headers['user-agent'], 'Evvy/0.1 (event companion)', 'generic User-Agent');
    // never any auth/user/session data on the wire
    const wire = `${req.url} ${req.body}`.toLowerCase();
    assert.equal(wire.includes('evvy_sid'), false);
    assert.equal(wire.includes('@'), false, 'no email addresses');
    assert.equal(wire.includes('user_id'), false);
    assert.equal(wire.includes('authorization'), false);
    assert.equal(wire.includes('cookie'), false);
  }
  // the only payload is the place query itself
  const nominatim = outbound.find((r2) => r2.url.includes('/nominatim'));
  assert.match(nominatim.url, /q=Bratislava%20Old%20Town/);
});

test('geo.js degrades to {ok:false, source:"unavailable"} when the network is off', async () => {
  stubFetch(async () => { throw new Error('ENOTFOUND'); });
  const geo = await import('../services/geo.js');
  for (const result of await Promise.all([
    geo.geocode(null, 'Vienna'),
    geo.route(null, { lat: 1, lon: 2 }, { lat: 3, lon: 4 }, 'driving'),
    geo.weather(null, 48.1, 17.1, '2027-05-12'),
    geo.nearby(null, 'hotel', 48.1, 17.1),
  ])) {
    assert.deepEqual(result, { ok: false, source: 'unavailable' });
  }
});

test('geo.js nearby() actually sends the Overpass query (data= parameter)', async () => {
  stubFetch(geoHandler());
  outbound.length = 0;

  const geo = await import('../services/geo.js');
  const r = await geo.nearby(pool, 'hotel', 48.1447, 17.1402, 8);
  assert.equal(r.ok, true, 'nearby succeeds against the stub');
  assert.ok(r.items.some((i) => i.name === 'Hotel Danube'), 'stub elements are parsed');

  // the built Overpass QL must reach the API: GET ?data=… or POST body data=…
  const req = outbound.find((x) => x.url.includes('/overpass'));
  assert.ok(req, 'an outbound request to the Overpass interpreter was made');
  const wire = decodeURIComponent(`${req.url}&${req.body}`);
  assert.match(wire, /data=/, 'query travels as the data parameter');
  assert.match(wire, /around:1500/, 'the 1.5 km radius query is on the wire');
  assert.match(wire, /\["tourism"="hotel"\]/, 'hotel selector present');
});

test('geo.js route() sends OSRM lon,lat waypoint pairs in travel order', async () => {
  stubFetch(geoHandler());
  outbound.length = 0;

  const geo = await import('../services/geo.js');
  const r = await geo.route(pool, { lat: 48.2082, lon: 16.3738 }, { lat: 48.1447, lon: 17.1402 }, 'driving');
  assert.equal(r.ok, true);
  assert.equal(r.duration_min, 75); // mocked duration 4500 s
  assert.equal(r.distance_km, 80); // mocked distance 80 km

  const req = outbound.find((x) => x.url.includes('/osrm'));
  assert.ok(req, 'osrm request made');
  const m = /\/route\/v1\/driving\/([^?]+)\?/.exec(req.url);
  assert.ok(m, 'osrm route url shape');
  const [a, b] = m[1].split(';');
  assert.equal(a, '16.3738,48.2082', 'first waypoint is origin lon,lat');
  assert.equal(b, '17.1402,48.1447', 'second waypoint is destination lon,lat');
});

test('geo.js route() treats implausible OSRM detours as unavailable', async () => {
  stubFetch((url) => {
    if (String(url).includes('/osrm')) {
      // wrong-way response: 5 000 km for a ~55 km Vienna–Bratislava trip
      return Promise.resolve(Response.json({ code: 'Ok', routes: [{ duration: 6812 * 60, distance: 5_283_800 }] }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  });
  const geo = await import('../services/geo.js');
  const r = await geo.route(pool, { lat: 48.2082, lon: 16.3738 }, { lat: 48.1447, lon: 17.1402 }, 'driving');
  assert.deepEqual(r, { ok: false, source: 'unavailable' });
});

// ---- auth -----------------------------------------------------------------------

test('trip: anonymous requests get 401 everywhere', async () => {
  stubFetch(geoHandler());
  await withServer(createApp({ pool }), async (base) => {
    assert.equal((await call(base, '/api/events/tech-forward/trip/plan', { method: 'POST', body: { origin: 'Vienna', arrival: 'same_day', mode: 'car' } })).status, 401);
    assert.equal((await call(base, '/api/events/tech-forward/trip')).status, 401);
    assert.equal((await call(base, '/api/events/tech-forward/trip/steps')).status, 401);
    assert.equal((await call(base, '/api/events/tech-forward/geo/search?q=Vienna')).status, 401);
    assert.equal((await call(base, '/api/events/tech-forward/trip/stats')).status, 401);
  });
});

// ---- planning with a real tool-calling LLM ----------------------------------------

test('trip: signed-in attendee plans with the LLM tool loop; plan is saved and exported', async () => {
  stubFetch(llmHandler([TOOL_CALL, FINAL_PLAN]));
  outbound.length = 0;

  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    const user = await devLogin(base, 't29.att@example.com', att);

    const res = await call(base, '/api/events/tech-forward/trip/plan', {
      method: 'POST',
      body: { origin: 'Vienna', arrival: 'same_day', mode: 'car' },
      jar: att,
    });
    assert.equal(res.status, 201);
    const trip = await res.json();
    assert.equal(typeof trip.id, 'string');
    assert.equal(trip.generated_by, 'llm');
    assert.ok(trip.summary?.length > 3, 'summary present');
    assert.ok(Array.isArray(trip.legs) && trip.legs.length >= 1, 'at least one leg');
    assert.ok(Array.isArray(trip.checklist) && trip.checklist.length >= 1, 'checklist present');
    assert.equal(trip.legs[0].mode, 'car');
    assert.match(trip.legs[0].depart, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.match(trip.legs[0].arrive, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.equal(trip.input.origin, 'Vienna');

    // the fake LLM saw its tool result for the route call
    const toolMsg = outbound.filter((r) => r.url.includes('llm.test')).length >= 2;
    assert.ok(toolMsg, 'agent loop ran more than one completion');
    // no personal data reached any external API
    for (const req of outbound) {
      const wire = `${req.url} ${req.body}`.toLowerCase();
      assert.equal(wire.includes(user.email), false, 'email never leaves the server');
      if (!req.url.includes('llm.test')) {
        assert.equal(req.headers['user-agent'], 'Evvy/0.1 (event companion)', 'generic User-Agent on geo requests');
      }
    }

    // live steps were recorded for the wizard's progress list
    const steps = await call(base, '/api/events/tech-forward/trip/steps', { jar: att });
    assert.equal(steps.status, 200);
    const stepsBody = await steps.json();
    assert.equal(stepsBody.running, false);
    assert.ok(stepsBody.steps.length >= 4, 'tool steps recorded');
    assert.ok(stepsBody.steps.some((s) => s.tool === 'route'));

    // my latest trip
    const latest = await call(base, '/api/events/tech-forward/trip', { jar: att });
    assert.equal(latest.status, 200);
    const latestBody = await latest.json();
    assert.equal(latestBody.id, trip.id);

    // edit checklist + notes
    const put = await call(base, `/api/events/tech-forward/trip/${trip.id}`, {
      method: 'PUT',
      body: { checklist: [{ text: 'Passport', done: true }, { text: 'Umbrella' }], notes: 'window seat' },
      jar: att,
    });
    assert.equal(put.status, 200);
    const edited = await put.json();
    assert.deepEqual(edited.checklist, [{ text: 'Passport', done: true }, { text: 'Umbrella', done: false }]);
    assert.equal(edited.notes, 'window seat');

    // .ics export
    const ics = await call(base, `/api/events/tech-forward/trip/${trip.id}.ics`, { jar: att });
    assert.equal(ics.status, 200);
    assert.match(ics.headers.get('content-type') ?? '', /text\/calendar/);
    const icsText = await ics.text();
    assert.ok(icsText.startsWith('BEGIN:VCALENDAR'));
    assert.ok(icsText.includes('BEGIN:VEVENT'));
    assert.ok(icsText.includes('SUMMARY:'), 'leg + event summaries present');
    assert.ok(icsText.includes('DTSTART:'), 'timings present');

    // another user cannot touch my trip
    const other = jar();
    await devLogin(base, 't29.other@example.com', other);
    assert.equal((await call(base, `/api/events/tech-forward/trip/${trip.id}`, { method: 'PUT', body: { notes: 'hack' }, jar: other })).status, 404);
    assert.equal((await call(base, `/api/events/tech-forward/trip/${trip.id}.ics`, { jar: other })).status, 404);

    // delete
    const del = await call(base, `/api/events/tech-forward/trip/${trip.id}`, { method: 'DELETE', jar: att });
    assert.equal(del.status, 200);
    const gone = await call(base, '/api/events/tech-forward/trip', { jar: att });
    assert.equal(await gone.json(), null);
  });
});

// ---- deterministic fallback (LLM unreachable) --------------------------------------

test('trip: fallback planner builds the same plan shape when the LLM is unreachable', async () => {
  stubFetch(llmHandler(['unreachable']));

  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, 't29.fallback@example.com', att);

    const res = await call(base, '/api/events/tech-forward/trip/plan', {
      method: 'POST',
      body: { origin: 'Vienna', arrival: 'same_day', mode: 'car' },
      jar: att,
    });
    assert.equal(res.status, 201);
    const trip = await res.json();
    assert.equal(trip.generated_by, 'fallback');
    assert.ok(trip.summary?.length > 3);
    assert.ok(trip.legs.length >= 1);
    assert.ok(trip.checklist.length >= 1);
    // live route data from the mocked OSRM
    assert.equal(trip.legs[0].duration_min, 75);
    assert.equal(trip.legs[0].distance_km, 80);
    assert.equal(trip.legs[0].estimated, false);
    // weather from the mocked Open-Meteo
    assert.equal(trip.weather.summary, 'rain');
    assert.ok(trip.weather.temp_max_c === 22);
    // nearby places from the mocked Overpass
    assert.ok(Array.isArray(trip.food) && trip.food.some((f) => f.name === 'Restaurant U Pramena'));
    // rain on the forecast day -> umbrella in the checklist
    assert.ok(trip.checklist.some((c) => /umbrella|rain/i.test(c.text)));
    assert.ok(trip.sources.includes('osrm'));
  });
});

test('trip: fallback works with every geo API down too (fully offline)', async () => {
  stubFetch(async (url) => {
    if (String(url).includes('llm.test')) throw new Error('connection refused');
    throw new Error('ENOTFOUND');
  });

  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, 't29.offline@example.com', att);
    const res = await call(base, '/api/events/tech-forward/trip/plan', {
      method: 'POST',
      body: { origin: 'Vienna', arrival: 'day_before', mode: 'train' },
      jar: att,
    });
    assert.equal(res.status, 201);
    const trip = await res.json();
    assert.equal(trip.generated_by, 'fallback');
    assert.ok(trip.legs.length >= 1);
    assert.equal(trip.legs[0].estimated, true, 'train leg labelled estimated');
    assert.ok(trip.legs[0].note.toLowerCase().includes('estimated'));
    assert.equal(trip.weather, null);
    assert.ok(trip.legs[0].depart.startsWith('2027-05-11'), 'overnight arrival plans depart the day before');
    assert.ok(Array.isArray(trip.stay));
  });
});

// ---- validation, geo proxy, stats, rate limit ---------------------------------------

test('trip: invalid input -> 400; unknown event -> 404', async () => {
  stubFetch(geoHandler());
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, 't29.valid@example.com', att);
    assert.equal((await call(base, '/api/events/tech-forward/trip/plan', { method: 'POST', body: { origin: '' }, jar: att })).status, 400);
    assert.equal((await call(base, '/api/events/tech-forward/trip/plan', { method: 'POST', body: { origin: 'Vienna', arrival: 'next_week' }, jar: att })).status, 400);
    assert.equal((await call(base, '/api/events/tech-forward/trip/plan', { method: 'POST', body: { origin: 'Vienna', mode: 'hoverboard' }, jar: att })).status, 400);
    assert.equal((await call(base, '/api/events/tech-forward/trip/plan', { method: 'POST', body: { origin: 'Vienna', departAfter: '25:99' }, jar: att })).status, 400);
    assert.equal((await call(base, '/api/events/unknown-event/trip/plan', { method: 'POST', body: { origin: 'Vienna' }, jar: att })).status, 404);
    assert.equal((await call(base, '/api/events/tech-forward/geo/search', { jar: att })).status, 400);
  });
});

test('trip: geo search proxy returns mocked Nominatim results for signed-in users', async () => {
  stubFetch(geoHandler());
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, 't29.geo@example.com', att);
    const res = await call(base, '/api/events/tech-forward/geo/search?q=Vienna', { jar: att });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.results.length >= 1);
    assert.equal(typeof body.results[0].lat, 'number');
  });
});

test('trip: stats are admin-only and expose cities only, never personal data', async () => {
  stubFetch(llmHandler(['unreachable']));
  await withServer(createApp({ pool }), async (base) => {
    // The wiped table makes the FIRST login admin; every later one is an attendee.
    const att = jar();
    await devLogin(base, 't29.stats.admin@example.com', att);
    const attendee = jar();
    await devLogin(base, 't29.stats.att@example.com', attendee);
    for (const origin of ['Vienna, Austria', 'Vienna, Austria', 'Graz, Austria']) {
      await call(base, '/api/events/tech-forward/trip/plan', {
        method: 'POST',
        body: { origin, arrival: 'same_day', mode: 'car' },
        jar: attendee,
      });
    }

    // attendee -> 403
    assert.equal((await call(base, '/api/events/tech-forward/trip/stats', { jar: attendee })).status, 403);

    const res = await call(base, '/api/events/tech-forward/trip/stats', { jar: att });
    assert.equal(res.status, 200);
    const stats = await res.json();
    assert.equal(stats.plans, 3);
    const cities = stats.origins.map((o) => o.city);
    assert.deepEqual(cities, ['Vienna', 'Graz']);
    const wire = JSON.stringify(stats).toLowerCase();
    assert.equal(wire.includes('@'), false, 'no emails in stats');
    assert.equal(wire.includes('user'), false, 'no user references in stats');
  });
});

test('trip: planning is rate-limited to 5 per minute per user', async () => {
  stubFetch(async (url) => {
    if (String(url).includes('llm.test')) throw new Error('connection refused');
    throw new Error('ENOTFOUND');
  });
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    await devLogin(base, 't29.ratelimit@example.com', att);
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const res = await call(base, '/api/events/tech-forward/trip/plan', {
        method: 'POST',
        body: { origin: `City ${i}`, arrival: 'same_day', mode: 'car' },
        jar: att,
      });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
  });
});
