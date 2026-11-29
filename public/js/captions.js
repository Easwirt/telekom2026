/* Evvy — live captions with on-demand translation (task 23, stories 31-32).
   Attendee view: large caption text, session picker, EN/SK/DE language switch.
   Captions arrive over the shared /ws socket ({type:'caption'}) with polling
   as a fallback; non-matching languages are translated server-side on the
   next fetch. Staff/speaker/admin also get a caption console; admins can run
   the scripted demo transcript (mocked fallback — live STT comes from task 30). */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator, normalizeLang } from './i18n.js';
import { DICT } from './i18n/networking.js';

const T = translator(DICT, getLang());
const main = document.getElementById('main');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const POLL_MS = 3000;
const LANGS = ['en', 'sk', 'de'];

const state = {
  user: null,
  slug: null,
  sessions: [],
  sessionId: '',
  lang: normalizeLang(getLang()),
  captions: [],
  ws: null,
  pollTimer: null,
  demoSource: null,
  demoStatus: '',
};

const lastSeq = () => (state.captions.length ? state.captions[state.captions.length - 1].seq : 0);

function captionRow(c) {
  const time = c.created_at
    ? `<time>${esc(new Date(c.created_at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }))}</time>`
    : '';
  const original = c.translated ? '' : `<span class="tag">${esc(T('capOriginal'))}</span>`;
  return `
    <div class="capline">
      ${time}${original}
      <p>${esc(c.text)}</p>
    </div>`;
}

function render() {
  const sessionOptions = state.sessions
    .map((s) => `<option value="${esc(s.id)}" ${s.id === state.sessionId ? 'selected' : ''}>${esc(s.title)} (${esc(s.start)}–${esc(s.end)})</option>`)
    .join('');
  const staff = state.user && ['admin', 'staff', 'speaker'].includes(state.user.role);
  const isAdmin = state.user?.role === 'admin';
  main.innerHTML = `
    <label class="small" for="sessionpick">${esc(T('capSession'))}</label>
    <select id="sessionpick">${sessionOptions}</select>
    <p class="small muted">${esc(T('capMocked'))}</p>
    <div class="sugg" role="group" aria-label="${esc(T('capLanguage'))}">
      ${LANGS.map((l) => `<button class="chip ${state.lang === l ? 'on' : ''}" data-lang="${l}">${l.toUpperCase()}</button>`).join('')}
    </div>
    <section>
      <div class="row between">
        <span class="live"><span class="dot pulse" style="display:inline-block"></span> ${esc(T('capLive'))}</span>
        <span class="small muted num">${state.captions.length}</span>
      </div>
      <div class="captions capview" id="capbox" aria-live="polite">
        ${state.captions.length
          ? state.captions.map(captionRow).join('')
          : `<p class="capwait">${esc(T('capWaiting'))}</p>`}
      </div>
    </section>
    ${staff ? staffPanel(isAdmin) : ''}
  `;
  wire(staff);
}

