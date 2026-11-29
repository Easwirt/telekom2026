/* Evvy — platform administration console (task 25). ES module, no build step.
   Admin-only page above single events: tabs Events (overview + plan picker),
   Organizers (accounts + invite), Plans (MOCKED limits editor), Usage (14-day
   counts + SVG sparklines), AI (metered LLM usage + limits) and System
   (uptime, db latency, per-route p50/p95 — in-process metrics only). */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail, requestMagicLink } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { PLATFORM_I18N } from './i18n/platform.js';

const TABS = ['events', 'organizers', 'plans', 'usage', 'ai', 'system'];

const state = {
  lang: getLang(),
  me: null,
  devAvailable: false,
  tab: 'events',
  events: [],
  plans: [],
  organizers: [],
  usage: null,
  ai: null,
  perf: null,
  loaded: {}, // tab -> data fetched
  busy: false,
};

const $main = document.getElementById('main');
const $langBtn = document.getElementById('langBtn');
const $refreshBtn = document.getElementById('refreshBtn');
const $title = document.getElementById('pageTitle');

const t = () => {
  const f = translator(PLATFORM_I18N, state.lang);
  return new Proxy({}, { get: (_, k) => f(String(k)) });
};
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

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

/* ---------- sparkline (plain SVG, no chart lib) ---------- */

function spark(values, w = 110, h = 26) {
  const nums = (values ?? []).map((v) => Number(v) || 0);
  if (!nums.length) return '';
  const max = Math.max(1, ...nums);
  const step = nums.length > 1 ? w / (nums.length - 1) : w;
  const pts = nums
    .map((v, i) => `${(i * step).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`)
    .join(' ');
  return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" style="flex:0 0 auto" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

/* ---------- data loading ---------- */

async function loadTab(force = false) {
  const tab = state.tab;
  if (!force && state.loaded[tab]) return;
  if (tab === 'events') {
    const [events, plans] = await Promise.all([
      api('/api/platform/overview'),
      state.loaded.plans ? Promise.resolve(state.plans) : api('/api/platform/plans'),
    ]);
    state.events = events;
    state.plans = plans;
  } else if (tab === 'organizers') {
    state.organizers = await api('/api/platform/organizers');
  } else if (tab === 'plans') {
    state.plans = await api('/api/platform/plans');
  } else if (tab === 'usage') {
    state.usage = await api('/api/platform/usage');
  } else if (tab === 'ai') {
    state.ai = await api('/api/platform/ai-usage');
  } else if (tab === 'system') {
    state.perf = await api('/api/platform/performance');
  }
  state.loaded[tab] = true;
}

/* ---------- rendering ---------- */

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = T.title;

  let body = '';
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
        <strong>${esc(T.title)}</strong>
        <span class="muted small">${esc(T.hint)}</span>
        <div class="row" style="flex-wrap:wrap;min-height:44px">${tabs}</div>
      </div>
      ${renderTab()}`;
  }
  $main.innerHTML = `${body}
    <p class="muted small" style="text-align:center;margin:0">Evvy · ${esc(T.plansMock)}</p>`;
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
  if (state.tab === 'events') return renderEvents();
  if (state.tab === 'organizers') return renderOrganizers();
  if (state.tab === 'plans') return renderPlans();
  if (state.tab === 'usage') return renderUsage();
  if (state.tab === 'ai') return renderAi();
  return renderSystem();
}

const fmtDate = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(state.lang, { dateStyle: 'short', timeStyle: 'short' });
};

const fmtInt = (n) => (n === -1 ? t().planUnlimited : String(n ?? 0));

function renderEvents() {
  const T = t();
  const rows = state.events.map((e) => `
    <tr>
      <td><strong>${esc(e.name)}</strong><div class="small muted">/${esc(e.slug)}</div></td>
      <td><span class="tag ${e.status === 'published' ? 'ok' : ''}">${esc(e.status)}</span></td>
      <td><label class="sr" for="plan-${esc(e.slug)}">${esc(T.colPlan)}</label>
        <select id="plan-${esc(e.slug)}" data-plan="${esc(e.slug)}" style="min-height:44px">
          ${state.plans.map((p) => `<option value="${esc(p.id)}" ${p.id === e.plan_id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
        </select></td>
      <td class="num">${e.registrations}</td>
      <td class="num">${e.attendees}</td>
      <td class="small">${esc(fmtDate(e.last_activity))}</td>
    </tr>`).join('');
  return `
    <div class="card" style="overflow-x:auto">
      <table class="stat-table">
        <thead><tr><th>${esc(T.colEvent)}</th><th>${esc(T.colStatus)}</th><th>${esc(T.colPlan)}</th><th>${esc(T.colRegistrations)}</th><th>${esc(T.colAttendees)}</th><th>${esc(T.colActivity)}</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="6" class="muted">${esc(T.noData)}</td></tr>`}</tbody>
      </table>
    </div>`;
}

function renderOrganizers() {
  const T = t();
  const admins = state.organizers.filter((u) => u.role === 'admin').length;
  const rows = state.organizers.map((u) => `
    <tr>
      <td><strong>${esc(u.email)}</strong>${u.name ? `<div class="small muted">${esc(u.name)}</div>` : ''}</td>
      <td><label class="sr" for="role-${esc(u.id)}">${esc(T.colRole)}</label>
        <select id="role-${esc(u.id)}" data-role="${esc(u.id)}" data-was="${esc(u.role)}" style="min-height:44px" ${u.role === 'admin' && admins <= 1 ? 'data-last-admin="1"' : ''}>
          ${['admin', 'staff', 'speaker', 'attendee'].map((r) => `<option value="${r}" ${r === u.role ? 'selected' : ''}>${esc(r)}</option>`).join('')}
        </select></td>
      <td class="small">${esc(fmtDate(u.created_at))}</td>
    </tr>`).join('');
  return `
    <div class="card" style="overflow-x:auto">
      <strong>${esc(T.tabOrganizers)}</strong>
      <span class="muted small">${esc(T.lastAdminNote)}</span>
      <table class="stat-table">
        <thead><tr><th>${esc(T.colEmail)}</th><th>${esc(T.colRole)}</th><th>${esc(T.colSince)}</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="3" class="muted">${esc(T.noData)}</td></tr>`}</tbody>
      </table>
    </div>
    <div class="card">
      <strong>${esc(T.inviteTitle)}</strong>
      <span class="muted small">${esc(T.inviteHint)}</span>
      <form id="inviteform" class="login-form">
        <input type="email" name="email" placeholder="${esc(T.emailLabel)}" autocomplete="email" inputmode="email" required>
        <select name="role" style="min-height:44px">
          <option value="staff">staff</option>
          <option value="admin">admin</option>
        </select>
        <button class="btn primary block" type="submit">${esc(T.inviteBtn)}</button>
      </form>
    </div>`;
}

