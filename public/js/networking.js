/* Evvy — networking & meetup groups (task 23, stories 36-37). Public meetup
   list with member counts, join/leave, privacy-correct member lists, and a
   create form (interest groups for everyone; lunch/networking spots for
   organizers). Lunch/networking rows link their room to the venue map. */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { DICT } from './i18n/networking.js';

const T = translator(DICT, getLang());
const main = document.getElementById('main');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const KINDS = ['interest', 'lunch', 'networking'];
const FILTERS = [
  { key: 'all', label: 'filterAll' },
  { key: 'interest', label: 'filterInterest' },
  { key: 'lunch', label: 'filterLunch' },
  { key: 'networking', label: 'filterNetworking' },
];
const KIND_TAG = { interest: 'kindInterest', lunch: 'kindLunch', networking: 'kindNetworking' };

const state = {
  user: null,
  slug: null,
  events: [],
  meetups: [],
  rooms: new Map(), // room_id -> room name
  filter: 'all',
  openMembers: new Set(),
  showForm: false,
  notice: '',
};

const roomName = (id) => state.rooms.get(id) ?? id ?? '';

function hiddenNote(n) {
  return T('hiddenNote').replace('{n}', String(n));
}

function meetupCard(m) {
  const full = m.capacity != null && m.member_count >= m.capacity;
  const mine = Boolean(m.joined);
  const seats = m.capacity != null
    ? `<div class="meter"><span class="bar"><span style="width:${Math.min(100, Math.round((m.member_count / m.capacity) * 100))}%"></span></span>
       <span class="num">${m.member_count}/${m.capacity}</span></div>`
    : `<span class="small muted num">${m.member_count}</span>`;
  const mapLink = m.room_id
    ? `<a class="small" href="/map.html?e=${encodeURIComponent(state.slug)}">${esc(T('showOnMap'))} · ${esc(roomName(m.room_id))}</a>`
    : '';
  const open = state.openMembers.has(m.id);
  return `
    <div class="item" data-id="${esc(m.id)}">
      <div class="row between wrap">
        <span class="tag ${m.kind === 'interest' ? '' : 'acc'}">${esc(T(KIND_TAG[m.kind] ?? m.kind))}</span>
        ${m.starts ? `<span class="small muted num">${esc(m.starts)}</span>` : ''}
      </div>
      <strong>${esc(m.title)}</strong>
      ${m.topic ? `<span class="muted">${esc(m.topic)}</span>` : ''}
      ${mapLink}
      ${seats}${full && !mine ? ` <span class="tag warn">${esc(T('full'))}</span>` : ''}
      <div class="row wrap">
        ${state.user
          ? (mine
            ? `<button class="btn small-btn" data-leave="${esc(m.id)}">${esc(T('leave'))}</button>`
            : `<button class="btn primary small-btn" data-join="${esc(m.id)}" ${full ? 'disabled' : ''}>${esc(T('join'))}</button>`)
          : `<span class="small muted">${esc(T('signInToJoin'))}</span>`}
        <button class="btn ghost small-btn" data-members="${esc(m.id)}">${esc(T('members'))} (${m.member_count})</button>
      </div>
      <div class="members-box" data-box="${esc(m.id)}" ${open ? '' : 'hidden'}></div>
    </div>`;
}

