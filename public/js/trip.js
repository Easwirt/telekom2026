/* Evvy — AI trip planner (task 29). Phone-first wizard: origin (with live
   autocomplete through the server's geo proxy), arrival day and mode; the
   agent's tool steps stream in via polling while POST /trip/plan runs; the
   result renders as a leg timeline, weather card, venue map preview, hotel
   and food lists (OpenStreetMap links), an editable checklist and an .ics
   export. Without AI the server's deterministic fallback planner still
   returns a full plan (labelled as estimated where data is missing). */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { DICT } from './i18n/trip.js';

const T = translator(DICT, getLang());
const main = document.getElementById('main');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const MODE_ICONS = { car: '🚗', train: '🚆', plane: '✈️', bus: '🚌', foot: '🚶' };
const STEP_KEYS = {
  geocode: 'stepRoute',
  route: 'stepRoute',
  weather: 'stepWeather',
  'nearby:hotel': 'stepHotels',
  'nearby:restaurant': 'stepFood',
  'nearby:parking': 'stepParking',
  'nearby:transit': 'stepTransit',
  my_agenda: 'stepAgenda',
  event_info: 'stepEvent',
};

const state = {
  user: null,
  slug: null,
  events: [],
  venue: null, // { name, address, lat, lon } from the public event config
  trip: null,
  form: { origin: '', arrival: 'same_day', mode: 'car', departAfter: '' },
  suggestions: [],
  suggestState: '',
  planning: false,
  steps: [],
  pollTimer: null,
  saveMsg: '',
  error: '',
};

// ---------- small render helpers ----------

function osmLink(lat, lon, label) {
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return esc(label);
  return `<a href="https://www.openstreetmap.org/?mlat=${Number(lat)}&mlon=${Number(lon)}#map=17/${Number(lat)}/${Number(lon)}" target="_blank" rel="noopener">${esc(label)}</a>`;
}

function fmtStamp(value) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(String(value ?? ''));
  return m ? `${m[1]} ${m[2]}` : esc(value);
}

function chip(text, cls = '') {
  return text ? `<span class="tag ${cls}">${esc(text)}</span>` : '';
}

// ---------- wizard ----------

function modeChips() {
  const modes = ['car', 'train', 'plane', 'bus', 'foot'];
  return `
    <div class="row wrap" role="group" aria-label="${esc(T('mode'))}">
      ${modes.map((m) => `<button type="button" class="chip ${state.form.mode === m ? 'on' : ''}" data-mode="${m}" aria-pressed="${state.form.mode === m}">${MODE_ICONS[m]} ${esc(T(`mode${m[0].toUpperCase()}${m.slice(1)}`))}</button>`).join('')}
    </div>`;
}

function suggestionsHtml() {
  if (state.suggestState !== 'done') return '';
  if (!state.suggestions.length) return `<p class="small muted">${esc(T('noSuggestions'))}</p>`;
  return `<div class="stack">
    ${state.suggestions.map((s, i) => `<button type="button" class="item" data-sugg="${i}">${esc(s.label)}</button>`).join('')}
  </div>`;
}

function wizardHtml() {
  const f = state.form;
  return `
    <section>
      <h2>${esc(T('wizardTitle'))}</h2>
      <div class="card">
        <p class="muted">${esc(T('wizardHint'))}</p>
        <form id="tripform" class="frow">
          <label class="frow-label" for="origin">${esc(T('origin'))}</label>
          <input id="origin" name="origin" type="text" autocomplete="off" required
                 placeholder="${esc(T('originPlaceholder'))}" value="${esc(f.origin)}" style="min-height:44px">
          <div id="suggbox">${suggestionsHtml()}</div>

          <label class="frow-label" for="arrival">${esc(T('arrival'))}</label>
          <select id="arrival" name="arrival" style="min-height:44px">
            <option value="same_day" ${f.arrival === 'same_day' ? 'selected' : ''}>${esc(T('sameDay'))}</option>
            <option value="day_before" ${f.arrival === 'day_before' ? 'selected' : ''}>${esc(T('dayBefore'))}</option>
          </select>

          <span class="frow-label">${esc(T('mode'))}</span>
          ${modeChips()}

          <label class="frow-label" for="departAfter">${esc(T('departAfter'))}</label>
          <input id="departAfter" name="departAfter" type="time" value="${esc(f.departAfter)}" style="min-height:44px">

          <button class="btn primary block" type="submit">${esc(T('plan'))}</button>
        </form>
      </div>
    </section>`;
}

