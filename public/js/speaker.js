/* Evvy — speaker portal (task 20, stories 101-103, 109, 81-82).
   Speaker mode over one DB: my profile, my sessions with room directions,
   and materials (upload/list/delete). Files go to POST /api/events/:slug/
   materials (multipart); the public list + downloads are the same objects
   attendees see. <section id="qa-slot"> is reserved for task 22 (Q&A tab). */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { DICT } from './i18n/speaker.js';

const T = translator(DICT, getLang());
const main = document.getElementById('main');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const KIND_KEY = { slides: 'kindSlides', doc: 'kindDoc', link: 'kindLink' };

let state = { user: null, slug: null, speaker: null, sessions: [], materials: [] };

function initials(name) {
  return String(name ?? '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('') || '?';
}

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function errText(err) {
  if (err instanceof ApiError) {
    if (err.status === 400 && err.body?.error === 'invalid_file_type') return T('invalidFileType');
    if (err.status === 400 && err.body?.error === 'file_too_large') return T('tooLarge');
  }
  return T('uploadFailed');
}

/* ---------- rendering ---------- */

function renderProfile() {
  const s = state.speaker;
  return `
    <section>
      <h3>${esc(T('profile'))}</h3>
      <form id="profileform" class="card">
        <div class="row">
          ${s.photo_url
            ? `<img class="avatar" src="${esc(s.photo_url)}" alt="" style="object-fit:cover">`
            : `<span class="avatar" aria-hidden="true">${esc(initials(s.name))}</span>`}
          <div class="stack" style="gap:2px">
            <strong>${esc(s.name)}</strong>
            <span class="muted">${esc(s.role || '')}</span>
          </div>
        </div>
        <p class="muted">${esc(T('profileHint'))}</p>
        <div class="field">
          <label for="pRole">${esc(T('jobRole'))}</label>
          <input id="pRole" name="role" type="text" maxlength="200" value="${esc(s.role ?? '')}" placeholder="${esc(T('jobRole'))}">
        </div>
        <div class="field">
          <label for="pBio">${esc(T('bio'))}</label>
          <textarea id="pBio" name="bio" maxlength="4000" rows="4" style="min-height:110px;font-family:var(--font);font-size:16px" placeholder="${esc(T('bioPlaceholder'))}">${esc(s.bio ?? '')}</textarea>
        </div>
        <div class="field">
          <label for="pPhoto">${esc(T('photoUrl'))}</label>
          <input id="pPhoto" name="photo_url" type="url" maxlength="500" value="${esc(s.photo_url ?? '')}" placeholder="${esc(T('photoPlaceholder'))}">
        </div>
        <button class="btn primary" type="submit">${esc(T('save'))}</button>
      </form>
    </section>`;
}

function sessionRow(se) {
  const roomBits = [se.room?.name, se.room?.building, se.room?.floor].filter(Boolean).join(' · ');
  return `
    <div class="item">
      <div class="row between wrap">
        <strong>${esc(se.title)}</strong>
        <span class="small muted num">${esc(se.start)}–${esc(se.end)}</span>
      </div>
      <span class="small muted">${esc(T('room'))}: ${esc(roomBits || '—')}</span>
      ${se.route_url ? `<a class="btn" href="${esc(se.route_url)}">🧭 ${esc(T('directions'))}</a>` : ''}
    </div>`;
}

function renderSessions() {
  return `
    <section>
      <h3>${esc(T('mySessions'))}</h3>
      ${state.sessions.length === 0
        ? `<div class="card flat"><p class="muted">${esc(T('noSessions'))}</p></div>`
        : `<div class="stack">${state.sessions.map(sessionRow).join('')}</div>`}
    </section>`;
}

function materialRow(m) {
  const kind = KIND_KEY[m.kind] ? T(KIND_KEY[m.kind]) : esc(m.kind);
  const hidden = m.visible_from === 'after_session'
    ? `<span class="tag warn">${esc(T('hiddenUntilSessionEnd'))}</span>` : '';
  return `
    <div class="item" data-id="${esc(m.id)}">
      <div class="row between wrap">
        <strong>${esc(m.title)}</strong>
        <span class="row" style="gap:6px">${hidden}<span class="tag">${esc(kind)}</span></span>
      </div>
      ${m.session_title ? `<span class="small muted">${esc(m.session_title)}</span>` : ''}
      <div class="row wrap">
        <a class="btn" href="${esc(m.url ?? '#')}" ${m.kind === 'link' ? 'target="_blank" rel="noopener"' : ''}>⬇ ${esc(T('download'))}</a>
        <button class="btn danger" data-del="${esc(m.id)}">${esc(T('delete'))}</button>
      </div>
    </div>`;
}

function renderMaterials() {
  return `
    <section>
      <h3>${esc(T('materials'))}</h3>
      <form id="uploadform" class="card">
        <p class="muted">${esc(T('materialsHint'))}</p>
        <div class="field">
          <label for="mTitle">${esc(T('matTitle'))}</label>
          <input id="mTitle" name="title" type="text" maxlength="200" required placeholder="${esc(T('matTitlePlaceholder'))}">
        </div>
        <div class="grid2">
          <div class="field">
            <label for="mKind">${esc(T('kind'))}</label>
            <select id="mKind" name="kind">
              <option value="slides">${esc(T('kindSlides'))}</option>
              <option value="doc">${esc(T('kindDoc'))}</option>
              <option value="link">${esc(T('kindLink'))}</option>
            </select>
          </div>
          <div class="field">
            <label for="mSession">${esc(T('session'))}</label>
            <select id="mSession" name="session_id">
              <option value="">${esc(T('sessionNone'))}</option>
              ${state.sessions.map((se) => `<option value="${esc(se.id)}">${esc(se.title)}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="field">
          <label for="mVisible">${esc(T('visibility'))}</label>
          <select id="mVisible" name="visible_from">
            <option value="now">${esc(T('visibleNow'))}</option>
            <option value="after_session">${esc(T('visibleAfter'))}</option>
          </select>
        </div>
        <div class="field" id="filefield">
          <label for="mFile">${esc(T('file'))}</label>
          <input id="mFile" name="file" type="file" accept=".pdf,.pptx,.png,.jpg,.jpeg,.txt">
        </div>
        <div class="field" id="urlfield" hidden>
          <label for="mUrl">${esc(T('linkUrl'))}</label>
          <input id="mUrl" name="url" type="url" placeholder="https://…">
        </div>
        <button class="btn primary" type="submit">${esc(T('upload'))}</button>
      </form>
      <h3 style="margin-top:var(--s3)">${esc(T('yourMaterials'))}</h3>
      ${state.materials.length === 0
        ? `<div class="card flat"><p class="muted">${esc(T('noMaterials'))}</p></div>`
        : `<div class="stack">${state.materials.map(materialRow).join('')}</div>`}
    </section>`;
}

function renderApp() {
  main.innerHTML = `
    ${renderProfile()}
    ${renderSessions()}
    ${renderMaterials()}
    <section id="qa-slot" aria-label="Q&A"></section>
    <a class="hublink" href="/hub.html"><span>${esc(T('backToHub'))}</span><span aria-hidden="true">›</span></a>`;
  wireApp();
}

/* ---------- actions ---------- */

function wireApp() {
  const profileForm = document.getElementById('profileform');
  profileForm.onsubmit = async (e) => {
    e.preventDefault();
    const btn = profileForm.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const data = await api(`/api/events/${encodeURIComponent(state.slug)}/me/speaker`, {
        method: 'PATCH',
        body: {
          role: profileForm.role.value.trim(),
          bio: profileForm.bio.value,
          photo_url: profileForm.photo_url.value.trim(),
        },
      });
      state.speaker = { ...state.speaker, ...data.speaker };
      toast(T('saved'));
      renderApp();
    } catch {
      toast(T('saveFailed'));
    } finally {
      btn.disabled = false;
    }
  };

  const kindSel = document.getElementById('mKind');
  const urlField = document.getElementById('urlfield');
  const fileField = document.getElementById('filefield');
  const syncKind = () => {
    const isLink = kindSel.value === 'link';
    urlField.hidden = !isLink;
    fileField.hidden = isLink;
    document.getElementById('mFile').required = !isLink;
    document.getElementById('mUrl').required = isLink;
  };
  kindSel.onchange = syncKind;
  syncKind();

  const uploadForm = document.getElementById('uploadform');
  uploadForm.onsubmit = async (e) => {
    e.preventDefault();
    const btn = uploadForm.querySelector('button[type=submit]');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = T('uploading');
    try {
      const res = await fetch(`/api/events/${encodeURIComponent(state.slug)}/materials`, {
        method: 'POST',
        body: new FormData(uploadForm),
        credentials: 'same-origin',
      });
      if (!res.ok) {
        let body = null;
        try { body = await res.json(); } catch { /* empty */ }
        throw new ApiError(res.status, body);
      }
      uploadForm.reset();
      syncKind();
      toast(T('uploaded'));
      await loadMaterials();
      renderApp();
    } catch (err) {
      toast(errText(err));
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  };

  for (const btn of main.querySelectorAll('[data-del]')) {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/api/events/${encodeURIComponent(state.slug)}/materials/${encodeURIComponent(btn.dataset.del)}`, { method: 'DELETE' });
        toast(T('deleted'));
        await loadMaterials();
        renderApp();
      } catch {
        toast(T('deleteFailed'));
        btn.disabled = false;
      }
    };
  }
}

