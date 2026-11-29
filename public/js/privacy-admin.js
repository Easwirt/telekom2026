/* Evvy — organizer privacy console (task 26). Admin-only: the GDPR deletion
   request queue (execute = full erasure / reject), per-event retention windows
   + a manual purge run (dry run first), active login sessions with revoke,
   the security audit log, and per-event JSON backups. Backups are a clearly
   labelled MOCK (manual download + scripts/backup.sh; no scheduler).
   EN/SK/DE strings live in i18n/privacy.js. */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { PRIVACY_I18N } from './i18n/privacy.js';

const TABS = ['requests', 'retention', 'sessions', 'audit', 'backup'];

const state = {
  lang: getLang(),
  me: null,
  devAvailable: false,
  tab: 'requests',
  requests: [],
  events: [],
  sessions: [],
  audit: [],
  purgeResult: null,
  loaded: {},
  busy: false,
};

const main = document.getElementById('main');
const langBtn = document.getElementById('langBtn');
const refreshBtn = document.getElementById('refreshBtn');
const titleEl = document.getElementById('pageTitle');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const t = () => {
  const f = translator(PRIVACY_I18N, state.lang);
  return new Proxy({}, { get: (_, k) => f(String(k)) });
};

const isAdmin = () => state.me?.role === 'admin';

/* ---------- toast ---------- */

let toastTimer = null;
function toast(text) {
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 3200);
}

/* ---------- data loading ---------- */

async function loadTab(force = false) {
  const tab = state.tab;
  if (!force && state.loaded[tab]) return;
  if (tab === 'requests') {
    state.requests = await api('/api/admin/deletion-requests');
  } else if (tab === 'retention') {
    state.events = await api('/api/platform/overview');
  } else if (tab === 'sessions') {
    state.sessions = await api('/api/admin/sessions');
  } else if (tab === 'audit') {
    state.audit = await api('/api/admin/audit?limit=200');
  } else if (tab === 'backup') {
    state.events = await api('/api/platform/overview');
  }
  state.loaded[tab] = true;
}

/* ---------- rendering ---------- */

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  langBtn.textContent = state.lang.toUpperCase();
  titleEl.textContent = T.adminTitle;

  let body;
  if (!state.me) {
    body = renderLogin();
  } else if (!isAdmin()) {
    body = `<div class="card"><p>${esc(T.notAdmin)}</p><a class="btn primary block" href="/" style="text-align:center;text-decoration:none">${esc(T.signInNeeded)}</a></div>`;
  } else {
    const tabs = TABS
      .map((tab) => `<button class="chip" data-tab="${tab}" aria-pressed="${state.tab === tab}">${esc(T[`tab${tab[0].toUpperCase()}${tab.slice(1)}`])}</button>`)
      .join('');
    body = `
      <div class="card">
        <strong>${esc(T.adminTitle)}</strong>
        <span class="muted small">${esc(T.adminHint)}</span>
        <div class="row" style="flex-wrap:wrap;min-height:44px">${tabs}</div>
      </div>
      ${renderTab()}`;
  }
  main.innerHTML = `${body}
    <p class="muted small" style="text-align:center;margin:0">Evvy · ${esc(T.backupsMock)}</p>`;
  wire();
}

function renderLogin() {
  const T = t();
  return `
    <div class="card login">
      <p class="muted">${esc(T.signInNeeded)}</p>
      <form id="loginform" class="login-form">
        <input type="email" name="email" placeholder="${esc(T.emailLabel)}" autocomplete="email" inputmode="email" required>
        <button class="btn primary block" type="submit">${esc(T.sendLink)}</button>
      </form>
      <div id="loginmsg" class="small" role="status" style="min-height:18px"></div>
      ${state.devAvailable ? `
        <form id="devform" class="field">
          <label for="devemail">${esc(T.devLogin)}</label>
          <input id="devemail" type="email" inputmode="email" autocomplete="email" placeholder="admin@example.com" required>
          <button class="btn block" type="submit">🛠 ${esc(T.devLogin)}</button>
        </form>` : ''}
      <a class="btn block" href="/hub.html">Hub</a>
    </div>`;
}