// ---------- progress list (live agent steps) ----------

function progressHtml() {
  const rows = state.steps.map((s) => {
    const key = s.tool === 'nearby'
      ? (STEP_KEYS[`nearby:${s.args?.kind}`] ?? null)
      : (STEP_KEYS[s.tool] ?? null);
    const label = key ? T(key) : esc(s.tool);
    return `<div class="item steprow">
      <span class="stepdot ${s.ok === false ? 'warn' : 'ok'}" aria-hidden="true"></span>
      <span><strong>${esc(label)}</strong> <span class="muted small">${esc(s.summary ?? '')}</span></span>
    </div>`;
  }).join('');
  return `
    <section id="progress">
      <div class="card">
        <p><strong>${esc(state.planning ? T('working') : T('stepsDone'))}</strong></p>
        <div class="stack">${rows || `<p class="muted">${esc(T('loading'))}</p>`}</div>
      </div>
    </section>`;
}

// ---------- plan rendering ----------

function legsHtml(legs) {
  if (!Array.isArray(legs) || !legs.length) return '';
  return `
    <section>
      <h3>${esc(T('timeline'))}</h3>
      <div class="stack" id="legs">
        ${legs.map((leg) => `
          <div class="item leg">
            <div class="row between wrap">
              <strong>${MODE_ICONS[leg.mode] ?? '•'} ${esc(leg.from)} → ${esc(leg.to)}</strong>
              ${leg.estimated ? chip(T('estimated'), 'warn') : ''}
            </div>
            <div class="row wrap small">
              <span>${esc(T('depart'))}: <strong>${fmtStamp(leg.depart)}</strong></span>
              <span>→</span>
              <span>${esc(T('arriveBy'))}: <strong>${fmtStamp(leg.arrive)}</strong></span>
              ${leg.duration_min != null ? `<span>· ${esc(leg.duration_min)} ${esc(T('min'))}</span>` : ''}
              ${leg.distance_km != null ? `<span>· ${esc(leg.distance_km)} ${esc(T('km'))}</span>` : ''}
            </div>
            ${leg.note ? `<p class="small muted">${esc(leg.note)}</p>` : ''}
          </div>`).join('')}
      </div>
    </section>`;
}

function weatherHtml(weather) {
  if (!weather || !weather.summary) return '';
  return `
    <section>
      <h3>${esc(T('weather'))}</h3>
      <div class="card">
        <div class="row between wrap">
          <strong>🌤 ${esc(weather.summary)}</strong>
          <span>${esc(weather.temp_min_c ?? '–')}–${esc(weather.temp_max_c ?? '–')}°C · ☔ ${esc(weather.precip_prob ?? 0)}%</span>
        </div>
      </div>
    </section>`;
}

function mapHtml(venue) {
  if (!venue || !Number.isFinite(Number(venue.lat)) || !Number.isFinite(Number(venue.lon))) return '';
  const lat = Number(venue.lat);
  const lon = Number(venue.lon);
  // simple static preview: the venue pin on a minimal SVG map, plus the real map link
  const x = 50 + ((lon * 1000) % 20 - 10) / 10;
  const y = 50 - ((lat * 1000) % 20 - 10) / 10;
  return `
    <section>
      <h3>${esc(T('map'))}</h3>
      <div class="card">
        <svg class="tripmap" viewBox="0 0 100 56" role="img" aria-label="${esc(venue.address || venue.name || 'venue')}">
          <rect width="100" height="56" rx="3" fill="var(--soft2)"></rect>
          <path d="M0 20 L100 14 M0 38 L100 44 M20 0 L26 56 M70 0 L64 56" stroke="var(--line2)" stroke-width="1.4" fill="none"></path>
          <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.4" fill="var(--accent)"></circle>
          <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="6.4" fill="none" stroke="var(--accent)" stroke-width="0.8" opacity="0.5"></circle>
          <text x="${x.toFixed(1)}" y="${(y - 8).toFixed(1)}" text-anchor="middle" font-size="4" fill="var(--ink2)">📍 ${esc((venue.name || venue.address || '').slice(0, 24))}</text>
        </svg>
        <a class="btn block" href="https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}" target="_blank" rel="noopener">${esc(T('openMap'))}</a>
      </div>
    </section>`;
}

