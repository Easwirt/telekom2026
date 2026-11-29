/* Evvy — registration desk for organizer/staff (task 18). ES module, no
   build step. Tabs: Search (live search + status + check-in), Walk-in
   (manual registration with ticket code), Sessions (capacity bars +
   waitlist counts), Attendees (list + CSV export). Staff/admin only. */
import { getLang, setLang, nextLang, translator, api } from './i18n.js';
import { STAFF_DICT } from './i18n/staff.js';
import { devLogin, devLoginAvailable } from './auth.js';

const state = {
  lang: getLang(),
  me: null,
  slug: new URLSearchParams(location.search).get('event') || '',
  events: [],
  tab: 'search',
  q: '',
  results: [],
  searched: false,
  walkInResult: null,
  sessionRows: [],
  attendees: [],
  busy: false,
  error: null,
  devAvailable: false,
};

const $main = document.getElementById('main');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');

// translator() returns a function; wrap it so `T.key` property access works.
const t = () => {
  const f = translator(STAFF_DICT, state.lang);
  return new Proxy({}, { get: (_, k) => f(String(k)) });
};
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const statusKey = (status) =>
  ({ registered: 'statusRegistered', cancelled: 'statusCancelled', checked_in: 'statusCheckedIn' }[status] ?? 'statusRegistered');

function statusBadge(status) {
  const T = t();
  const cls = status === 'checked_in' ? 'ok' : status === 'cancelled' ? 'bad' : '';
  return `<span class="badge ${cls}">${T[statusKey(status)]}</span>`;
}

function isStaff() {
  return state.me && (state.me.role === 'staff' || state.me.role === 'admin');
}

