/* Evvy — staff portal for organizer/staff (task 22). ES module, no build
   step. Tabs: My duties (assignments — admin edits the roster), Dashboard
   (now/next sessions, open issues, checkpoint capacity, staff
   announcements), Issues (triage: ack/resolve/assign), Staff chat (internal
   'staff' channel) and Instructions (staff-only block page). */
import { getLang, setLang, nextLang, translator, api } from './i18n.js';
import { OPS_DICT } from './i18n/ops.js';
import { getSession, devLogin, devLoginAvailable } from './auth.js';

const state = {
  lang: getLang(),
  me: null,
  slug: new URLSearchParams(location.search).get('event') || '',
  events: [],
  tab: 'duties',
  duties: [],
  roster: [], // admin editing buffer
  users: [], // admin only: user list for the roster editor
  dashboard: null,
  issues: [],
  chat: [],
  instructions: null,
  editingInstructions: false,
  busy: false,
  error: null,
  devAvailable: false,
};

const $main = document.getElementById('main');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');

// translator() is a callable Proxy: t('key') and t.key both work.
const t = () => translator(OPS_DICT, state.lang);
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const isAdmin = () => state.me?.role === 'admin';
const isStaff = () => state.me && (state.me.role === 'admin' || state.me.role === 'staff');

const kindKey = (kind) => `kind${kind[0].toUpperCase()}${kind.slice(1)}`;
const statusBadge = (status) => {
  const T = t();
  const map = { open: ['tagPending', 'warn'], ack: ['tagHidden', ''], resolved: ['tagAnswered', 'ok'] };
  const [key, cls] = map[status] ?? map.open;
  return `<span class="tag ${cls}">${esc(status)}</span>`;
};

/* ---------- websocket (live refresh signals) ---------- */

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
    wsTimer = setTimeout(connectWs, 5000);
    return;
  }
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'join', room: `event:${state.slug}` }));
  });
  ws.addEventListener('message', (ev) => {
    let msg = null;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (msg?.type === 'chat:message' && msg.payload?.message?.channel === 'staff' && state.tab === 'chat') {
      state.chat.push(msg.payload.message);
      render();
    } else if (['issue:new', 'issue:update', 'config_changed', 'announcement', 'ops:assignments'].includes(msg?.type)) {
      loadTabData().then(render).catch(() => {});
    }
  });
  ws.addEventListener('close', () => { wsTimer = setTimeout(connectWs, 5000); });
  ws.addEventListener('error', () => ws?.close());
}

/* ---------- rendering ---------- */

