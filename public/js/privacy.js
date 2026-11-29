/* Evvy — attendee privacy page (task 26). Download your data as JSON,
   delete your account + every linked row (with an explicit DELETE confirm and
   a fresh session), and jump to the notification center for the
   notification/visibility toggles. EN/SK/DE strings in i18n/privacy.js. */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { PRIVACY_I18N } from './i18n/privacy.js';

const state = {
  lang: getLang(),
  me: null,
  devAvailable: false,
  busy: false,
  message: '',
};

const main = document.getElementById('main');
const langBtn = document.getElementById('langBtn');
const titleEl = document.getElementById('pageTitle');
const sheetRoot = document.getElementById('sheetRoot');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const T = () => translator(PRIVACY_I18N, state.lang);

/* ---------- rendering ---------- */

function render() {
  const t = T();
  document.documentElement.lang = state.lang;
  langBtn.textContent = state.lang.toUpperCase();
  titleEl.textContent = t.title;

  let body;
  if (!state.me) {
    body = renderLogin(t);
  } else {
    body = `
      <div class="card">
        <span class="tag acc">${esc(t.signedInAs)}</span>
        <strong>${esc(state.me.email)}</strong>
        <div class="row between wrap">
          <a class="btn" href="/notifications.html">${esc(t.prefsLink)}</a>
          <button class="btn ghost" id="signOutBtn">${esc(t.signOut)}</button>
        </div>
      </div>
      <section class="card ok">
        <strong>${esc(t.exportTitle)}</strong>
        <span class="muted small">${esc(t.exportHint)}</span>
        <button class="btn primary block" id="exportBtn">${esc(t.exportBtn)}</button>
      </section>
      <section class="card bad">
        <strong>${esc(t.deleteTitle)}</strong>
        <span class="muted small">${esc(t.deleteHint)}</span>
        <button class="btn danger block" id="deleteBtn">${esc(t.deleteBtn)}</button>
      </section>`;
  }
  main.innerHTML = `${state.message ? `<div class="card flat"><p class="small" role="status">${esc(state.message)}</p></div>` : ''}
    ${body}
    <p class="muted small" style="text-align:center;margin:0"><a href="/hub.html" style="color:inherit">${esc(t.home)}</a></p>`;
  wire();
}

function renderLogin(t) {
  return `
    <div class="card login">
      <p class="muted">${esc(t.signInNeeded)}</p>
      <form id="loginform" class="login-form">
        <input type="email" name="email" placeholder="${esc(t.emailLabel)}" autocomplete="email" inputmode="email" required>
        <button class="btn primary block" type="submit">${esc(t.sendLink)}</button>
      </form>
      <div id="loginmsg" class="small" role="status" style="min-height:18px"></div>
      ${state.devAvailable ? `
        <form id="devform" class="field">
          <label for="devemail">${esc(t.devLogin)}</label>
          <input id="devemail" type="email" inputmode="email" autocomplete="email" placeholder="att@example.com" required>
          <button class="btn block" type="submit">🛠 ${esc(t.devLogin)}</button>
        </form>` : ''}
      <a class="btn block" href="/hub.html">Evvy</a>
    </div>`;
}

/* ---------- actions ---------- */

async function downloadExport() {
  const t = T();
  try {
    const res = await fetch('/api/me/export', { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `evvy-export-${state.me?.id ?? 'me'}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    state.message = t.exportDone;
  } catch {
    state.message = t.errorGeneric;
  }
  render();
}

function confirmSheet() {
  const t = T();
  sheetRoot.innerHTML = `
    <div class="overlay" id="overlay">
      <div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(t.deleteConfirmTitle)}">
        <strong>${esc(t.deleteConfirmTitle)}</strong>
        <span class="muted small">${esc(t.deleteConfirmHint)}</span>
        <form id="confirmForm" class="field">
          <input id="confirmInput" type="text" placeholder="${esc(t.deleteConfirmPlaceholder)}" autocomplete="off" required>
          <button class="btn danger block" type="submit">${esc(t.deleteGo)}</button>
          <button class="btn ghost block" type="button" id="cancelBtn">${esc(t.cancel)}</button>
        </form>
      </div>
    </div>`;
  const close = () => { sheetRoot.innerHTML = ''; };
  document.getElementById('cancelBtn').onclick = close;
  document.getElementById('overlay').onclick = (e) => { if (e.target.id === 'overlay') close(); };
  document.getElementById('confirmForm').onsubmit = async (e) => {
    e.preventDefault();
    await deleteMe(document.getElementById('confirmInput').value.trim());
  };
}

async function deleteMe(confirmText) {
  const t = T();
  try {
    await api('/api/me', { method: 'DELETE', body: { confirm: confirmText } });
    state.me = null;
    state.message = t.deleteDone;
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      state.message = t.deleteLastAdmin;
    } else if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      state.me = null;
      state.message = t.deleteReauth;
    } else if (err instanceof ApiError && err.status === 400) {
      state.message = t.deleteConfirmHint;
    } else {
      state.message = t.errorGeneric;
    }
  }
  sheetRoot.innerHTML = '';
  render();
}

/* ---------- wiring ---------- */

function wire() {
  langBtn.onclick = () => {
    state.lang = nextLang(state.lang);
    setLang(state.lang);
    render();
  };

  const signOut = document.getElementById('signOutBtn');
  if (signOut) {
    signOut.onclick = async () => {
      try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
      state.me = null;
      render();
    };
  }

  const exportBtn = document.getElementById('exportBtn');
  if (exportBtn) exportBtn.onclick = downloadExport;

  const deleteBtn = document.getElementById('deleteBtn');
  if (deleteBtn) deleteBtn.onclick = confirmSheet;

  const loginForm = document.getElementById('loginform');
  if (loginForm) {
    loginForm.onsubmit = async (e) => {
      e.preventDefault();
      const msg = document.getElementById('loginmsg');
      if (!isEmail(loginForm.email.value)) { msg.textContent = T().errorGeneric; return; }
      try {
        await api('/api/auth/request', { method: 'POST', body: { email: loginForm.email.value.trim() } });
        msg.textContent = T().linkSent;
      } catch {
        msg.textContent = T().errorGeneric;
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
        document.getElementById('loginmsg').textContent = T().errorGeneric;
      }
    };
  }
}

/* ---------- boot ---------- */

(async () => {
  state.me = await getSession().catch(() => null);
  state.devAvailable = await devLoginAvailable();
  render();
})();