function placesHtml(title, items) {
  if (!Array.isArray(items) || !items.length) return '';
  return `
    <section>
      <h3>${esc(title)}</h3>
      <div class="stack">
        ${items.map((p) => `
          <div class="item">
            <strong>${osmLink(p.lat, p.lon, p.name)}</strong>
            ${p.distance_m != null ? `<span class="small muted">· ~${Math.round(p.distance_m / 50) * 50} m</span>` : ''}
          </div>`).join('')}
      </div>
    </section>`;
}

function checklistHtml(checklist) {
  if (!Array.isArray(checklist) || !checklist.length) return '';
  return `
    <section>
      <h3>${esc(T('checklist'))}</h3>
      <div class="card stack" id="checklist">
        ${checklist.map((item, i) => `
          <label class="checkrow">
            <input type="checkbox" data-check="${i}" ${item.done ? 'checked' : ''}>
            <span>${esc(item.text)}</span>
          </label>`).join('')}
      </div>
    </section>`;
}

function planHtml(trip) {
  const plan = trip.plan ?? trip;
  const when = trip.created_at ? new Date(trip.created_at).toLocaleString() : '';
  const via = plan.generated_by === 'llm' ? T('viaLlm') : T('viaFallback');
  return `
    <section>
      <div class="row between wrap">
        <h3>${esc(T('latestTrip'))}</h3>
        ${when ? `<span class="small muted">${esc(T('oldPlan'))} ${esc(when)}</span>` : ''}
      </div>
      <div class="card hero">
        <p>${esc(plan.summary ?? '')}</p>
        <p class="small muted">${esc(T('via'))}: ${esc(via)}</p>
        ${trip.id ? `<div class="row wrap">
          <a class="btn primary" href="/api/events/${encodeURIComponent(state.slug)}/trip/${encodeURIComponent(trip.id)}.ics" download>${esc(T('addToCalendar'))}</a>
          <button class="btn" id="replanBtn">${esc(T('replan'))}</button>
          <button class="btn" id="deleteBtn">${esc(T('delete'))}</button>
        </div>` : ''}
      </div>
    </section>
    ${(plan.warnings ?? []).length ? `
    <section>
      <h3>${esc(T('warnings'))}</h3>
      <div class="card">${(plan.warnings ?? []).map((w) => `<p class="small">⚠️ ${esc(w)}</p>`).join('')}</div>
    </section>` : ''}
    ${legsHtml(plan.legs)}
    ${weatherHtml(plan.weather)}
    ${mapHtml(state.venue)}
    ${placesHtml(T('stay'), plan.stay)}
    ${placesHtml(T('food'), plan.food)}
    ${checklistHtml(plan.checklist)}
    ${trip.id ? `
    <section>
      <h3>${esc(T('notes'))}</h3>
      <div class="card">
        <textarea id="notes" class="note" placeholder="${esc(T('notesPlaceholder'))}">${esc(plan.notes ?? '')}</textarea>
        <div class="row between wrap">
          <button class="btn" id="saveNotes">${esc(T('save'))}</button>
          <span class="small" id="savemsg" role="status">${esc(state.saveMsg)}</span>
        </div>
      </div>
    </section>` : ''}`;
}

function renderApp() {
  const picker = state.events.length > 1
    ? `<label class="small" for="eventpick">${esc(T('pickEvent'))}</label>
       <select id="eventpick" style="min-height:44px">
         ${state.events.map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
       </select>`
    : '';
  main.innerHTML = `
    ${picker}
    ${state.error ? `<div class="card"><p>⚠️ ${esc(state.error)}</p></div>` : ''}
    ${state.planning || state.steps.length ? progressHtml() : ''}
    ${wizardHtml()}
    ${state.trip ? planHtml(state.trip) : `<p class="muted">${esc(T('noTrip'))}</p>`}`;
  wireApp();
}

// ---------- interactions ----------