function renderPlans() {
  const T = t();
  return `
    <div class="notice">⚠️ ${esc(T.plansMock)}</div>
    ${state.plans.map((p) => `
      <div class="card" data-plan-card="${esc(p.id)}">
        <div class="row between">
          <strong>${esc(p.name)} <span class="muted small">(${esc(p.id)})</span></strong>
          <span class="tag acc">${esc(Number(p.price_eur).toFixed(2))} €</span>
        </div>
        <div class="grid2">
          <label class="field"><span class="small muted">${esc(T.maxEvents)}</span>
            <input type="number" step="1" min="-1" data-field="max_events" value="${p.max_events}"></label>
          <label class="field"><span class="small muted">${esc(T.maxAttendees)}</span>
            <input type="number" step="1" min="-1" data-field="max_attendees" value="${p.max_attendees}"></label>
          <label class="field"><span class="small muted">${esc(T.aiDailyCalls)}</span>
            <input type="number" step="1" min="-1" data-field="ai_daily_calls" value="${p.ai_daily_calls}"></label>
          <label class="field"><span class="small muted">${esc(T.price)}</span>
            <input type="number" step="0.01" min="0" data-field="price_eur" value="${Number(p.price_eur).toFixed(2)}"></label>
        </div>
        <p class="small muted" style="margin:0">-1 = ${esc(T.planUnlimited)}</p>
        <button class="btn primary block" data-save-plan="${esc(p.id)}">${esc(T.savePlan)}</button>
      </div>`).join('')}`;
}