const TABS = ['duties', 'dashboard', 'issues', 'chat', 'instructions'];

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = T.portalTitle;
  document.getElementById('captureLink')?.replaceChildren(T.capture);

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
    const tabs = TABS
      .map((tab) => `<button class="chip" data-tab="${tab}" aria-pressed="${state.tab === tab}">${T[`tab${tab[0].toUpperCase()}${tab.slice(1)}`]}</button>`)
      .join('<span style="width:4px"></span>');
    body = `
      <div class="card">
        <label for="eventSel">${T.event}</label>
        <select id="eventSel">${state.events.map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`).join('') || '<option>—</option>'}</select>
        <div class="row" style="flex-wrap:wrap;min-height:44px">${tabs}</div>
      </div>
      ${renderTab()}`;
  }
  $main.innerHTML = `${body}<p class="muted" style="text-align:center">${T.poweredBy}</p>`;
}

function renderTab() {
  if (state.tab === 'duties') return renderDuties();
  if (state.tab === 'dashboard') return renderDashboard();
  if (state.tab === 'issues') return renderIssues();
  if (state.tab === 'chat') return renderChat();
  return renderInstructions();
}

function renderDuties() {
  const T = t();
  const list = (isAdmin() ? state.roster : state.duties).map((d) => `
    <div class="card flat">
      <div class="row between" style="min-height:44px">
        <div style="min-width:0">
          <strong>${esc(d.title)}</strong>
          <div class="small muted">
            ${d.user ? `${esc(d.user.name || d.user.email)} · ` : ''}
            ${esc(d.room_id || '')}${d.checkpoint_name ? ` · ${esc(d.checkpoint_name)}` : ''}
          </div>
          ${d.notes ? `<div class="small">${esc(d.notes)}</div>` : ''}
        </div>
        ${isAdmin() ? `<button class="btn small-btn" data-roster-remove="${esc(d.id)}">${T.rosterRemove}</button>` : ''}
      </div>
    </div>`).join('');

  const editor = isAdmin()
    ? `<div class="card">
        <strong>${T.rosterSave}</strong>
        <span class="muted small">${T.rosterHint}</span>
        <label for="roUser">${T.rosterUser}</label>
        <input id="roUser" type="email" placeholder="name@example.com" list="staffEmails">
        <datalist id="staffEmails">
          ${state.users.map((u) => `<option value="${esc(u.email)}">${esc(u.name || u.role)}</option>`).join('')}
        </datalist>
        <label for="roTitle">${T.rosterTitle}</label>
        <input id="roTitle" type="text" maxlength="200" placeholder="Room captain — Congress Hall">
        <label for="roRoom">${T.rosterRoom}</label>
        <input id="roRoom" type="text" maxlength="120">
        <label for="roNotes">${T.rosterNotes}</label>
        <input id="roNotes" type="text" maxlength="2000">
        <div class="row" style="flex-wrap:wrap">
          <button class="btn" id="rosterAdd">${T.rosterAdd}</button>
          <button class="btn primary" id="rosterSave" ${state.busy ? 'disabled' : ''}>${T.rosterSave}</button>
        </div>
        <p class="small muted" id="rosterMsg" style="margin:0"></p>
      </div>`
    : '';

  return `
    <div class="card"><strong>${T.tabDuties}</strong><span class="muted small">${T.dutiesHint}</span></div>
    ${list || `<div class="card"><p class="muted">${T.noDuties}</p></div>`}
    ${editor}`;
}

function renderDashboard() {
  const T = t();
  const d = state.dashboard;
  if (!d) return `<div class="card"><p class="muted">${T.loading}</p></div>`;

  const sessionCard = (s) => `
    <div class="card flat">
      <div class="row between" style="min-height:44px">
        <div style="min-width:0">
          <strong>${esc(s.title)}</strong>
          <div class="small muted">${esc(s.start)}–${esc(s.end)}${s.room_name ? ` · ${esc(s.room_name)}` : ''}</div>
        </div>
      </div>
    </div>`;

  const checkpoints = (d.checkpoints ?? []).map((c) => {
    const cap = c.capacity;
    const pct = cap ? Math.min(100, Math.round((c.count / cap) * 100)) : 0;
    return `
      <div class="row between" style="min-height:44px;border-top:1px solid var(--line);padding-top:8px">
        <div style="min-width:0"><strong>${esc(c.name)}</strong>
          <div class="small muted">${cap ? `${Number(c.count)}/${cap}` : `${Number(c.count)} · ${T.unlimited}`}</div>
        </div>
        ${cap ? `<span class="meter"><span class="bar"><span style="width:${pct}%"></span></span></span>` : ''}
      </div>`;
  }).join('');

  const announcements = (d.announcements ?? []).map((a) => `
    <div class="card flat">
      <strong>${esc(a.title)}</strong>
      <div class="small muted">${new Date(a.created_at).toLocaleString(state.lang)}</div>
      <p style="margin:0">${esc(a.body)}</p>
    </div>`).join('');

  return `
    <div class="card"><strong>${T.tabDashboard}</strong><span class="muted small">${T.dashHint}</span>
      <div class="row" style="flex-wrap:wrap">
        <span class="tag acc">${T.dashIssues}: ${Number(d.open_issues)}</span>
        <span class="tag ${d.pending_questions ? 'warn' : ''}">${T.dashPendingQ}: ${Number(d.pending_questions)}</span>
      </div>
    </div>
    <div class="card"><strong>${T.dashNow}</strong>
      ${(d.now ?? []).map(sessionCard).join('') || `<p class="muted">${T.noSessions}</p>`}
    </div>
    <div class="card"><strong>${T.dashNext}</strong>
      ${(d.next ?? []).map(sessionCard).join('') || `<p class="muted">${T.noSessions}</p>`}
    </div>
    <div class="card"><strong>${T.dashCheckpoints}</strong>${checkpoints || `<p class="muted">${T.noSessions}</p>`}</div>
    <div class="card"><strong>${T.dashAnnouncements}</strong>
      ${announcements || `<p class="muted">${T.noIssues}</p>`}
    </div>`;
}

function renderIssues() {
  const T = t();
  const me = state.me;
  const rows = state.issues.map((i) => `
    <div class="card ${i.status === 'resolved' ? 'flat' : ''}">
      <div class="row between" style="min-height:44px">
        <div style="min-width:0">
          <span class="tag">${esc(T[kindKey(i.kind)])}</span>
          ${i.room_id ? `<span class="tag">${esc(i.room_id)}</span>` : ''}
          ${statusBadge(i.status)}
        </div>
        <span class="small muted">${new Date(i.created_at).toLocaleTimeString(state.lang)}</span>
      </div>
      <p style="margin:0;overflow-wrap:anywhere">${esc(i.text)}</p>
      <div class="small muted">
        ${T.issueFrom} ${esc(i.reporter || '—')}
        ${i.assignee ? ` · ${T.assignedTo}: ${esc(i.assignee)}` : ''}
      </div>
      <div class="row" style="flex-wrap:wrap">
        ${i.status === 'open' ? `<button class="btn small-btn" data-issue-ack="${esc(i.id)}">${T.ack}</button>` : ''}
        ${i.status !== 'resolved' ? `<button class="btn small-btn" data-issue-resolve="${esc(i.id)}">${T.resolve}</button>` : `<button class="btn small-btn" data-issue-reopen="${esc(i.id)}">${T.reopen}</button>`}
        ${i.assigned_to !== me.id ? `<button class="btn small-btn" data-issue-mine="${esc(i.id)}">${T.assignToMe}</button>`
          : `<button class="btn ghost small-btn" data-issue-unassign="${esc(i.id)}">${T.unassign}</button>`}
      </div>
    </div>`).join('');
  return `
    <div class="card"><strong>${T.tabIssues}</strong><span class="muted small">${state.issues.length}</span></div>
    ${rows || `<div class="card"><p class="muted">${T.noIssues}</p></div>`}`;
}

function renderChat() {
  const T = t();
  const rows = state.chat.map((m) => `
    <div class="row" style="align-items:flex-start;border-top:1px solid var(--line);padding-top:8px">
      <div style="min-width:0">
        <strong>${esc(m.author || '—')}</strong>
        <span class="small muted">${new Date(m.created_at).toLocaleTimeString(state.lang)}</span>
        <div style="overflow-wrap:anywhere">${esc(m.text)}</div>
      </div>
    </div>`).join('');
  return `
    <div class="card"><strong>${T.tabChat}</strong><span class="muted small">${T.chatHint}</span></div>
    <div class="card" id="chatLog">${rows || `<p class="muted">${T.chatEmpty}</p>`}</div>
    <form class="card" id="chatForm">
      <label for="chatInput">${T.chatPlaceholder}</label>
      <input id="chatInput" type="text" maxlength="2000" autocomplete="off" required>
      <button class="btn primary" type="submit">${T.chatSend}</button>
    </form>`;
}

function renderInstructions() {
  const T = t();
  const page = state.instructions;
  if (state.editingInstructions && isAdmin()) {
    return `
      <form class="card" id="instrForm">
        <strong>${T.instructionsEdit}</strong>
        <span class="muted small">${T.instructionsHint}</span>
        <label for="instrTitle">${T.instructionsTitleLabel}</label>
        <input id="instrTitle" type="text" maxlength="200" value="${esc(page?.title || '')}">
        <label for="instrBody">${T.instructionsBodyLabel}</label>
        <textarea id="instrBody" rows="10">${esc(blocksToText(page?.blocks ?? []))}</textarea>
        <div class="row" style="flex-wrap:wrap">
          <button class="btn primary" type="submit" ${state.busy ? 'disabled' : ''}>${T.instructionsSave}</button>
          <button class="btn ghost" type="button" id="instrCancel">${T.cancel}</button>
        </div>
        <p class="small muted" id="instrMsg" style="margin:0"></p>
      </form>`;
  }
  const blocks = page?.blocks ?? [];
  const body = blocks.map((b) => {
    if (b.type === 'heading') return `<h3 style="margin:0">${esc(b.text)}</h3>`;
    if (b.type === 'text') return `<p style="margin:0;overflow-wrap:anywhere">${esc(b.text)}</p>`;
    if (b.type === 'list') return `<ul style="margin:0">${b.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`;
    if (b.type === 'faq') return b.items.map((f) => `<div><strong>${esc(f.q)}</strong><div class="small">${esc(f.a)}</div></div>`).join('');
    return '';
  }).join('');
  return `
    <div class="card row between" style="min-height:44px">
      <strong>${T.tabInstructions}</strong>
      ${isAdmin() ? `<button class="btn small-btn" id="instrEdit">${T.instructionsEdit}</button>` : ''}
    </div>
    <div class="card"><span class="muted small">${T.instructionsHint}</span>
      ${body || `<p class="muted">${T.instructionsEmpty}</p>`}
    </div>`;
}

// Simple text <-> blocks bridge for the admin editor:
// "# Heading", "- list item", everything else is a text paragraph.
function blocksToText(blocks) {
  const lines = [];
  for (const b of blocks) {
    if (b.type === 'heading') lines.push(`# ${b.text}`);
    else if (b.type === 'list') for (const item of b.items) lines.push(`- ${item}`);
    else if (b.type === 'text') lines.push(b.text);
    else if (b.type === 'faq') for (const f of b.items) lines.push(`${f.q} — ${f.a}`);
  }
  return lines.join('\n');
}