function wireApp() {
  const pick = document.getElementById('eventpick');
  if (pick) pick.onchange = () => { location.href = `/trip.html?event=${encodeURIComponent(pick.value)}`; };

  const origin = document.getElementById('origin');
  if (origin) {
    origin.oninput = () => {
      state.form.origin = origin.value;
      queueSuggest(origin.value);
    };
  }
  for (const btn of main.querySelectorAll('[data-sugg]')) {
    btn.onclick = () => {
      const s = state.suggestions[Number(btn.dataset.sugg)];
      if (!s) return;
      state.form.origin = s.label.split(',').slice(0, 2).join(',');
      state.suggestions = [];
      state.suggestState = '';
      const input = document.getElementById('origin');
      if (input) input.value = state.form.origin;
      renderApp();
      document.getElementById('arrival')?.focus();
    };
  }
  for (const chipBtn of main.querySelectorAll('[data-mode]')) {
    chipBtn.onclick = () => {
      state.form.mode = chipBtn.dataset.mode;
      renderApp();
    };
  }
  const arrival = document.getElementById('arrival');
  if (arrival) arrival.onchange = () => { state.form.arrival = arrival.value; };
  const departAfter = document.getElementById('departAfter');
  if (departAfter) departAfter.onchange = () => { state.form.departAfter = departAfter.value; };

  const form = document.getElementById('tripform');
  if (form) form.onsubmit = (e) => { e.preventDefault(); startPlanning(); };

  const replan = document.getElementById('replanBtn');
  if (replan) replan.onclick = () => {
    const f = state.trip?.input ?? {};
    state.form = { origin: f.origin ?? state.form.origin, arrival: f.arrival ?? 'same_day', mode: f.mode ?? 'car', departAfter: f.departAfter ?? '' };
    state.trip = null;
    state.steps = [];
    renderApp();
    window.scrollTo(0, 0);
  };

  const del = document.getElementById('deleteBtn');
  if (del) del.onclick = async () => {
    try {
      await api(`/api/events/${encodeURIComponent(state.slug)}/trip/${encodeURIComponent(state.trip.id)}`, { method: 'DELETE' });
      state.trip = null;
      state.steps = [];
      renderApp();
    } catch { /* keep the plan visible */ }
  };

  for (const box of main.querySelectorAll('[data-check]')) {
    box.onchange = async () => {
      const idx = Number(box.dataset.check);
      const checklist = (state.trip?.plan?.checklist ?? state.trip?.checklist ?? []).map((item, i) => ({
        text: item.text,
        done: i === idx ? box.checked : Boolean(item.done),
      }));
      await saveTrip({ checklist });
    };
  }

  const saveNotes = document.getElementById('saveNotes');
  if (saveNotes) saveNotes.onclick = async () => {
    const notes = document.getElementById('notes')?.value ?? '';
    await saveTrip({ notes });
  };
}

async function saveTrip(body) {
  if (!state.trip?.id) return;
  try {
    const updated = await api(`/api/events/${encodeURIComponent(state.slug)}/trip/${encodeURIComponent(state.trip.id)}`, {
      method: 'PUT',
      body,
    });
    state.trip = updated;
    state.saveMsg = T('saved');
    renderApp();
  } catch {
    state.saveMsg = T('errorGeneric');
    const msg = document.getElementById('savemsg');
    if (msg) msg.textContent = state.saveMsg;
  }
}

// ---------- autocomplete ----------

let suggestTimer = null;
function queueSuggest(q) {
  clearTimeout(suggestTimer);
  if (!q || q.trim().length < 3) {
    state.suggestions = [];
    state.suggestState = '';
    const box = document.getElementById('suggbox');
    if (box) box.innerHTML = '';
    return;
  }
  suggestTimer = setTimeout(async () => {
    state.suggestState = 'loading';
    try {
      const r = await api(`/api/events/${encodeURIComponent(state.slug)}/geo/search?q=${encodeURIComponent(q.trim())}`);
      state.suggestions = Array.isArray(r.results) ? r.results : [];
      state.suggestState = 'done';
    } catch {
      state.suggestions = [];
      state.suggestState = 'done';
    }
    const box = document.getElementById('suggbox');
    if (box) { box.innerHTML = suggestionsHtml(); wireApp(); }
  }, 350);
}

// ---------- planning ----------

async function pollSteps() {
  try {
    const r = await api(`/api/events/${encodeURIComponent(state.slug)}/trip/steps`);
    state.steps = Array.isArray(r.steps) ? r.steps : [];
    if (state.planning) {
      const prog = document.getElementById('progress');
      if (prog) prog.outerHTML = progressHtml();
    }
  } catch { /* polling is best-effort */ }
}

