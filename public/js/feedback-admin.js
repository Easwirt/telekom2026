/* Evvy — feedback admin (task 24). Organizer/staff view over one DB:
   ratings per session with anonymous comments, survey aggregates (+ CSV
   export), the photo moderation queue (approve/hide) and the recordings
   editor (external https links only — mocked, nothing is hosted here).
   Attendees see the public recap instead; this page is staff/admin only. */
import { api } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { DICT } from './i18n/recap.js';

const state = {
  lang: getLang(),
  me: null,
  devAvailable: false,
  slug: new URLSearchParams(location.search).get('event') || '',
  events: [],
  sessions: [], // [{ id, title }] from the event config
  summary: null, // { count, avg, distribution, sessions: [...] }
  commentsFor: null, // session id with the comment list open
  comments: [],
  survey: null,
  queue: [],
  recordings: [], // saved list
  editRecs: [], // working copy for the editor
  busy: false,
  error: '',
  msg: '',
  loginEmail: '',
};

const main = document.getElementById('main');
const langBtn = document.getElementById('langBtn');
const titleEl = document.getElementById('pageTitle');
const recapLink = document.getElementById('recapLink');

const T = () => translator(DICT, state.lang);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

langBtn.textContent = state.lang.toUpperCase();
langBtn.addEventListener('click', () => {
  state.lang = nextLang(state.lang);
  setLang(state.lang);
  langBtn.textContent = state.lang.toUpperCase();
  render();
});

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

const isOrganizer = () => state.me && (state.me.role === 'admin' || state.me.role === 'staff');
const eventPath = () => `/api/events/${encodeURIComponent(state.slug)}`;

// ---------- data ----------

async function load() {
  const TT = T();
  state.loading = true;
  render();
  try {
    state.me = await getSession();
    recapLink.hidden = !isOrganizer();
    state.devAvailable = await devLoginAvailable();
    if (!isOrganizer()) { state.loading = false; render(); return; }
    state.events = await api('/api/events');
    if (!state.slug && state.events.length) state.slug = state.events[0].slug;
    if (!state.slug) { state.loading = false; render(); return; }
    await Promise.all([loadSummary(), loadSurvey(), loadQueue(), loadRecordings(), loadSessions()]);
    state.error = '';
  } catch (err) {
    state.error = err.status === 403 ? TT.adminOnly : TT.errorGeneric;
  }
  state.loading = false;
  render();
}

async function loadSummary() {
  state.summary = await api(`${eventPath()}/feedback/summary`);
}

async function loadSurvey() {
  state.survey = await api(`${eventPath()}/survey/results`);
}

async function loadQueue() {
  state.queue = await api(`${eventPath()}/photos/queue`);
}

async function loadRecordings() {
  const pub = await api(`${eventPath()}/recap/public`);
  state.recordings = pub.recordings ?? [];
  state.editRecs = state.recordings.map((r) => ({ sessionId: r.session_id ?? '', url: r.url, title: r.title }));
}

async function loadSessions() {
  const config = await api(`${eventPath()}/config`);
  state.sessions = (config?.sessions ?? []).map((s) => ({ id: s.id, title: s.title }));
}

// ---------- pieces ----------

function eventPickerHtml() {
  if (state.events.length <= 1) return '';
  return `<label class="field"><span class="frow-label">Event</span>
    <select id="eventSel" style="min-height:44px">
      ${state.events.map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
    </select>
  </label>`;
}