function renderTab() {
  const T = t();
  if (!state.loaded[state.tab]) return `<div class="card"><p class="muted">${esc(T.loading)}</p></div>`;
  if (state.tab === 'requests') return renderRequests();
  if (state.tab === 'retention') return renderRetention();
  if (state.tab === 'sessions') return renderSessions();
  if (state.tab === 'audit') return renderAudit();
  return renderBackup();
}

const fmt = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(state.lang, { dateStyle: 'short', timeStyle: 'short' });
};

const STATUS_KEY = { pending: 'statusPending', done: 'statusDone', rejected: 'statusRejected' };

function renderRequests() {
  const T = t();
  const rows = state.requests.map((r) => `
    <div class="item">
      <div class="row between wrap">
        <span class="tag ${r.status === 'pending' ? 'warn' : r.status === 'done' ? 'ok' : ''}">${esc(T[STATUS_KEY[r.status] ?? 'statusPending'])}</span>
        <span class="small muted">${esc(fmt(r.requested_at))}</span>
      </div>
      <strong>${esc(r.user_email)}</strong>
      ${r.user_name ? `<span class="small muted">${esc(r.user_name)}</span>` : ''}
      ${r.handled_at ? `<span class="small muted">${esc(T.handledAt)}: ${esc(fmt(r.handled_at))}</span>` : ''}
      ${r.status === 'pending' ? `
        <div class="row wrap">
          <button class="btn danger" data-execute="${esc(r.id)}">${esc(T.execute)}</button>
          <button class="btn" data-reject="${esc(r.id)}">${esc(T.reject)}</button>
        </div>` : ''}
    </div>`).join('');
  return `<div class="stack">${rows || `<div class="card flat"><p class="muted">${esc(T.none)}</p></div>`}</div>`;
}

function renderRetention() {
  const T = t();
  const rows = state.events.map((e) => `
    <tr>
      <td><strong>${esc(e.name)}</strong><div class="small muted">/${esc(e.slug)}</div></td>
      <td><input type="number" min="1" max="3650" step="1" value="${Number(e.retention_days ?? 365)}"
                 data-retention="${esc(e.slug)}" aria-label="${esc(T.retentionDays)}" style="min-height:44px;width:6.5em"></td>
      <td><button class="btn" data-save-retention="${esc(e.slug)}">${esc(T.save)}</button></td>
    </tr>`).join('');
  return `
    <div class="card">
      <span class="muted small">${esc(T.retentionIntro)}</span>
      <div class="row wrap">
        <button class="btn" id="dryRunBtn">${esc(T.runDry)}</button>
        <button class="btn danger" id="purgeBtn">${esc(T.runPurge)}</button>
      </div>
      <span class="muted small">${esc(T.purgeDryHint)}</span>
    </div>
    ${state.purgeResult ? renderPurgeResult() : ''}
    <div class="card" style="overflow-x:auto">
      <table class="stat-table">
        <thead><tr><th>${esc(T.event)}</th><th>${esc(T.retentionDays)}</th><th></th></tr></thead>
        <tbody>${rows || `<tr><td colspan="3" class="muted">${esc(T.none)}</td></tr>`}</tbody>
      </table>
    </div>`;
}