function staffPanel(isAdmin) {
  return `
    <section>
      <h3>${esc(T('capStaffPanel'))}</h3>
      <div class="card">
        <p class="muted">${esc(T('capStaffHint'))}</p>
        <div class="field">
          <label for="capLang">${esc(T('capLanguage'))}</label>
          <select id="capLang">
            ${LANGS.map((l) => `<option value="${l}" ${l === 'en' ? 'selected' : ''}>${l.toUpperCase()}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="capText">${esc(T('capSend'))}</label>
          <input id="capText" maxlength="2000" placeholder="${esc(T('capPlaceholder'))}">
        </div>
        <div class="row wrap">
          <button class="btn primary" id="sendCap">${esc(T('capSend'))}</button>
          ${isAdmin ? `<button class="btn" id="startDemo">${esc(T('capStartDemo'))}</button>` : ''}
        </div>
        ${isAdmin ? '' : `<p class="small muted">${esc(T('capDemoAdminOnly'))}</p>`}
        <p class="small" id="demoStatus" role="status">${esc(state.demoStatus)}</p>
      </div>
    </section>`;
}

function scrollCaptions() {
  const box = document.getElementById('capbox');
  if (box) box.scrollTop = box.scrollHeight;
}

function applyCaptions(list) {
  for (const c of list) {
    if (state.captions.some((x) => x.id === c.id)) continue;
    state.captions.push(c);
  }
  state.captions.sort((a, b) => a.seq - b.seq);
}

async function poll() {
  if (!state.sessionId) return;
  try {
    const slug = encodeURIComponent(state.slug);
    const list = await api(`/api/events/${slug}/captions?session=${encodeURIComponent(state.sessionId)}&lang=${state.lang}&after=${lastSeq()}`);
    if (Array.isArray(list) && list.length) {
      applyCaptions(list);
      const box = document.getElementById('capbox');
      if (box) {
        const fresh = state.captions.slice(-list.length).map(captionRow).join('');
        const wait = box.querySelector('.capwait');
        if (wait) wait.remove();
        box.insertAdjacentHTML('beforeend', fresh);
        scrollCaptions();
      }
    }
  } catch { /* keep polling quietly */ }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(poll, POLL_MS);
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

function connectWs() {
  if (state.ws) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'join', room: `event:${state.slug}` }));
  };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg?.type !== 'caption' || !msg.payload?.caption) return;
    // The WS payload is the original line; refetch it in the viewer language.
    poll();
  };
  ws.onclose = () => {
    state.ws = null;
    setTimeout(connectWs, 5000);
  };
}

function startDemo() {
  if (state.demoSource) return;
  const slug = encodeURIComponent(state.slug);
  const url = `/api/events/${slug}/captions/stream-demo?session=${encodeURIComponent(state.sessionId)}`;
  const source = new EventSource(url);
  state.demoSource = source;
  state.demoStatus = T('capDemoRunning');
  const status = document.getElementById('demoStatus');
  if (status) status.textContent = state.demoStatus;
  source.addEventListener('end', () => {
    state.demoStatus = T('capDemoDone');
    const el = document.getElementById('demoStatus');
    if (el) el.textContent = state.demoStatus;
    source.close();
    state.demoSource = null;
  });
  source.onerror = () => {
    // 401/403 land here — the demo is admin-only.
    if (source.readyState === EventSource.CLOSED) {
      state.demoSource = null;
      state.demoStatus = T('capDemoAdminOnly');
      const el = document.getElementById('demoStatus');
      if (el) el.textContent = state.demoStatus;
    }
  };
}

async function sendCaption() {
  const input = document.getElementById('capText');
  const text = input.value.trim();
  if (!text) return;
  const lang = document.getElementById('capLang').value;
  try {
    await api(`/api/events/${encodeURIComponent(state.slug)}/captions`, {
      method: 'POST',
      body: { sessionId: state.sessionId, lang, text },
    });
    input.value = '';
    state.demoStatus = T('capSent');
  } catch (err) {
    state.demoStatus = err instanceof ApiError && err.status === 403 ? T('capDemoAdminOnly') : T('errorGeneric');
  }
  const el = document.getElementById('demoStatus');
  if (el) el.textContent = state.demoStatus;
}

function wire(staff) {
  const pick = document.getElementById('sessionpick');
  if (pick) {
    pick.onchange = async () => {
      state.sessionId = pick.value;
      state.captions = [];
      render();
      await poll();
    };
  }
  for (const chip of main.querySelectorAll('[data-lang]')) {
    chip.onclick = async () => {
      state.lang = chip.dataset.lang;
      setLang(state.lang);
      state.captions = [];
      render();
      await poll(); // refetch everything in the chosen language
    };
  }
  if (staff) {
    document.getElementById('sendCap').onclick = sendCaption;
    const demoBtn = document.getElementById('startDemo');
    if (demoBtn) demoBtn.onclick = startDemo;
    const text = document.getElementById('capText');
    if (text) text.onkeydown = (e) => { if (e.key === 'Enter') sendCaption(); };
  }
}

function renderError(text) {
  main.innerHTML = `<div class="card"><p class="muted">${esc(text)}</p><a class="btn block" href="/hub.html">Hub</a></div>`;
}

function renderLogin() {
  main.innerHTML = `
    <div class="card login">
      <p class="muted">${esc(T('capMocked'))}</p>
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

async function boot() {
  document.title = `Evvy — ${T('capTitle')}`;
  document.getElementById('pageTitle').textContent = T('capTitle');
  const langBtn = document.getElementById('langBtn');
  langBtn.textContent = getLang().toUpperCase();
  langBtn.onclick = () => {
    setLang(nextLang(getLang()));
    location.reload();
  };

  try {
    state.user = await getSession();
  } catch { state.user = null; }
  // Reading captions is public — no sign-in gate, unlike the staff console.

  try {
    state.slug = new URLSearchParams(location.search).get('event');
    const events = await api('/api/events');
    if (!state.slug) state.slug = events[0]?.slug;
    if (!state.slug) return renderError(T('notFound'));
    const slug = encodeURIComponent(state.slug);
    const config = await api(`/api/events/${slug}/config`);
    state.sessions = config.sessions ?? [];
    state.sessionId = new URLSearchParams(location.search).get('session') || state.sessions[0]?.id || '';
    if (!state.sessionId) return renderError(T('notFound'));
    if (!state.user) {
      // Public read: render the attendee view, plus a small sign-in card for
      // people who want to use the console. Guests stay on polling — the WS
      // endpoint requires a session, so connecting here would just 401-loop.
      render();
      await poll();
      startPolling();
      renderLoginBelow();
      return;
    }
    render();
    await poll();
    startPolling();
    connectWs();
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return renderError(T('notFound'));
    renderError(err.message || T('errorGeneric'));
  }
}

// Renders the compact sign-in card under the attendee view (public page).
function renderLoginBelow() {
  const section = document.createElement('section');
  section.innerHTML = `
    <h3>${esc(T('loginTitle'))}</h3>
    <div class="card login">
      <p class="muted">${esc(T('signInNeeded'))}</p>
      <form id="loginform2" class="login-form">
        <input type="email" name="email" placeholder="${esc(T('emailLabel'))}" autocomplete="email" inputmode="email" required>
        <button class="btn primary block" type="submit">${esc(T('sendLink'))}</button>
      </form>
      <div id="loginmsg2" class="small" role="status" style="min-height:18px"></div>
    </div>`;
  main.appendChild(section);
  const form = section.querySelector('#loginform2');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const msg = section.querySelector('#loginmsg2');
    if (!isEmail(form.email.value)) { msg.textContent = T('errorGeneric'); return; }
    try {
      await api('/api/auth/request', { method: 'POST', body: { email: form.email.value.trim() } });
      msg.textContent = T('linkSent');
    } catch {
      msg.textContent = T('errorGeneric');
    }
  };
}

window.addEventListener('beforeunload', () => {
  stopPolling();
  state.ws?.close();
  state.demoSource?.close();
});

boot();
