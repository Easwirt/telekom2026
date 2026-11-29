/* Evvy — Q&A moderation for staff/speaker/admin (task 22). ES module, no
   build step. Tabs: Pending (approve/hide/answer), Live queue (everything
   visible to the audience), Answered (big-screen friendly list). Per-session
   filter, live updates over the shared /ws layer, moderation toggle for
   admins (events.config.moderation.enabled). */
import { getLang, setLang, nextLang, translator, api } from './i18n.js';
import { OPS_DICT } from './i18n/ops.js';
import { getSession, devLogin, devLoginAvailable } from './auth.js';

const state = {
  lang: getLang(),
  me: null,
  slug: new URLSearchParams(location.search).get('event') || '',
  events: [],
  tab: 'pending',
  session: '',
  questions: new Map(), // id -> question
  sessions: [], // from event config: [{ id, title }]
  moderation: null, // { enabled } | null (staff/admin only)
  answerFor: null, // question id with the answer box open
  busy: false,
  error: null,
  wsOnline: false,
  devAvailable: false,
};

const $main = document.getElementById('main');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');
const $portalLink = document.getElementById('portalLink');

const t = () => {
  const f = translator(OPS_DICT, state.lang);
  return new Proxy({}, { get: (_, k) => f(String(k)) });
};
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const isStaff = () => state.me && (state.me.role === 'admin' || state.me.role === 'staff');
const isSpeaker = () => state.me && state.me.role === 'speaker';

function statusTag(q) {
  const T = t();
  const map = { pending: ['tagPending', 'warn'], hidden: ['tagHidden', 'bad'], answered: ['tagAnswered', 'ok'], approved: ['tagApproved', ''] };
  const [key, cls] = map[q.status] ?? map.approved;
  return `<span class="tag ${cls}">${T[key]}</span>`;
}

/* ---------- websocket ---------- */

let ws = null;
let wsTimer = null;

function connectWs() {
  if (!state.slug) return;
  clearTimeout(wsTimer);
  try { ws?.close(); } catch { /* ignore */ }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  try {
    ws = new WebSocket(`${proto}://${location.host}/ws`);
  } catch {
    wsTimer = setTimeout(connectWs, 4000);
    return;
  }
  ws.addEventListener('open', () => {
    state.wsOnline = true;
    ws.send(JSON.stringify({ type: 'join', room: `event:${state.slug}` }));
  });
  ws.addEventListener('message', (ev) => {
    let msg = null;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    handleLive(msg);
  });
  ws.addEventListener('close', () => {
    state.wsOnline = false;
    wsTimer = setTimeout(connectWs, 4000);
  });
  ws.addEventListener('error', () => ws?.close());
}

function handleLive(msg) {
  const p = msg?.payload ?? {};
  if (msg?.type === 'question:new' && p.question) {
    state.questions.set(p.question.id, p.question);
    render();
  } else if (msg?.type === 'question:update') {
    if (p.id) {
      const q = state.questions.get(p.id);
      if (q && q.status !== p.status) { q.status = p.status; render(); }
    }
    if (p.question) {
      state.questions.set(p.question.id, p.question);
      render();
    }
  } else if (msg?.type === 'question:moderation' || msg?.type === 'config_changed') {
    // A pending question arrived or the config changed — refetch quietly.
    loadQuestions().then(render).catch(() => {});
    if (msg?.type === 'config_changed') loadModeration().then(render).catch(() => {});
  }
}

/* ---------- rendering ---------- */

function visibleForTab(list) {
  if (state.tab === 'pending') return list.filter((q) => q.status === 'pending');
  if (state.tab === 'answered') return list.filter((q) => q.status === 'answered');
  return list.filter((q) => q.status === 'approved' || q.status === 'hidden');
}