function renderUsage() {
  const T = t();
  const days = state.usage?.days ?? [];
  const col = (key) => days.map((d) => d[key]);
  const rows = days.map((d) => `
    <tr>
      <td>${esc(d.date)}</td>
      <td class="num">${d.registrations}</td>
      <td class="num">${d.checkins}</td>
      <td class="num">${d.questions}</td>
      <td class="num">${d.messages}</td>
      <td class="num">${d.sessions}</td>
    </tr>`).join('');
  return `
    <div class="card"><strong>${esc(T.tabUsage)}</strong><span class="muted small">${esc(T.usageHint)}</span>
      <div class="row wrap">${spark(col('registrations'))}<span class="small muted">${esc(T.colRegistrations)}</span>${spark(col('messages'))}<span class="small muted">${esc(T.colMessages)}</span></div>
    </div>
    <div class="card" style="overflow-x:auto">
      <table class="stat-table">
        <thead><tr><th>${esc(T.colDate)}</th><th>${esc(T.colRegistrations)}</th><th>${esc(T.colCheckins)}</th><th>${esc(T.colQuestions)}</th><th>${esc(T.colMessages)}</th><th>${esc(T.colSessions)}</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="6" class="muted">${esc(T.noData)}</td></tr>`}</tbody>
      </table>
    </div>`;
}

function renderAi() {
  const T = t();
  const ai = state.ai ?? {};
  const limits = ai.limits ?? { daily_calls: 500, per_user_daily: 30 };
  const featureRows = (ai.byFeature ?? []).map((f) => `
    <tr><td>${esc(f.feature)}</td><td class="num">${f.calls}</td><td class="num">${f.tokens}</td><td class="num">${f.failures}</td></tr>`).join('');
  const dayRows = (ai.byDay ?? []).map((d) => `
    <tr><td>${esc(d.date)}</td><td class="num">${d.calls}</td><td class="num">${d.tokens}</td></tr>`).join('');
  const userRows = (ai.topUsers ?? []).map((u) => `
    <tr><td><strong>${esc(u.email ?? '—')}</strong>${u.name ? `<div class="small muted">${esc(u.name)}</div>` : ''}</td><td class="num">${u.calls}</td><td class="num">${u.tokens}</td></tr>`).join('');
  return `
    <div class="card">
      <strong>${esc(T.aiLimitsTitle)}</strong>
      <span class="muted small">${esc(T.aiLimitsHint)}</span>
      <form id="ailimits" class="grid2">
        <label class="field"><span class="small muted">${esc(T.dailyCalls)}</span>
          <input name="daily_calls" type="number" step="1" min="0" value="${limits.daily_calls}" required></label>
        <label class="field"><span class="small muted">${esc(T.perUserDaily)}</span>
          <input name="per_user_daily" type="number" step="1" min="0" value="${limits.per_user_daily}" required></label>
        <button class="btn primary block" type="submit">${esc(T.saveLimits)}</button>
      </form>
    </div>
    <div class="card"><strong>${esc(T.tabAi)}</strong><span class="muted small">${esc(T.aiUsageHint)}</span>
      <div class="row wrap">
        <span class="tag">${esc(T.colCalls)}: ${ai.today?.calls ?? 0}</span>
        <span class="tag">${esc(T.colTokens)}: ${ai.today?.tokens ?? 0}</span>
        ${spark((ai.byDay ?? []).map((d) => d.calls))}
      </div>
    </div>
    <div class="card" style="overflow-x:auto">
      <table class="stat-table">
        <thead><tr><th>${esc(T.colFeature)}</th><th>${esc(T.colCalls)}</th><th>${esc(T.colTokens)}</th><th>${esc(T.colFailures)}</th></tr></thead>
        <tbody>${featureRows || `<tr><td colspan="4" class="muted">${esc(T.noData)}</td></tr>`}</tbody>
      </table>
    </div>
    <div class="card" style="overflow-x:auto">
      <table class="stat-table">
        <thead><tr><th>${esc(T.colDate)}</th><th>${esc(T.colCalls)}</th><th>${esc(T.colTokens)}</th></tr></thead>
        <tbody>${dayRows || `<tr><td colspan="3" class="muted">${esc(T.noData)}</td></tr>`}</tbody>
      </table>
    </div>
    <div class="card" style="overflow-x:auto">
      <strong>${esc(T.topUsers)}</strong>
      <table class="stat-table">
        <thead><tr><th>${esc(T.colUser)}</th><th>${esc(T.colCalls)}</th><th>${esc(T.colTokens)}</th></tr></thead>
        <tbody>${userRows || `<tr><td colspan="3" class="muted">${esc(T.noData)}</td></tr>`}</tbody>
      </table>
    </div>`;
}

function renderSystem() {
  const T = t();
  const p = state.perf;
  const routeRows = (p?.routes ?? []).map((r) => `
    <tr>
      <td class="small">${esc(r.route)}</td>
      <td class="num">${r.n}</td>
      <td class="num">${r.p50}</td>
      <td class="num">${r.p95}</td>
      <td class="num">${r.max_ms}</td>
      <td class="num">${r.errors}</td>
    </tr>`).join('');
  return `
    <div class="notice">⚠️ ${esc(T.perfMock)}</div>
    <div class="tiles">
      <div class="tile"><span class="label">${esc(T.sysUptime)}</span><span class="value num">${Math.floor((p?.uptime_s ?? 0) / 60)} min</span></div>
      <div class="tile"><span class="label">${esc(T.sysDb)}</span><span class="value num">${p?.db_latency_ms ?? '—'} ms</span></div>
      <div class="tile"><span class="label">${esc(T.sysMemory)}</span><span class="value num">${p?.memory?.rss_mb ?? '—'} MB</span></div>
      <div class="tile"><span class="label">${esc(T.sysRequests)}</span><span class="value num">${p?.requests ?? 0}</span></div>
      <div class="tile"><span class="label">${esc(T.sysErrors)}</span><span class="value num">${p?.error_rate ?? 0}</span></div>
      <div class="tile"><span class="label">p50 / p95</span><span class="value num">${p?.latency?.p50 ?? '—'} / ${p?.latency?.p95 ?? '—'} ms</span></div>
    </div>
    <div class="card" style="overflow-x:auto">
      <table class="stat-table">
        <thead><tr><th>${esc(T.colRoute)}</th><th>${esc(T.colN)}</th><th>${esc(T.colP50)}</th><th>${esc(T.colP95)}</th><th>${esc(T.colMax)}</th><th>${esc(T.colFailures)}</th></tr></thead>
        <tbody>${routeRows || `<tr><td colspan="6" class="muted">${esc(T.noData)}</td></tr>`}</tbody>
      </table>
    </div>`;
}

/* ---------- interactions ---------- */

$main.addEventListener('click', (e) => {
  const tabBtn = e.target.closest('[data-tab]');
  if (tabBtn) {
    state.tab = tabBtn.dataset.tab;
    render();
    loadTab().then(render).catch(showError);
    return;
  }
  const savePlan = e.target.closest('[data-save-plan]');
  if (savePlan) savePlanRow(savePlan.dataset.savePlan);
});

$main.addEventListener('submit', async (e) => {
  if (e.target.id === 'loginform') {
    e.preventDefault();
    const msg = document.getElementById('loginmsg');
    try {
      await requestMagicLink(e.target.email.value.trim());
      msg.textContent = t().linkSent;
    } catch {
      msg.textContent = t().errorGeneric;
    }
  } else if (e.target.id === 'devform') {
    e.preventDefault();
    try {
      await devLogin(document.getElementById('devemail').value.trim(), 'admin');
      await boot();
    } catch {
      toast(t().errorGeneric);
    }
  } else if (e.target.id === 'inviteform') {
    e.preventDefault();
    const email = e.target.email.value.trim();
    if (!isEmail(email)) return toast(t().inviteFailed);
    try {
      await api('/api/platform/organizers', { method: 'POST', body: { email, role: e.target.role.value } });
      toast(t().invitedOk);
      state.loaded.organizers = false;
      e.target.reset();
      render();
      await loadTab(true);
      render();
    } catch (err) {
      toast(err instanceof ApiError && err.status === 400 ? t().inviteFailed : t().errorGeneric);
    }
  } else if (e.target.id === 'ailimits') {
    e.preventDefault();
    const daily = Number(new FormData(e.target).get('daily_calls'));
    const perUser = Number(new FormData(e.target).get('per_user_daily'));
    try {
      await api('/api/platform/ai-limits', { method: 'PUT', body: { daily_calls: daily, per_user_daily: perUser } });
      toast(t().limitsSaved);
      state.loaded.ai = false;
      render();
      await loadTab(true);
      render();
    } catch {
      toast(t().errorGeneric);
    }
  }
});

$main.addEventListener('change', async (e) => {
  const planSel = e.target.closest('select[data-plan]');
  if (planSel) {
    try {
      await api(`/api/platform/events/${encodeURIComponent(planSel.dataset.plan)}/plan`, {
        method: 'PUT',
        body: { plan_id: planSel.value },
      });
      state.loaded.events = false;
      toast(t().planSaved);
      await loadTab(true);
      render();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) toast(err.body?.error ?? t().errorGeneric);
      else toast(t().errorGeneric);
      render();
    }
    return;
  }
  const roleSel = e.target.closest('select[data-role]');
  if (roleSel) {
    try {
      await api(`/api/platform/organizers/${encodeURIComponent(roleSel.dataset.role)}`, {
        method: 'PATCH',
        body: { role: roleSel.value },
      });
      toast(t().roleChanged);
      state.loaded.organizers = false;
      await loadTab(true);
      render();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) toast(t().lastAdminNote);
      else toast(t().errorGeneric);
      render();
    }
  }
});

async function savePlanRow(planId) {
  const card = document.querySelector(`[data-plan-card="${CSS.escape(planId)}"]`);
  if (!card || state.busy) return;
  state.busy = true;
  const body = { id: planId };
  for (const input of card.querySelectorAll('[data-field]')) {
    body[input.dataset.field] = Number(input.value);
  }
  try {
    await api('/api/platform/plans', { method: 'PUT', body });
    toast(t().planSaved);
    state.loaded.events = false; // plan labels/limits may show in the overview
    await loadTab(true);
  } catch {
    toast(t().errorGeneric);
  } finally {
    state.busy = false;
    render();
  }
}

$langBtn.onclick = () => {
  state.lang = nextLang(state.lang);
  setLang(state.lang);
  render();
};

$refreshBtn.onclick = () => {
  render();
  loadTab(true).then(render).catch(showError);
};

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