/* ---------- data ---------- */

async function loadMe(slug) {
  const data = await api(`/api/events/${encodeURIComponent(slug)}/me/speaker`);
  state.speaker = data.speaker;
  state.sessions = data.sessions ?? [];
}

async function loadMaterials() {
  try {
    state.materials = await api(`/api/events/${encodeURIComponent(state.slug)}/me/materials`);
  } catch {
    state.materials = [];
  }
}

/* ---------- entry states ---------- */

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
      <a class="btn block" href="/hub.html">${esc(T('backToHub'))}</a>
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
        await devLogin(isEmail(form.email.value) ? form.email.value.trim() : 'spk@example.com');
        location.reload();
      } catch {
        document.getElementById('loginmsg').textContent = T('errorGeneric');
      }
    };
  });
}

function renderMessage(text) {
  main.innerHTML = `
    <div class="card">
      <p class="muted">${esc(text)}</p>
      <a class="btn block" href="/hub.html">${esc(T('backToHub'))}</a>
    </div>`;
}

async function boot() {
  document.title = `Evvy — ${T('title')}`;
  document.getElementById('pageTitle').textContent = T('title');
  document.getElementById('captureLink')?.replaceChildren(T('capture'));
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
      const events = await api('/api/events');
      state.slug = events[0]?.slug;
    }
    if (!state.slug) return renderMessage(T('notFound'));

    await loadMe(state.slug);
    await loadMaterials();
    renderApp();
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return renderMessage(T('notLinked'));
    if (err instanceof ApiError && err.status === 403) return renderMessage(T('speakersOnly'));
    renderMessage(T('errorGeneric'));
  }
}

boot();