function questionCard(q, { big = false } = {}) {
  const T = t();
  const canModerate = isStaff();
  const answerBox = state.answerFor === q.id
    ? `<div class="field">
         <label for="ans-${esc(q.id)}">${T.answer}</label>
         <textarea id="ans-${esc(q.id)}" rows="2" maxlength="2000" placeholder="${T.answerPlaceholder}">${esc(q.answer ?? '')}</textarea>
         <div class="row" style="flex-wrap:wrap">
           <button class="btn primary small-btn" data-send-answer="${esc(q.id)}">${T.sendAnswer}</button>
           <button class="btn ghost small-btn" data-cancel-answer="1">${T.cancel}</button>
         </div>
       </div>`
    : '';
  const actions = canModerate
    ? `<div class="row" style="flex-wrap:wrap">
        ${q.status === 'pending' ? `<button class="btn small-btn" data-approve="${esc(q.id)}">${T.approve}</button>` : ''}
        ${q.status !== 'hidden' ? `<button class="btn small-btn" data-hide="${esc(q.id)}">${T.hide}</button>` : ''}
        <button class="btn small-btn" data-answer="${esc(q.id)}">${T.answer}</button>
      </div>`
    : '';
  return `
    <div class="card ${q.status === 'answered' ? 'hero' : ''} ${big ? 'answered-big' : ''}" style="${big ? 'padding:24px' : ''}">
      <div class="row between">
        <span class="small muted">${esc(q.author || '—')} · ${new Date(q.created_at).toLocaleTimeString(state.lang)}</span>
        <span class="row" style="gap:6px">${statusTag(q)}${q.votes ? `<span class="tag">▲ ${Number(q.votes)} ${T.votes}</span>` : ''}</span>
      </div>
      <p style="${big ? 'font-size:26px;line-height:1.3;font-weight:600;margin:0' : 'margin:0;overflow-wrap:anywhere'}">${esc(q.text)}</p>
      ${q.answer ? `<p class="card ok" style="margin:0;padding:12px;${big ? 'font-size:20px' : ''}"><strong>A:</strong> ${esc(q.answer)}</p>` : ''}
      ${answerBox}
      ${actions}
    </div>`;
}

function sessionFilterHtml() {
  const T = t();
  const opts = [`<option value="">${T.allSessions}</option>`]
    .concat(state.sessions.map((s) => `<option value="${esc(s.id)}" ${state.session === s.id ? 'selected' : ''}>${esc(s.title)}</option>`))
    .join('');
  return `<label class="small muted" for="sessionSel">${T.sessionFilter}</label>
    <select id="sessionSel">${opts}</select>`;
}

function moderationBanner() {
  const T = t();
  if (state.moderation === null) {
    return isSpeaker() ? `<p class="small muted">${T.speakerNote}</p>` : '';
  }
  const on = state.moderation.enabled;
  const toggle = state.me?.role === 'admin'
    ? `<button class="btn small-btn" data-toggle-mod>${on ? T.hide : T.approve}</button>`
    : '';
  return `<div class="card flat row between" style="min-height:44px">
      <span class="small ${on ? '' : 'muted'}">${on ? `🛡 ${T.moderationOn}` : T.moderationOff}</span>
      ${toggle}
    </div>`;
}

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = T.modTitle;
  if (isStaff()) $portalLink.hidden = false;

  let body = '';
  if (state.error === 'unauthorized' || (!state.me && state.error)) {
    body = `
      <div class="card" style="border-color:var(--warn)">
        <p>${T.staffOnly}</p>
        <a class="btn primary block" href="/register.html" style="text-align:center;text-decoration:none">${T.signIn}</a>
        ${state.devAvailable ? `
          <form id="devForm" class="field" style="margin-top:8px">
            <label for="devEmail">${T.devHint}</label>
            <input id="devEmail" type="email" inputmode="email" autocomplete="email" placeholder="staff@example.com">
            <label for="devRole">${T.devRole}</label>
            <select id="devRole">
              <option value="staff">staff</option>
              <option value="speaker">speaker</option>
              <option value="admin">admin</option>
            </select>
            <button class="btn block" type="submit">${T.devHint}</button>
          </form>` : ''}
      </div>`;
  } else if (state.error) {
    body = `<div class="card" style="border-color:var(--bad)"><p>${esc(state.error)}</p></div>`;
  } else {
    const filtered = [...state.questions.values()]
      .filter((q) => !state.session || q.session_id === state.session)
      .sort((a, b) => (b.votes - a.votes) || new Date(a.created_at) - new Date(b.created_at));
    const list = visibleForTab(filtered);
    const emptyKey = state.tab === 'pending' ? 'emptyPending' : state.tab === 'answered' ? 'emptyAnswered' : 'emptyQueue';
    const big = state.tab === 'answered';

    const tabs = ['pending', 'queue', 'answered']
      .map((tab) => `<button class="chip" data-tab="${tab}" aria-pressed="${state.tab === tab}">${T[`tab${tab[0].toUpperCase()}${tab.slice(1)}`]}</button>`)
      .join('<span style="width:4px"></span>');

    body = `
      <div class="card">
        <label for="eventSel">${T.event}</label>
        <select id="eventSel">${state.events.map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`).join('') || '<option>—</option>'}</select>
        ${sessionFilterHtml()}
        <div class="row" style="flex-wrap:wrap;min-height:44px">${tabs}<span style="flex:1"></span>
          <button class="btn small-btn" data-refresh>${T.refresh}${state.wsOnline ? '' : ' ↻'}</button>
        </div>
      </div>
      ${moderationBanner()}
      ${list.length ? list.map((q) => questionCard(q, { big })).join('') : `<div class="card"><p class="muted">${T[emptyKey]}</p></div>`}`;
  }
  $main.innerHTML = `${body}<p class="muted" style="text-align:center">${T.poweredBy}</p>`;
}

/* ---------- data ---------- */

async function loadQuestions() {
  const slug = encodeURIComponent(state.slug);
  const qs = await api(`/api/events/${slug}/questions`);
  state.questions = new Map(qs.map((q) => [q.id, q]));
}

async function loadModeration() {
  if (!isStaff()) { state.moderation = null; return; }
  try {
    state.moderation = await api(`/api/events/${encodeURIComponent(state.slug)}/moderation`);
  } catch {
    state.moderation = null;
  }
}

async function loadSessions() {
  try {
    const config = await api(`/api/events/${encodeURIComponent(state.slug)}/config`);
    state.sessions = (config?.sessions ?? []).map((s) => ({ id: String(s.id), title: s.title ?? s.id }));
  } catch {
    state.sessions = [];
  }
}

async function patchQuestion(id, body) {
  const updated = await api(`/api/events/${encodeURIComponent(state.slug)}/questions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
  });
  state.questions.set(updated.id, { ...state.questions.get(updated.id), ...updated });
  render();
}