async function startPlanning() {
  if (state.planning) return;
  state.planning = true;
  state.error = '';
  state.steps = [];
  state.trip = null;
  state.form.origin = document.getElementById('origin')?.value ?? state.form.origin;
  state.form.departAfter = document.getElementById('departAfter')?.value ?? '';
  state.suggestions = [];
  state.suggestState = '';
  renderApp();
  window.scrollTo(0, 0);
  state.pollTimer = setInterval(pollSteps, 1200);

  const body = {
    origin: state.form.origin,
    arrival: state.form.arrival,
    mode: state.form.mode,
  };
  if (state.form.departAfter) body.departAfter = state.form.departAfter;
  body.lang = getLang();

  try {
    const trip = await api(`/api/events/${encodeURIComponent(state.slug)}/trip/plan`, { method: 'POST', body });
    state.trip = trip;
  } catch (err) {
    state.error = err instanceof ApiError && err.status === 429 ? T('rateLimited') : T('errorGeneric');
    state.steps = [];
  } finally {
    state.planning = false;
    clearInterval(state.pollTimer);
    state.error = state.trip ? '' : (state.error ?? '');
    await pollSteps();
    renderApp();
    window.scrollTo(0, 0);
  }
}

// ---------- login / errors ----------

function renderError(text) {
  main.innerHTML = `<div class="card"><p class="muted">${esc(text)}</p><a class="btn block" href="/hub.html">${esc(T('backHub'))}</a></div>`;
}

function renderLogin() {
  main.innerHTML = `
    <div class="card login">
      <p class="muted">${esc(T('signInNeeded'))}</p>
      <form id="loginform" class="login-form">
        <input type="email" name="email" placeholder="${esc(T('emailLabel'))}" autocomplete="email" inputmode="email" required>
        <button class="btn primary block" type="submit">${esc(T('sendLink'))}</button>
      </form>
      <div id="loginmsg" class="small" role="status" style="min-height:18px"></div>
      <button id="devbtn" class="btn block" hidden>🛠 ${esc(T('devLogin'))}</button>
      <a class="btn block" href="/">Evvy</a>
    </div>`;
  const form = document.getElementById('loginform');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const m = document.getElementById('loginmsg');
    if (!isEmail(form.email.value)) { m.textContent = T('errorGeneric'); return; }
    try {
      await api('/api/auth/request', { method: 'POST', body: { email: form.email.value.trim() } });
      m.textContent = T('linkSent');
    } catch {
      m.textContent = T('errorGeneric');
    }
  };
  devLoginAvailable().then((ok) => {
    if (!ok) return;
    const btn = document.getElementById('devbtn');
    btn.hidden = false;
    btn.onclick = async () => {
      try {
        await devLogin(isEmail(form.email.value) ? form.email.value.trim() : 'att@example.com');
        location.reload();
      } catch {
        document.getElementById('loginmsg').textContent = T('errorGeneric');
      }
    };
  });
}

// ---------- boot ----------

async function boot() {
  document.title = `Evvy — ${T('title')}`;
  document.getElementById('pageTitle').textContent = T('title');
  const langBtn = document.getElementById('langBtn');
  langBtn.textContent = getLang().toUpperCase();
  langBtn.onclick = () => {
    setLang(nextLang(getLang()));
    location.reload();
  };

  main.innerHTML = `<p class="muted">${esc(T('loading'))}</p>`;
  try {
    state.user = await getSession();
  } catch { state.user = null; }
  if (!state.user) return renderLogin();

  try {
    state.slug = new URLSearchParams(location.search).get('event');
    state.events = await api('/api/events');
    if (!state.slug) state.slug = state.events[0]?.slug;
    if (!state.slug) return renderError(T('notFound'));

    // venue coordinates for the map preview (public config)
    try {
      const cfg = await api(`/api/events/${encodeURIComponent(state.slug)}/config`);
      const v = cfg?.event?.venue;
      state.venue = v && typeof v === 'object' ? v : (typeof v === 'string' ? { address: v } : null);
    } catch { state.venue = null; }

    state.trip = await api(`/api/events/${encodeURIComponent(state.slug)}/trip`);
    if (state.trip?.input) {
      state.form = {
        origin: state.trip.input.origin ?? '',
        arrival: state.trip.input.arrival ?? 'same_day',
        mode: state.trip.input.mode ?? 'car',
        departAfter: state.trip.input.departAfter ?? '',
      };
    }
    renderApp();
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return renderError(T('notFound'));
    renderError(err.message || T('errorGeneric'));
  }
}

boot();