/* ---------- rendering ---------- */

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = T.title;

  const tabs = ['search', 'walkin', 'sessions', 'attendees']
    .map((tab) => `<button class="chip" data-tab="${tab}" aria-pressed="${state.tab === tab}">${T[`tab${tab[0].toUpperCase()}${tab.slice(1)}`]}</button>`)
    .join('<span style="width:4px"></span>');

  let body = '';
  if (state.error === 'unauthorized' || (state.me && !isStaff())) {
    body = `
      <div class="card" style="border-color:var(--warn)">
        <p>${T.staffOnly}</p>
        <a class="btn primary block" href="/register.html" style="text-align:center;text-decoration:none">${T.signIn}</a>
        ${state.devAvailable ? `
          <form id="devForm" class="field" style="margin-top:8px">
            <label for="devEmail">${T.devHint}</label>
            <input id="devEmail" type="email" inputmode="email" autocomplete="email" placeholder="staff@example.com">
            <button class="btn block" type="submit">${T.devHint}</button>
          </form>` : ''}
      </div>`;
  } else if (state.error) {
    body = `<div class="card" style="border-color:var(--bad)"><p>${esc(state.error)}</p></div>`;
  } else {
    const eventOptions = state.events
      .map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`)
      .join('');
    body = `
      <div class="card">
        <label for="eventSel">${T.event}</label>
        <select id="eventSel">${eventOptions || '<option>—</option>'}</select>
        <div class="row" style="flex-wrap:wrap;min-height:44px">${tabs}</div>
      </div>
      ${renderTab()}`;
  }
  $main.innerHTML = `${body}<p class="muted" style="text-align:center">${T.poweredBy}</p>`;
}

function renderTab() {
  const T = t();
  if (state.tab === 'search') {
    const rows = state.results.map((r) => `
      <div class="row between" style="min-height:44px;border-top:1px solid var(--line);padding-top:8px">
        <div style="min-width:0">
          <strong>${esc(r.name || '—')}</strong> ${r.walk_in ? `<span class="tag">${T.walkInTag}</span>` : ''}
          <div class="small muted" style="overflow-wrap:anywhere">${esc(r.email)} · <span style="font-family:ui-monospace,Menlo,monospace">${esc(r.ticket_code)}</span></div>
        </div>
        <div class="row" style="flex-wrap:nowrap">
          ${statusBadge(r.status)}
          ${r.status === 'registered' ? `<button class="btn" data-checkin="${esc(r.id)}">${T.checkIn}</button>` : ''}
          ${r.status === 'checked_in' ? `<button class="btn ghost" data-undo="${esc(r.id)}">${T.undoCheckIn}</button>` : ''}
        </div>
      </div>`).join('');
    return `
      <div class="card" id="searchCard">
        <label for="search">${T.searchLabel}</label>
        <input id="search" type="search" autocomplete="off" placeholder="${T.searchPlaceholder}" value="${esc(state.q)}">
        ${state.searched ? `<p class="small muted">${state.results.length} ${T.resultsCount}</p>` : ''}
        ${rows || (state.searched ? `<p class="muted">${T.noResults}</p>` : '')}
      </div>`;
  }
  if (state.tab === 'walkin') {
    const w = state.walkInResult;
    return `
      <form class="card" id="walkInForm">
        <strong>${T.walkInTitle}</strong>
        <span class="muted small">${T.walkInHint}</span>
        <label for="wName">${T.nameLabel}</label>
        <input id="wName" type="text" autocomplete="name" required maxlength="200">
        <label for="wEmail">${T.emailLabel}</label>
        <input id="wEmail" type="email" inputmode="email" autocomplete="email" required>
        <button class="btn primary block" type="submit" ${state.busy ? 'disabled' : ''}>${T.walkInCreate}</button>
      </form>
      ${w ? `
      <div class="card ${w.created ? 'hero' : 'warn'}">
        <strong>${w.created ? '✓ ' + T.walkInCreated : '⚠ ' + T.walkInExists}</strong>
        <strong style="font-family:ui-monospace,Menlo,monospace;font-size:18px;letter-spacing:.04em">${esc(w.ticket_code)}</strong>
        <span class="small muted">${esc(w.name)} · ${esc(w.email)}</span>
        <button class="btn block" id="walkInAgain">${T.another}</button>
      </div>` : ''}`;
  }
  if (state.tab === 'sessions') {
    const rows = state.sessionRows.map((s) => {
      const cap = s.capacity;
      const pct = cap ? Math.min(100, Math.round((s.confirmed / cap) * 100)) : 0;
      const accessLabel = s.access === 'invite' ? T.inviteAccess : s.access === 'optional' ? T.optionalAccess : T.openAccess;
      return `
        <div class="card flat">
          <div class="row between" style="min-height:44px">
            <div style="min-width:0">
              <strong>${esc(s.title)}</strong>
              <div class="small muted">${esc(s.start)}–${esc(s.end)}${s.room ? ' · ' + esc(s.room) : ''} · ${accessLabel}</div>
            </div>
            <div class="row" style="flex-wrap:nowrap">
              ${s.waitlist ? `<span class="badge warn">${T.waitlist}: ${Number(s.waitlist)}</span>` : ''}
            </div>
          </div>
          ${cap ? `
            <span class="meter"><span class="bar"><span style="width:${pct}%"></span></span>
              <strong>${Number(s.confirmed)}/${cap}</strong></span>`
          : `<span class="small muted">${T.noLimit} · ${Number(s.confirmed)} ${T.confirmed.toLowerCase()}</span>`}
        </div>`;
    }).join('');
    return `<div class="card"><strong>${T.sessionsTitle}</strong><span class="muted small">${T.sessionsHint}</span></div>
      ${rows || `<div class="card"><p class="muted">${T.loading}</p></div>`}`;
  }
  // attendees
  const rows = state.attendees.map((r) => `
    <div class="row between" style="min-height:44px;border-top:1px solid var(--line);padding-top:8px">
      <div style="min-width:0">
        <strong>${esc(r.name || '—')}</strong> ${r.walk_in ? `<span class="tag">${T.walkInTag}</span>` : ''}
        <div class="small muted" style="overflow-wrap:anywhere">${esc(r.email)}</div>
      </div>
      ${statusBadge(r.status)}
    </div>`).join('');
  return `
    <div class="card">
      <div class="row between">
        <strong>${T.attendeesTitle}</strong>
        <a class="btn" href="/api/events/${encodeURIComponent(state.slug)}/registrations.csv" download>${T.downloadCsv}</a>
      </div>
      <span class="muted small">${T.attendeesHint}</span>
      <span class="small muted">${state.attendees.length} ${T.resultsCount}</span>
    </div>
    ${rows ? `<div class="card">${rows}</div>` : `<div class="card"><p class="muted">${T.noResults}</p></div>`}`;
}

/* ---------- data ---------- */

async function loadWhoAmI() {
  try {
    state.me = (await api('/api/auth/me')).user;
  } catch {
    state.me = null;
    state.error = 'unauthorized';
  }
  try {
    state.devAvailable = await devLoginAvailable();
  } catch {
    state.devAvailable = false;
  }
}

async function loadEvents() {
  state.events = await api('/api/events');
  if (!state.slug && state.events.length) state.slug = state.events[0].slug;
  if (!state.events.some((e) => e.slug === state.slug) && state.events.length) state.slug = state.events[0].slug;
}

async function loadTabData() {
  if (state.error || !isStaff() || !state.slug) return;
  const slug = encodeURIComponent(state.slug);
  try {
    if (state.tab === 'search') await runSearch();
    if (state.tab === 'sessions') state.sessionRows = await api(`/api/events/${slug}/sessions/signups`);
    if (state.tab === 'attendees') state.attendees = await api(`/api/events/${slug}/registrations`);
  } catch (err) {
    if (err.status === 401 || err.status === 403) state.error = 'unauthorized';
    else state.error = t().errorGeneric;
  }
}

let searchTimer = null;
async function runSearch() {
  const slug = encodeURIComponent(state.slug);
  state.results = await api(`/api/events/${slug}/registrations?q=${encodeURIComponent(state.q)}`);
  state.searched = true;
}

async function setRegistrationStatus(id, status) {
  const slug = encodeURIComponent(state.slug);
  await api(`/api/events/${slug}/registrations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { status },
  });
  await runSearch();
  render();
}