function textToBlocks(text) {
  const blocks = [];
  let listItems = null;
  const flushList = () => {
    if (listItems && listItems.length) blocks.push({ type: 'list', items: listItems });
    listItems = null;
  };
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) { flushList(); continue; }
    if (line.startsWith('# ')) { flushList(); blocks.push({ type: 'heading', text: line.slice(2).trim() }); continue; }
    if (line.startsWith('- ')) { (listItems ??= []).push(line.slice(2).trim()); continue; }
    flushList();
    blocks.push({ type: 'text', text: line });
  }
  flushList();
  return blocks;
}

/* ---------- data ---------- */

async function loadEvents() {
  state.events = await api('/api/events');
  if (!state.slug && state.events.length) state.slug = state.events[0].slug;
  if (!state.events.some((e) => e.slug === state.slug) && state.events.length) state.slug = state.events[0].slug;
}

async function loadTabData() {
  if (!isStaff() || !state.slug) return;
  const slug = encodeURIComponent(state.slug);
  if (state.tab === 'duties') state.duties = await api(`/api/events/${slug}/staff/assignments`);
  if (state.tab === 'dashboard') state.dashboard = await api(`/api/events/${slug}/staff/dashboard`);
  if (state.tab === 'issues') state.issues = await api(`/api/events/${slug}/issues`);
  if (state.tab === 'chat') state.chat = await api(`/api/events/${slug}/channels/staff/messages`);
  if (state.tab === 'instructions') state.instructions = await api(`/api/events/${slug}/staff/instructions`);
  if (isAdmin() && state.tab === 'duties') {
    state.roster = [...state.duties];
    try { state.users = await api('/api/users'); } catch { state.users = []; }
  }
}