function renderPurgeResult() {
  const T = t();
  const p = state.purgeResult;
  const rows = (p.purged ?? []).map((row) => `
    <tr>
      <td>${esc(row.slug)}</td>
      <td class="num">${row.registrations ?? 0}</td>
      <td class="num">${row.checkins ?? 0}</td>
      <td class="num">${row.messages ?? 0}</td>
      <td class="num">${row.questions ?? 0}</td>
      <td class="num">${row.photos ?? 0}</td>
    </tr>`).join('');
  return `
    <div class="card" style="overflow-x:auto">
      <div class="row between wrap">
        <strong>${esc(T.purgedAt)}</strong>
        <span class="tag ${p.dry ? 'warn' : 'ok'}">${esc(p.dry ? T.dryLabel : fmt(p.ran_at))}</span>
      </div>
      <table class="stat-table">
        <thead><tr><th>${esc(T.event)}</th><th>Reg.</th><th>Check-ins</th><th>Msgs</th><th>Q&amp;A</th><th>Photos</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="6" class="muted">${esc(T.none)}</td></tr>`}</tbody>
      </table>
    </div>`;
}

function renderSessions() {
  const T = t();
  const rows = state.sessions.map((s) => `
    <tr>
      <td><strong>${esc(s.user_email)}</strong><div class="small muted">${esc(s.user_role)}</div></td>
      <td class="small">${esc(fmt(s.created_at))}</td>
      <td class="small">${esc(fmt(s.expires_at))}</td>
      <td><button class="btn danger" data-revoke="${esc(s.id)}">${esc(T.revoke)}</button></td>
    </tr>`).join('');
  return `
    <div class="card"><span class="muted small">${esc(T.sessionsIntro)}</span></div>
    <div class="card" style="overflow-x:auto">
      <table class="stat-table">
        <thead><tr><th>${esc(T.actor)}</th><th>${esc(T.when)}</th><th>Expires</th><th></th></tr></thead>
        <tbody>${rows || `<tr><td colspan="4" class="muted">${esc(T.none)}</td></tr>`}</tbody>
      </table>
    </div>`;
}

function renderAudit() {
  const T = t();
  const rows = state.audit.map((a) => `
    <tr>
      <td><span class="tag">${esc(a.action)}</span></td>
      <td class="small">${esc(a.actor_email ?? '—')}</td>
      <td class="small">${esc(a.target ?? '—')}</td>
      <td class="small">${esc(fmt(a.ts))}</td>
    </tr>`).join('');
  return `
    <div class="card"><span class="muted small">${esc(T.auditIntro)}</span></div>
    <div class="card" style="overflow-x:auto">
      <table class="stat-table">
        <thead><tr><th>${esc(T.action)}</th><th>${esc(T.actor)}</th><th>${esc(T.target)}</th><th>${esc(T.when)}</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="4" class="muted">${esc(T.none)}</td></tr>`}</tbody>
      </table>
    </div>`;
}

function renderBackup() {
  const T = t();
  const rows = state.events.map((e) => `
    <div class="item">
      <div class="row between wrap">
        <strong>${esc(e.name)}</strong>
        <span class="small muted">/${esc(e.slug)}</span>
      </div>
      <label class="row" style="min-height:44px"><input type="checkbox" data-users="${esc(e.slug)}"> <span class="small">${esc(T.includeUsers)}</span></label>
      <button class="btn block" data-backup="${esc(e.slug)}">${esc(T.downloadBackup)}</button>
    </div>`).join('');
  return `
    <div class="card warn"><span class="small">${esc(T.backupIntro)}</span></div>
    <div class="stack">${rows || `<div class="card flat"><p class="muted">${esc(T.none)}</p></div>`}</div>`;
}

/* ---------- actions ---------- */

async function act(fn, okMessage) {
  if (state.busy) return;
  state.busy = true;
  try {
    await fn();
    if (okMessage) toast(okMessage);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      state.me = null;
      render();
      state.busy = false;
      return;
    }
    if (err instanceof ApiError && err.status === 409) toast(t().lastAdminWarn);
    else toast(t().errorGeneric);
  } finally {
    state.busy = false;
  }
}

function downloadBackup(slug) {
  const includeUsers = main.querySelector(`[data-users="${CSS.escape(slug)}"]`)?.checked ? '1' : '0';
  window.open(`/api/admin/backup/${encodeURIComponent(slug)}?include_users=${includeUsers}`, '_blank');
}