async function walkInSubmit(form) {
  const T = t();
  state.busy = true;
  render();
  try {
    const name = form.querySelector('#wName')?.value?.trim();
    const email = form.querySelector('#wEmail')?.value?.trim();
    state.walkInResult = await api(`/api/events/${encodeURIComponent(state.slug)}/registrations/walk-in`, {
      method: 'POST',
      body: { name, email },
    });
  } catch (err) {
    state.walkInResult = null;
    state.error = err.status === 400 ? t().errorGeneric : t().errorGeneric;
  }
  state.busy = false;
  render();
}

/* ---------- events ---------- */

document.addEventListener('click', (e) => {
  if (e.target.closest('#langBtn')) {
    state.lang = nextLang(state.lang);
    setLang(state.lang);
    render();
    return;
  }
  const tab = e.target.closest('[data-tab]');
  if (tab) {
    state.tab = tab.dataset.tab;
    state.error = null;
    loadTabData().finally(render);
    return;
  }
  const checkin = e.target.closest('[data-checkin]');
  if (checkin) setRegistrationStatus(checkin.dataset.checkin, 'checked_in').catch(() => { state.error = t().errorGeneric; render(); });
  const undo = e.target.closest('[data-undo]');
  if (undo) setRegistrationStatus(undo.dataset.undo, 'registered').catch(() => { state.error = t().errorGeneric; render(); });
  if (e.target.closest('#walkInAgain')) {
    state.walkInResult = null;
    render();
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'search') {
    state.q = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      try {
        await runSearch();
        // Re-render only the search card (never the nav card with the event
        // selector and tabs) to keep typing focus.
        const card = $main.querySelector('#searchCard');
        if (card) {
          const T = t();
          const rows = state.results.map((r) => `
            <div class="row between" style="min-height:44px;border-top:1px solid var(--line);padding-top:8px">
              <div style="min-width:0">
                <strong>${esc(r.name || '—')}</strong> ${r.walk_in ? `<span class="tag">${T.walkInTag}</span>` : ''}
                <div class="small muted" style="overflow-wrap:anywhere">${esc(r.email)} · <span style="font-family:ui-monospace,Menlo,monospace">${esc(r.ticket_code)}</span></div>
              </div>
              <div class="row" style="flex-wrap:nowrap">
                ${statusBadge(r.status)}
                ${r.status === 'registered' ? `<button class="btn" data-checkin="${esc(r.id)}">${T.checkIn}</button>` : ''}
                ${r.status === 'checked_in' ? `<button class="btn ghost" data-undo="${esc(r.id)}">${T.undoCheckIn}</button>` : ''}
              </div>
            </div>`).join('');
          card.innerHTML = `
            <label for="search">${T.searchLabel}</label>
            <input id="search" type="search" autocomplete="off" placeholder="${T.searchPlaceholder}" value="${esc(state.q)}">
            <p class="small muted">${state.results.length} ${T.resultsCount}</p>
            ${rows || `<p class="muted">${T.noResults}</p>`}`;
          card.querySelector('#search').focus();
        }
      } catch { /* transient */ }
    }, 300);
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'eventSel') {
    state.slug = e.target.value;
    state.results = [];
    state.searched = false;
    state.sessionRows = [];
    state.attendees = [];
    loadTabData().finally(render);
  }
});

document.addEventListener('submit', (e) => {
  if (e.target.id === 'walkInForm') {
    e.preventDefault();
    walkInSubmit(e.target);
  }
  if (e.target.id === 'devForm') {
    e.preventDefault();
    const email = e.target.querySelector('#devEmail')?.value?.trim();
    if (!email) return;
    devLogin(email, 'staff')
      .then(async () => {
        state.error = null;
        await loadWhoAmI();
        if (isStaff()) await loadEvents().catch(() => {});
        await loadTabData();
      })
      .catch(() => { state.error = t().errorGeneric; })
      .finally(render);
  }
});

(async function init() {
  render();
  await loadWhoAmI();
  if (state.error === 'unauthorized') { render(); return; }
  try {
    await loadEvents();
    await loadTabData();
  } catch (err) {
    state.error = err.status === 401 || err.status === 403 ? 'unauthorized' : t().errorGeneric;
  }
  render();
})();