function ratingsHtml() {
  const TT = T();
  const list = state.summary?.sessions ?? [];
  return `<section class="card">
    <h2>${esc(TT.ratingsPerSession)}</h2>
    ${list.length ? `<div style="overflow-x:auto"><table class="stat-table">
      <thead><tr><th>${esc(TT.colSession)}</th><th>${esc(TT.colAvg)}</th><th>${esc(TT.colCount)}</th><th>${esc(TT.colDistribution)}</th></tr></thead>
      <tbody>
        ${list.map((s) => `<tr data-session="${esc(s.session_id)}" style="cursor:pointer" class="${state.commentsFor === s.session_id ? 'on' : ''}">
          <td>${esc(s.session_title ?? s.session_id)}</td>
          <td class="num">${s.avg ?? '—'}</td>
          <td class="num">${s.count}</td>
          <td class="num small">${[5, 4, 3, 2, 1].map((n) => `${'★'.repeat(1)}${n}:${s.distribution[n]}`).join(' ')}</td>
        </tr>`).join('')}
      </tbody>
    </table></div>` : `<p class="small muted">${esc(TT.noRatings)}</p>`}
    ${state.commentsFor !== null ? commentsHtml() : ''}
  </section>`;
}

function commentsHtml() {
  const TT = T();
  const current = state.summary?.sessions?.find((s) => s.session_id === state.commentsFor);
  const comments = state.comments.length ? state.comments : current?.comments ?? [];
  const title = esc(current?.session_title ?? state.commentsFor);
  return `<div class="stack" style="margin-top:var(--s3)">
    <h3 class="eyebrow">${esc(TT.comments)} · ${title}</h3>
    ${comments.length ? comments.map((c) => `<div class="ann">
      <b>${'★'.repeat(c.stars)}${'☆'.repeat(5 - c.stars)}</b>
      <span>${esc(c.comment)}</span>
      <time>${esc(String(c.created_at ?? '').slice(0, 16).replace('T', ' '))}</time>
    </div>`).join('') : `<p class="small muted">${esc(TT.noComments)}</p>`}
  </div>`;
}

function surveyHtml() {
  const TT = T();
  const s = state.survey;
  if (!s) return '';
  return `<section class="card">
    <div class="row between wrap">
      <h2>${esc(TT.surveyResults)}</h2>
      <a class="btn small-btn" href="${eventPath()}/survey/results?format=csv" download>${esc(TT.downloadCsv)}</a>
    </div>
    <div class="tiles">
      <div class="tile"><span class="label">${esc(TT.responses)}</span><span class="value num">${s.count}</span></div>
      <div class="tile"><span class="label">${esc(TT.npsScore)}</span><span class="value num">${s.nps.score ?? '—'}</span></div>
      <div class="tile"><span class="label">${esc(TT.statsAvg)}</span><span class="value num">${s.nps.avg ?? '—'}</span></div>
      <div class="tile"><span class="label">${esc(TT.wouldReturnPct)}</span><span class="value num">${s.would_return.pct === null ? '—' : `${s.would_return.pct}%`}</span></div>
    </div>
    <div class="grid2">
      <div class="stack">
        <h3 class="eyebrow">${esc(TT.likedList)}</h3>
        ${(s.liked.length ? s.liked : [TT.emptyList]).map((x) => `<p class="small">${esc(x)}</p>`).join('')}
      </div>
      <div class="stack">
        <h3 class="eyebrow">${esc(TT.improveList)}</h3>
        ${(s.improve.length ? s.improve : [TT.emptyList]).map((x) => `<p class="small">${esc(x)}</p>`).join('')}
      </div>
    </div>
  </section>`;
}

function queueHtml() {
  const TT = T();
  return `<section class="card">
    <h2>${esc(TT.moderationQueue)}</h2>
    <p class="small muted">${esc(TT.queueHint)}</p>
    ${state.queue.length ? `<div class="photogrid">
      ${state.queue.map((p) => `<figure data-photo="${esc(p.id)}">
        <img src="${esc(p.url)}" alt="${esc(p.caption ?? '')}" loading="lazy">
        <figcaption>${esc(p.caption ?? '')}</figcaption>
        <span class="small muted">${esc(TT.uploader)} ${esc(p.uploader ?? '—')} · <span class="tag ${p.status === 'approved' ? 'ok' : p.status === 'hidden' ? 'bad' : 'warn'}">${esc(TT[p.status] ?? p.status)}</span></span>
        <div class="row wrap">
          <button class="btn small-btn" type="button" data-moderate="${esc(p.id)}:approved" ${p.status === 'approved' ? 'disabled' : ''}>${esc(TT.approve)}</button>
          <button class="btn small-btn" type="button" data-moderate="${esc(p.id)}:hidden" ${p.status === 'hidden' ? 'disabled' : ''}>${esc(TT.hide)}</button>
        </div>
      </figure>`).join('')}
    </div>` : `<p class="small muted">${esc(TT.noQueue)}</p>`}
  </section>`;
}