function createForm() {
  const isOrganizer = state.user && ['admin', 'staff'].includes(state.user.role);
  const roomOptions = [`<option value="">${esc(T('roomNone'))}</option>`]
    .concat([...state.rooms.entries()].map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`))
    .join('');
  return `
    <div class="card" id="createForm">
      <strong>${esc(T('createMeetup'))}</strong>
      ${!isOrganizer ? `<p class="small muted">${esc(T('organizerKindsHint'))}</p>` : ''}
      <div class="field">
        <label for="fTitle">${esc(T('formTitle'))}</label>
        <input id="fTitle" name="title" maxlength="200" required>
      </div>
      <div class="field">
        <label for="fTopic">${esc(T('formTopic'))}</label>
        <input id="fTopic" name="topic" maxlength="120">
      </div>
      <div class="field">
        <label for="fKind">${esc(T('formKind'))}</label>
        <select id="fKind">
          <option value="interest">${esc(T('kindInterest'))}</option>
          ${isOrganizer ? `
          <option value="lunch">${esc(T('kindLunch'))}</option>
          <option value="networking">${esc(T('kindNetworking'))}</option>` : ''}
        </select>
      </div>
      <div class="grid2">
        <div class="field">
          <label for="fStarts">${esc(T('formStarts'))}</label>
          <input id="fStarts" name="starts" maxlength="60">
        </div>
        <div class="field">
          <label for="fCapacity">${esc(T('formCapacity'))}</label>
          <input id="fCapacity" name="capacity" type="number" min="1" max="10000">
        </div>
      </div>
      <div class="field">
        <label for="fRoom">${esc(T('formRoom'))}</label>
        <select id="fRoom">${roomOptions}</select>
      </div>
      <div class="row">
        <button class="btn primary" id="createBtn">${esc(T('save'))}</button>
        <button class="btn ghost" id="cancelBtn">${esc(T('cancel'))}</button>
      </div>
    </div>`;
}

function render() {
  const list = state.meetups
    .filter((m) => state.filter === 'all' || m.kind === state.filter)
    .map(meetupCard).join('');
  main.innerHTML = `
    ${renderEventPicker()}
    ${state.notice ? `<div class="notice">${esc(state.notice)}</div>` : ''}
    <div class="sugg" role="group" aria-label="${esc(T('title'))}">
      ${FILTERS.map((f) => `<button class="chip ${state.filter === f.key ? 'on' : ''}" data-filter="${f.key}">${esc(T(f.label))}</button>`).join('')}
    </div>
    ${state.user
      ? `<button class="btn block" id="newBtn">${esc(T('createMeetup'))}</button>`
      : ''}
    ${state.showForm ? createForm() : ''}
    ${list
      ? `<div class="stack">${list}</div>`
      : `<div class="empty"><div class="empty-icon">🤝</div><strong>${esc(T('empty'))}</strong><p class="muted">${esc(T('emptyHint'))}</p></div>`}
    ${state.user ? '' : renderLogin()}
  `;
  wire();
}

function renderEventPicker() {
  if (!state.events || state.events.length < 2) return '';
  return `
    <label class="small" for="eventpick">${esc(T('pickEvent'))}</label>
    <select id="eventpick">
      ${state.events.map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
    </select>`;
}

function renderLogin() {
  return `
    <section>
      <h3>${esc(T('loginTitle'))}</h3>
      <div class="card login">
        <p class="muted">${esc(T('signInNeeded'))}</p>
        <form id="loginform" class="login-form">
          <input type="email" name="email" placeholder="${esc(T('emailLabel'))}" autocomplete="email" inputmode="email" required>
          <button class="btn primary block" type="submit">${esc(T('sendLink'))}</button>
        </form>
        <div id="loginmsg" class="small" role="status" style="min-height:18px"></div>
        <button id="devbtn" class="btn block" hidden>🛠 ${esc(T('devLogin'))}</button>
      </div>
    </section>`;
}

function toast(text) {
  state.notice = text;
  render();
}

async function loadMeetups() {
  const slug = encodeURIComponent(state.slug);
  state.meetups = await api(`/api/events/${slug}/meetups`);
  if (!Array.isArray(state.meetups)) state.meetups = [];
}

async function toggleJoin(m, join) {
  try {
    const slug = encodeURIComponent(state.slug);
    await api(`/api/events/${slug}/meetups/${m.id}/join`, { method: join ? 'POST' : 'DELETE' });
    await loadMeetups();
    render();
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) toast(T('joinErrorFull'));
    else toast(T('joinError'));
  }
}

async function loadMembers(meetupId, box) {
  const slug = encodeURIComponent(state.slug);
  try {
    const data = await api(`/api/events/${slug}/meetups/${meetupId}/members`);
    const names = data.members.map((mem) => esc(mem.name));
    if (names.length === 0 && data.hidden_count === 0) {
      box.innerHTML = `<p class="small muted">${esc(T('empty'))}</p>`;
    } else if (names.length === 0) {
      box.innerHTML = `<p class="small muted">${esc(T('noMembers'))}</p>`;
    } else {
      box.innerHTML = `
        <div class="row wrap">${names.map((n) => `<span class="tag">${n}</span>`).join('')}</div>
        ${data.hidden_count > 0 ? `<p class="small muted">${esc(hiddenNote(data.hidden_count))}</p>` : ''}`;
    }
  } catch {
    box.innerHTML = `<p class="small muted">${esc(T('errorGeneric'))}</p>`;
  }
}

async function createMeetup() {
  const body = {
    title: document.getElementById('fTitle').value,
    topic: document.getElementById('fTopic').value,
    kind: document.getElementById('fKind').value,
  };
  const starts = document.getElementById('fStarts').value.trim();
  const capacity = document.getElementById('fCapacity').value.trim();
  const room = document.getElementById('fRoom').value;
  if (starts) body.starts = starts;
  if (capacity) body.capacity = Number(capacity);
  if (room) body.room_id = room;
  try {
    await api(`/api/events/${encodeURIComponent(state.slug)}/meetups`, { method: 'POST', body });
    state.showForm = false;
    await loadMeetups();
    toast(T('created'));
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) toast(T('organizerKindsHint'));
    else toast(T('errorGeneric'));
  }
}

function wire() {
  const pick = document.getElementById('eventpick');
  if (pick) {
    pick.onchange = () => {
      location.href = `/networking.html?event=${encodeURIComponent(pick.value)}`;
    };
  }
  for (const chip of main.querySelectorAll('[data-filter]')) {
    chip.onclick = () => {
      state.filter = chip.dataset.filter;
      render();
    };
  }
  const newBtn = document.getElementById('newBtn');
  if (newBtn) newBtn.onclick = () => { state.showForm = !state.showForm; render(); };
  const cancelBtn = document.getElementById('cancelBtn');
  if (cancelBtn) cancelBtn.onclick = () => { state.showForm = false; render(); };
  const createBtn = document.getElementById('createBtn');
  if (createBtn) createBtn.onclick = createMeetup;
  for (const btn of main.querySelectorAll('[data-join]')) {
    btn.onclick = () => toggleJoin(state.meetups.find((m) => m.id === btn.dataset.join), true);
  }
  for (const btn of main.querySelectorAll('[data-leave]')) {
    btn.onclick = () => toggleJoin(state.meetups.find((m) => m.id === btn.dataset.leave), false);
  }
  for (const btn of main.querySelectorAll('[data-members]')) {
    btn.onclick = () => {
      const id = btn.dataset.members;
      if (state.openMembers.has(id)) state.openMembers.delete(id);
      else state.openMembers.add(id);
      render();
      if (state.openMembers.has(id)) {
        const box = main.querySelector(`[data-box="${CSS.escape(id)}"]`);
        if (box) loadMembers(id, box);
      }
    };
  }
  // re-load members for boxes that were open before the re-render
  for (const id of state.openMembers) {
    const box = main.querySelector(`[data-box="${CSS.escape(id)}"]`);
    if (box) loadMembers(id, box);
  }

  const form = document.getElementById('loginform');
  if (form) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const msg = document.getElementById('loginmsg');
      if (!isEmail(form.email.value)) { msg.textContent = T('errorGeneric'); return; }
      try {
        await api('/api/auth/request', { method: 'POST', body: { email: form.email.value.trim() } });
        msg.textContent = T('linkSent');
      } catch {
        msg.textContent = T('errorGeneric');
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
}

function renderError(text) {
  main.innerHTML = `<div class="card"><p class="muted">${esc(text)}</p><a class="btn block" href="/hub.html">Hub</a></div>`;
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

  try {
    state.slug = new URLSearchParams(location.search).get('event');
    state.events = await api('/api/events');
    if (!state.slug) state.slug = state.events[0]?.slug;
    if (!state.slug) return renderError(T('notFound'));
    const slug = encodeURIComponent(state.slug);
    const [config, meetups] = await Promise.all([
      api(`/api/events/${slug}/config`),
      api(`/api/events/${slug}/meetups`),
    ]);
    state.rooms = new Map((config.rooms ?? []).map((r) => [r.id, r.name]));
    state.meetups = Array.isArray(meetups) ? meetups : [];
    render();
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return renderError(T('notFound'));
    renderError(err.message || T('errorGeneric'));
  }
}

boot();
