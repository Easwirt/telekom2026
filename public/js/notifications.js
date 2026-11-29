/* Evvy — notification center (task 16). Bell page: inbox with mark-read,
   quiet-by-default category preferences, profile visibility, and an optional
   browser Notification opt-in (no web-push). New notifications arrive over
   the shared /ws socket ({type:'notification'}). */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { DICT } from './i18n/notifications.js';

const T = translator(DICT, getLang());

const main = document.getElementById('main');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const PREF_ROWS = [
  { key: 'notify_schedule', label: 'prefSchedule', hint: 'prefScheduleHint' },
  { key: 'notify_reminders', label: 'prefReminders', hint: 'prefRemindersHint' },
  { key: 'notify_workshops', label: 'prefWorkshops', hint: 'prefWorkshopsHint' },
  { key: 'notify_general', label: 'prefGeneral', hint: 'prefGeneralHint' },
  { key: 'profile_visible', label: 'prefProfile', hint: 'prefProfileHint' },
];

const KIND_KEY = {
  schedule: 'kindSchedule',
  reminder: 'kindReminder',
  workshop: 'kindWorkshop',
  general: 'kindGeneral',
  ops: 'kindOps',
};

let state = { user: null, slug: null, prefs: null, notifications: [], ws: null };

function timeLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function notifRow(n) {
  const unread = !n.read_at;
  const kind = KIND_KEY[n.kind] ? T(KIND_KEY[n.kind]) : esc(n.kind);
  const body = n.body ? `<p class="muted">${esc(n.body)}</p>` : '';
  const link = n.link ? `<a class="small" href="${esc(n.link)}">${esc(n.link)}</a>` : '';
  return `
    <div class="item notif ${unread ? 'unread' : ''}" data-id="${esc(n.id)}">
      <div class="row between wrap">
        <span class="tag ${unread ? 'ok' : ''}">${esc(unread ? T('unread') : kind)}</span>
        <span class="small muted">${esc(timeLabel(n.created_at))}</span>
      </div>
      <strong>${esc(n.title)}</strong>
      ${body}${link}
      ${unread ? `<div class="row"><button class="btn small-btn" data-read="${esc(n.id)}">${esc(T('markRead'))}</button></div>` : ''}
    </div>`;
}

function renderInbox() {
  const list = state.notifications.map(notifRow).join('');
  const unreadCount = state.notifications.filter((n) => !n.read_at).length;
  return `
    <section>
      <div class="row between wrap">
        <h3>${esc(T('inbox'))}</h3>
        ${unreadCount > 0 ? `<button id="markAll" class="btn">${esc(T('markAllRead'))} (${unreadCount})</button>` : ''}
      </div>
      ${state.notifications.length === 0
        ? `<div class="card flat"><p class="muted">${esc(T('empty'))}</p></div>`
        : `<div class="stack">${list}</div>`}
    </section>`;
}

function switchRow(row, prefs) {
  const on = Boolean(prefs[row.key]);
  return `
    <div class="switchrow">
      <span class="lbl"><strong>${esc(T(row.label))}</strong><small>${esc(T(row.hint))}</small></span>
      <button class="switch" role="switch" aria-checked="${on}" data-key="${row.key}"
              aria-label="${esc(T(row.label))}" title="${esc(on ? T('on') : T('off'))}"></button>
    </div>`;
}

function renderPrefs(prefs) {
  return `
    <section>
      <h3>${esc(T('prefs'))}</h3>
      <div class="card">
        <p class="muted">${esc(T('prefsHint'))}</p>
        ${PREF_ROWS.map((row) => switchRow(row, prefs)).join('<hr class="sep">')}
      </div>
    </section>`;
}

function renderBrowserBlock() {
  if (!('Notification' in window)) {
    return `<p class="muted">${esc(T('browserUnsupported'))}</p>`;
  }
  if (!window.isSecureContext) {
    return `<p class="muted">${esc(T('browserSecure'))}</p>`;
  }
  if (Notification.permission === 'granted') {
    return `<p class="muted">${esc(T('browserEnabled'))}</p>`;
  }
  if (Notification.permission === 'denied') {
    return `<p class="muted">${esc(T('browserDenied'))}</p>`;
  }
  return `<button id="browserBtn" class="btn">${esc(T('browserEnable'))}</button>`;
}