function recordingsHtml() {
  const TT = T();
  const options = (selected) => [`<option value="" ${!selected ? 'selected' : ''}>${esc(TT.allSessions)}</option>`]
    .concat(state.sessions.map((s) => `<option value="${esc(s.id)}" ${selected === s.id ? 'selected' : ''}>${esc(s.title)}</option>`))
    .join('');
  return `<section class="card">
    <h2>${esc(TT.recordingsEditor)}</h2>
    <p class="small muted">${esc(TT.recordingsHint)}</p>
    <div class="stack" id="reclist">
      ${state.editRecs.map((r, i) => `<div class="stack" style="border-top:1px solid var(--line);padding-top:8px">
        <div class="row wrap">
          <label class="field" style="flex:1 1 160px"><span class="small muted">${esc(TT.titleLabel)}</span>
            <input type="text" data-rec="${i}:title" value="${esc(r.title)}" maxlength="200" style="min-height:44px">
          </label>
          <label class="field" style="flex:2 1 220px"><span class="small muted">${esc(TT.urlLabel)}</span>
            <input type="url" inputmode="url" data-rec="${i}:url" value="${esc(r.url)}" placeholder="https://…" style="min-height:44px">
          </label>
        </div>
        <div class="row wrap">
          <label class="field" style="flex:1 1 200px"><span class="small muted">${esc(TT.sessionLabel)}</span>
            <select data-rec="${i}:session" style="min-height:44px">${options(r.sessionId)}</select>
          </label>
          <button class="btn danger small-btn" type="button" data-recdel="${i}">${esc(TT.remove)}</button>
        </div>
      </div>`).join('')}
    </div>
    <div class="row wrap">
      <button class="btn" type="button" id="addrec">${esc(TT.addRecording)}</button>
      <button class="btn primary" type="button" id="saverecs" ${state.busy ? 'disabled' : ''}>${esc(TT.saveRecordings)}</button>
    </div>
    ${state.msg ? `<p class="small muted">${esc(state.msg)}</p>` : ''}
  </section>`;
}

function signInHtml() {
  const TT = T();
  return `<section class="card hero">
    <h2>${esc(TT.adminTitle)}</h2>
    <p class="muted">${esc(TT.adminOnly)}</p>
    <form id="devform" class="stack">
      <label class="field"><span class="small muted">${esc(TT.emailLabel)}</span>
        <input id="devemail" type="email" inputmode="email" autocomplete="email" required style="min-height:44px" value="${esc(state.loginEmail)}">
      </label>
      <button class="btn primary block" type="submit">${esc(TT.sendLink)}</button>
      ${state.devAvailable ? `<button class="btn block" type="button" id="devlogin">${esc(TT.devLogin)}</button>` : ''}
    </form>
    ${state.msg ? `<p class="small">${esc(state.msg)}</p>` : ''}
  </section>`;
}

// ---------- render ----------

function render() {
  const TT = T();
  titleEl.textContent = TT.adminTitle;
  if (state.loading) { main.innerHTML = `<p class="muted">${esc(TT.loading)}</p>`; return; }
  if (state.error && !isOrganizer()) {
    main.innerHTML = `${signInHtml()}<a class="btn block" href="/hub.html">${esc(TT.backHub)}</a>`;
    return;
  }
  if (state.error) {
    main.innerHTML = `<div class="card bad"><p>${esc(state.error)}</p></div><a class="btn block" href="/hub.html">${esc(TT.backHub)}</a>`;
    return;
  }
  if (!isOrganizer()) { main.innerHTML = signInHtml(); return; }
  if (!state.slug) {
    main.innerHTML = `<div class="empty"><span class="empty-icon" aria-hidden="true">📊</span><p>${esc(TT.notFound)}</p></div>`;
    return;
  }
  main.innerHTML = `
    ${eventPickerHtml()}
    <p class="small muted">${esc(TT.adminHint)}</p>
    ${ratingsHtml()}
    ${surveyHtml()}
    ${queueHtml()}
    ${recordingsHtml()}
    <a class="btn block" href="/recap.html?e=${encodeURIComponent(state.slug)}">${esc(TT.title)}</a>`;
}