async function reload() {
  await loadEvents();
  await loadTabData();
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
    state.error = null;
    try { await loadTabData(); } catch (err) { handleError(err); }
    render();
    return;
  }
  const rm = e.target.closest('[data-roster-remove]');
  if (rm) {
    state.roster = state.roster.filter((d) => d.id !== rm.dataset.rosterRemove);
    render();
    return;
  }
  if (e.target.closest('#rosterAdd')) {
    const T = t();
    const user_email = document.getElementById('roUser')?.value?.trim();
    const title = document.getElementById('roTitle')?.value?.trim();
    const room_id = document.getElementById('roRoom')?.value?.trim() || null;
    const notes = document.getElementById('roNotes')?.value?.trim() || '';
    const msg = document.getElementById('rosterMsg');
    if (!user_email || !title) {
      if (msg) msg.textContent = T.errorGeneric;
      return;
    }
    state.roster.push({ id: `tmp-${Math.random().toString(36).slice(2)}`, user: { email: user_email, name: user_email }, title, room_id, checkpoint_id: null, checkpoint_name: null, notes });
    document.getElementById('roTitle').value = '';
    document.getElementById('roNotes').value = '';
    render();
    return;
  }
  if (e.target.closest('#rosterSave')) {
    const T = t();
    const msg = document.getElementById('rosterMsg');
    const byEmail = new Map(state.users.map((u) => [String(u.email).toLowerCase(), u.id]));
    const assignments = [];
    let unknown = false;
    for (const d of state.roster) {
      const userId = d.user_id ?? byEmail.get(String(d.user?.email ?? '').toLowerCase()) ?? null;
      if (!userId) { unknown = true; break; }
      assignments.push({
        user_id: userId,
        title: d.title,
        room_id: d.room_id,
        checkpoint_id: d.checkpoint_id,
        notes: d.notes ?? '',
      });
    }
    if (unknown) {
      if (msg) msg.textContent = T.errorGeneric;
      return;
    }
    state.busy = true;
    render();
    try {
      const saved = await api(`/api/events/${encodeURIComponent(state.slug)}/staff/assignments`, {
        method: 'PUT',
        body: { assignments },
      });
      state.duties = saved;
      state.roster = [...saved];
      if (msg) msg.textContent = T.rosterSaved;
      state.busy = false;
      render();
    } catch (err) {
      state.busy = false;
      state.error = t().errorGeneric;
      render();
    }
    return;
  }
  if (e.target.closest('#instrEdit')) {
    state.editingInstructions = true;
    render();
    return;
  }
  if (e.target.closest('#instrCancel')) {
    state.editingInstructions = false;
    render();
  }
});