function wire() {
  langBtn.onclick = () => {
    state.lang = nextLang(state.lang);
    setLang(state.lang);
    render();
  };
  refreshBtn.onclick = () => {
    render();
    loadTab(true).then(render).catch(showError);
  };

  for (const chip of main.querySelectorAll('[data-tab]')) {
    chip.onclick = () => {
      state.tab = chip.dataset.tab;
      render();
      loadTab().then(render).catch(showError);
    };
  }

  for (const btn of main.querySelectorAll('[data-execute]')) {
    btn.onclick = () => act(async () => {
      await api(`/api/admin/deletion-requests/${btn.dataset.execute}/execute`, { method: 'POST', body: {} });
      state.loaded.requests = false;
      await loadTab(true);
      render();
      toast(t().executed);
    });
  }

  for (const btn of main.querySelectorAll('[data-reject]')) {
    btn.onclick = () => act(async () => {
      await api(`/api/admin/deletion-requests/${btn.dataset.reject}/reject`, { method: 'POST', body: {} });
      state.loaded.requests = false;
      await loadTab(true);
      render();
      toast(t().rejected);
    });
  }

  for (const btn of main.querySelectorAll('[data-save-retention]')) {
    btn.onclick = () => act(async () => {
      const slug = btn.dataset.saveRetention;
      const input = main.querySelector(`[data-retention="${CSS.escape(slug)}"]`);
      const days = Number(input?.value);
      await api(`/api/admin/events/${encodeURIComponent(slug)}/retention`, { method: 'PUT', body: { retention_days: days } });
      toast(t().saved);
    });
  }

  const dryBtn = document.getElementById('dryRunBtn');
  if (dryBtn) dryBtn.onclick = () => act(async () => {
    state.purgeResult = await api('/api/admin/retention/run?dry=1', { method: 'POST', body: {} });
    render();
  });

  const purgeBtn = document.getElementById('purgeBtn');
  if (purgeBtn) purgeBtn.onclick = () => act(async () => {
    state.purgeResult = await api('/api/admin/retention/run', { method: 'POST', body: {} });
    render();
  });

  for (const btn of main.querySelectorAll('[data-revoke]')) {
    btn.onclick = () => act(async () => {
      await api(`/api/admin/sessions/${encodeURIComponent(btn.dataset.revoke)}`, { method: 'DELETE' });
      state.loaded.sessions = false;
      await loadTab(true);
      render();
      toast(t().revoked);
    });
  }

  for (const btn of main.querySelectorAll('[data-backup]')) {
    btn.onclick = () => downloadBackup(btn.dataset.backup);
  }

  const loginForm = document.getElementById('loginform');
  if (loginForm) {
    loginForm.onsubmit = async (e) => {
      e.preventDefault();
      const msg = document.getElementById('loginmsg');
      if (!isEmail(loginForm.email.value)) { msg.textContent = t().errorGeneric; return; }
      try {
        await api('/api/auth/request', { method: 'POST', body: { email: loginForm.email.value.trim() } });
        msg.textContent = t().linkSent;
      } catch {
        msg.textContent = t().errorGeneric;
      }
    };
  }

  const devForm = document.getElementById('devform');
  if (devForm) {
    devForm.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await devLogin(devForm.devemail.value.trim());
        location.reload();
      } catch {
        document.getElementById('loginmsg').textContent = t().errorGeneric;
      }
    };
  }
}

function showError(err) {
  if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
    state.me = null;
    render();
    return;
  }
  toast(t().errorGeneric);
  render();
}

/* ---------- boot ---------- */

async function boot() {
  state.me = await getSession().catch(() => null);
  state.devAvailable = await devLoginAvailable();
  if (isAdmin()) {
    try {
      await loadTab();
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      state.loadError = err;
    }
  }
  render();
  if (isAdmin() && state.loadError) {
    showError(state.loadError);
    state.loadError = null;
  }
}

boot().catch(showError);