/* ---------- events ---------- */

document.addEventListener('click', async (e) => {
  if (e.target.closest('#langBtn')) {
    state.lang = nextLang(state.lang);
    setLang(state.lang);
    render();
    return;
  }
  const tab = e.target.closest('[data-tab]');
  if (tab) {
    state.tab = tab.dataset.tab;
    state.answerFor = null;
    render();
    return;
  }
  if (e.target.closest('[data-refresh]')) {
    await reload().catch(() => {});
    return;
  }
  if (e.target.closest('[data-cancel-answer]')) {
    state.answerFor = null;
    render();
    return;
  }
  const approve = e.target.closest('[data-approve]');
  if (approve) { patchQuestion(approve.dataset.approve, { status: 'approved' }).catch(() => render()); return; }
  const hide = e.target.closest('[data-hide]');
  if (hide) { patchQuestion(hide.dataset.hide, { status: 'hidden' }).catch(() => render()); return; }
  const ans = e.target.closest('[data-answer]');
  if (ans) { state.answerFor = ans.dataset.answer; render(); return; }
  const send = e.target.closest('[data-send-answer]');
  if (send) {
    const id = send.dataset.sendAnswer;
    const text = document.getElementById(`ans-${id}`)?.value?.trim();
    if (!text) return;
    patchQuestion(id, { status: 'answered', answer: text }).then(() => { state.answerFor = null; }).catch(() => render());
    return;
  }
  const toggleMod = e.target.closest('[data-toggle-mod]');
  if (toggleMod) {
    try {
      state.moderation = await api(`/api/events/${encodeURIComponent(state.slug)}/moderation`, {
        method: 'PUT',
        body: { enabled: !(state.moderation?.enabled) },
      });
    } catch { /* keep old state */ }
    render();
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'eventSel') {
    state.slug = e.target.value;
    state.questions = new Map();
    state.moderation = null;
    reload().catch(() => render());
  }
  if (e.target.id === 'sessionSel') {
    state.session = e.target.value;
    render();
  }
});

document.addEventListener('submit', (e) => {
  if (e.target.id === 'devForm') {
    e.preventDefault();
    const email = e.target.querySelector('#devEmail')?.value?.trim();
    const role = e.target.querySelector('#devRole')?.value || 'staff';
    if (!email) return;
    devLogin(email, role)
      .then(async () => {
        state.error = null;
        state.me = await getSession();
        await reload().catch(() => {});
      })
      .catch(() => { state.error = t().errorGeneric; })
      .finally(render);
  }
});

async function reload() {
  await Promise.all([loadQuestions(), loadModeration(), loadSessions()]);
  render();
}

(async function init() {
  render();
  try { state.devAvailable = await devLoginAvailable(); } catch { state.devAvailable = false; }
  try {
    state.me = await getSession();
  } catch {
    state.me = null;
  }
  if (!state.me) { state.error = 'unauthorized'; render(); return; }
  try {
    state.events = await api('/api/events');
    if (!state.slug && state.events.length) state.slug = state.events[0].slug;
    if (!state.events.some((e) => e.slug === state.slug) && state.events.length) state.slug = state.events[0].slug;
    if (!state.slug) { render(); return; }
    await reload();
  } catch (err) {
    state.error = err?.status === 401 || err?.status === 403 ? 'unauthorized' : t().errorGeneric;
  }
  connectWs();
  render();
})();