// ---------- events ----------

main.addEventListener('click', async (e) => {
  const TT = T();
  const row = e.target.closest('tr[data-session]');
  if (row) {
    const sid = row.dataset.session;
    if (state.commentsFor === sid) {
      state.commentsFor = null;
      state.comments = [];
    } else {
      try {
        state.comments = (await api(`${eventPath()}/feedback/summary?session=${encodeURIComponent(sid)}`)).comments ?? [];
        state.commentsFor = sid;
      } catch {
        toast(TT.errorGeneric);
      }
    }
    render();
    return;
  }
  const modBtn = e.target.closest('[data-moderate]');
  if (modBtn) {
    const [id, status] = modBtn.dataset.moderate.split(':');
    try {
      await api(`${eventPath()}/photos/${encodeURIComponent(id)}`, { method: 'PATCH', body: { status } });
      await loadQueue();
      render();
    } catch {
      toast(TT.errorGeneric);
    }
    return;
  }
  if (e.target.closest('#addrec')) {
    state.editRecs.push({ sessionId: '', url: '', title: '' });
    render();
    return;
  }
  const delBtn = e.target.closest('[data-recdel]');
  if (delBtn) {
    state.editRecs.splice(Number(delBtn.dataset.recdel), 1);
    render();
    return;
  }
  if (e.target.closest('#saverecs')) {
    // collect editor inputs
    for (const el of main.querySelectorAll('[data-rec]')) {
      const [i, field] = el.dataset.rec.split(':');
      const rec = state.editRecs[Number(i)];
      if (!rec) continue;
      if (field === 'title') rec.title = el.value;
      else if (field === 'url') rec.url = el.value.trim();
      else if (field === 'session') rec.sessionId = el.value;
    }
    state.busy = true;
    render();
    try {
      const res = await api(`${eventPath()}/recordings`, { method: 'PUT', body: { recordings: state.editRecs } });
      state.editRecs = (res.recordings ?? []).map((r) => ({ sessionId: r.session_id ?? '', url: r.url, title: r.title }));
      state.msg = TT.recordingsSaved;
      toast(TT.recordingsSaved);
    } catch (err) {
      state.msg = err.code === 'invalid_url' ? TT.invalidUrl : TT.errorGeneric;
      toast(state.msg);
    }
    state.busy = false;
    render();
    return;
  }
  if (e.target.closest('#devlogin')) {
    try {
      const email = main.querySelector('#devemail')?.value.trim();
      await devLogin(isEmail(email) ? email : 'admin@example.com');
      await load();
    } catch {
      toast(TT.errorGeneric);
    }
    return;
  }
});

main.addEventListener('change', (e) => {
  if (e.target.id === 'eventSel') {
    state.slug = e.target.value;
    history.replaceState(null, '', `/feedback-admin.html?event=${encodeURIComponent(state.slug)}`);
    state.summary = null;
    state.survey = null;
    state.queue = [];
    state.commentsFor = null;
    state.comments = [];
    load().catch(() => render());
  }
});

main.addEventListener('submit', async (e) => {
  const TT = T();
  if (e.target.id === 'devform') {
    e.preventDefault();
    const email = main.querySelector('#devemail')?.value.trim() ?? '';
    if (!isEmail(email)) return;
    state.loginEmail = email;
    try {
      await api('/api/auth/request', { method: 'POST', body: { email } });
      state.msg = TT.linkSent;
    } catch {
      state.msg = TT.errorGeneric;
    }
    render();
  }
});

load();