function renderEventPicker(events) {
  if (!events || events.length < 2) return '';
  return `
    <label class="small" for="eventpick">${esc(T('pickEvent'))}</label>
    <select id="eventpick">
      ${events.map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
    </select>`;
}

function renderApp() {
  main.innerHTML = `
    ${renderEventPicker(state.events)}
    <p class="muted">${esc(T('quietHint'))}</p>
    ${renderInbox()}
    ${renderPrefs(state.prefs)}
    <section>
      <h3>${esc(T('browser'))}</h3>
      <div class="card">
        <p class="muted">${esc(T('browserHint'))}</p>
        <div id="browserBlock">${renderBrowserBlock()}</div>
        <p class="small muted" id="liveHint">${esc(T('liveOn'))}</p>
      </div>
    </section>`;
  wireApp();
}

function wireApp() {
  const pick = document.getElementById('eventpick');
  if (pick) {
    pick.onchange = () => {
      location.href = `/notifications.html?event=${encodeURIComponent(pick.value)}`;
    };
  }

  for (const btn of main.querySelectorAll('[data-read]')) {
    btn.onclick = () => markRead(btn.dataset.read);
  }
  const markAll = document.getElementById('markAll');
  if (markAll) {
    markAll.onclick = async () => {
      const unread = state.notifications.filter((n) => !n.read_at);
      for (const n of unread) await markRead(n.id, { rerender: false });
      renderApp();
    };
  }

  for (const sw of main.querySelectorAll('.switch')) {
    sw.onclick = async () => {
      const key = sw.dataset.key;
      const nextVal = sw.getAttribute('aria-checked') !== 'true';
      sw.setAttribute('aria-checked', String(nextVal));
      try {
        state.prefs = await api('/api/me/prefs', { method: 'PUT', body: { [key]: nextVal } });
      } catch {
        sw.setAttribute('aria-checked', String(!nextVal)); // revert on failure
      }
    };
  }

  const browserBtn = document.getElementById('browserBtn');
  if (browserBtn) {
    browserBtn.onclick = async () => {
      try {
        await Notification.requestPermission();
      } catch { /* ignore */ }
      const block = document.getElementById('browserBlock');
      if (block) block.innerHTML = renderBrowserBlock();
      wireApp(); // re-wire: the block may now show a different state
    };
  }
}

async function markRead(id, { rerender = true } = {}) {
  try {
    const updated = await api(`/api/events/${encodeURIComponent(state.slug)}/notifications/${id}/read`, { method: 'POST', body: {} });
    const idx = state.notifications.findIndex((n) => n.id === id);
    if (idx >= 0) state.notifications[idx] = updated;
    if (rerender) renderApp();
  } catch { /* leave unread on failure */ }
}

function browserNotify(n) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification(n.title ?? T('title'), { body: n.body ?? '', tag: n.id });
  } catch { /* some browsers require a service worker — ignore */ }
}

function connectWs() {
  if (!state.user || state.ws) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'join', room: `user:${state.user.id}` }));
  };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg?.type !== 'notification' || !msg.payload?.notification) return;
    const n = msg.payload.notification;
    if (state.notifications.some((x) => x.id === n.id)) return;
    state.notifications.unshift(n);
    if (document.getElementById('markAll') || state.notifications.length === 1) renderApp();
    else main.querySelector('.stack')?.insertAdjacentHTML('afterbegin', notifRow(n));
    browserNotify(n);
  };
  ws.onclose = () => {
    state.ws = null;
    setTimeout(connectWs, 5000); // reconnect quietly
  };
}

function renderError(text) {
  main.innerHTML = `<div class="card"><p class="muted">${esc(text)}</p><a class="btn block" href="/hub.html">Hub</a></div>`;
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
    if (!state.slug) {
      state.events = await api('/api/events');
      state.slug = state.events[0]?.slug;
    }
    if (!state.slug) return renderError(T('notFound'));
    const slug = encodeURIComponent(state.slug);
    const [notifications, prefs] = await Promise.all([
      api(`/api/events/${slug}/notifications`),
      api('/api/me/prefs'),
    ]);
    state.notifications = Array.isArray(notifications) ? notifications : [];
    state.prefs = prefs;
    renderApp();
    connectWs();
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return renderError(T('notFound'));
    renderError(err.message || T('errorGeneric'));
  }
}

boot();