async function patchIssue(id, body) {
  const updated = await api(`/api/events/${encodeURIComponent(state.slug)}/issues/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
  });
  state.issues = state.issues.map((i) => (i.id === updated.id ? updated : i));
  render();
}

document.addEventListener('click', (e) => {
  const ack = e.target.closest('[data-issue-ack]');
  if (ack) { patchIssue(ack.dataset.issueAck, { status: 'ack' }).catch(() => render()); return; }
  const resolve = e.target.closest('[data-issue-resolve]');
  if (resolve) { patchIssue(resolve.dataset.issueResolve, { status: 'resolved' }).catch(() => render()); return; }
  const reopen = e.target.closest('[data-issue-reopen]');
  if (reopen) { patchIssue(reopen.dataset.issueReopen, { status: 'open' }).catch(() => render()); return; }
  const mine = e.target.closest('[data-issue-mine]');
  if (mine) { patchIssue(mine.dataset.issueMine, { assigned_to: state.me.id }).catch(() => render()); return; }
  const unassign = e.target.closest('[data-issue-unassign]');
  if (unassign) { patchIssue(unassign.dataset.issueUnassign, { assigned_to: null }).catch(() => render()); }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'eventSel') {
    state.slug = e.target.value;
    state.duties = [];
    state.dashboard = null;
    state.issues = [];
    state.chat = [];
    state.instructions = null;
    loadTabData().then(render).catch(() => render());
  }
});

document.addEventListener('submit', async (e) => {
  if (e.target.id === 'chatForm') {
    e.preventDefault();
    const input = e.target.querySelector('#chatInput');
    const text = input?.value?.trim();
    if (!text) return;
    try {
      const message = await api(`/api/events/${encodeURIComponent(state.slug)}/channels/staff/messages`, {
        method: 'POST',
        body: { text },
      });
      state.chat.push(message);
      input.value = '';
      render();
    } catch { /* keep the text for a retry */ }
    return;
  }
  if (e.target.id === 'instrForm') {
    e.preventDefault();
    const T = t();
    const title = e.target.querySelector('#instrTitle')?.value?.trim() || 'Staff instructions';
    const blocks = textToBlocks(e.target.querySelector('#instrBody')?.value ?? '');
    const msg = e.target.querySelector('#instrMsg');
    if (!blocks.length) {
      if (msg) msg.textContent = T.errorGeneric;
      return;
    }
    state.busy = true;
    try {
      state.instructions = await api(`/api/events/${encodeURIComponent(state.slug)}/staff/instructions`, {
        method: 'PUT',
        body: { title, blocks },
      });
      state.editingInstructions = false;
    } catch {
      if (msg) msg.textContent = T.errorGeneric;
    }
    state.busy = false;
    render();
    return;
  }
  if (e.target.id === 'devForm') {
    e.preventDefault();
    const email = e.target.querySelector('#devEmail')?.value?.trim();
    if (!email) return;
    devLogin(email, 'staff')
      .then(async () => {
        state.error = null;
        state.me = await getSession();
        await reload().catch(() => {});
      })
      .catch(() => { state.error = t().errorGeneric; })
      .finally(render);
  }
});

function handleError(err) {
  state.error = err?.status === 401 || err?.status === 403 ? 'unauthorized' : t().errorGeneric;
}

(async function init() {
  render();
  try { state.devAvailable = await devLoginAvailable(); } catch { state.devAvailable = false; }
  try {
    state.me = await getSession();
  } catch {
    state.me = null;
  }
  if (!state.me || !isStaff()) { state.error = 'unauthorized'; render(); return; }
  try {
    await reload();
  } catch (err) {
    handleError(err);
  }
  connectWs();
  render();
})();
