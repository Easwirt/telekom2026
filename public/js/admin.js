/* Evvy admin — bare-bones event editor (task 04 PoC).
   Lists events, creates one (name/slug/date), edits the full config as a
   JSON textarea with save, and toggles publish status. No form builder. */

import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { I18N, translator, storedLang, applyI18n } from './i18n.js';

const L = storedLang();
// Callable-proxy translator: T('key') and T.key both work (task 27 unify).
const T = translator(I18N, L);

const root = document.getElementById('admin-root');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let selected = null; // slug of the event being edited

function msg(text, ok = false) {
  const el = document.getElementById('adminmsg');
  if (el) {
    el.textContent = text;
    el.style.color = ok ? 'var(--ok)' : 'var(--bad)';
    clearTimeout(msg._t);
    msg._t = setTimeout(() => { el.textContent = ''; }, 4000);
  }
}

async function refresh() {
  const events = await api('/api/admin/events');
  await render(events);
}

async function render(events) {
  const cur = events.find((e) => e.slug === selected);
  root.innerHTML = `
    <h2 style="margin:0">${esc(T('adminTitle'))}</h2>
    <p class="muted">${esc(T('adminHint'))}</p>
    <div id="adminmsg" class="small" role="status" style="min-height:18px"></div>

    <form id="createform" class="card">
      <strong>${esc(T('createEvent'))}</strong>
      <input name="name" placeholder="${esc(T('name'))}" required maxlength="200" autocomplete="off">
      <input name="slug" placeholder="${esc(T('slug'))} (poc)" required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxlength="80" autocomplete="off">
      <input name="date" placeholder="${esc(T('date'))} (2026-12-01)" maxlength="40" autocomplete="off">
      <button class="btn primary" type="submit">${esc(T('create'))}</button>
    </form>

    <h3>${esc(T('adminTitle'))}</h3>
    <div class="stack">
      ${events.map((e) => `
        <div class="eventrow ${e.slug === selected ? 'on' : ''}" data-slug="${esc(e.slug)}" role="button" tabindex="0">
          <span class="meta">
            <strong>${esc(e.name)}</strong>
            <span class="muted" style="display:block">${esc(e.slug)}${e.date ? ' · ' + esc(e.date) : ''}</span>
          </span>
          <span class="badge ${e.status === 'published' ? 'ok' : ''}">${esc(e.status === 'published' ? T('published') : T('draft'))}</span>
        </div>`).join('') || `<p class="muted">—</p>`}
    </div>

    ${cur ? `
      <h3>${esc(T('editConfig'))}: ${esc(cur.slug)}</h3>
      <div class="card">
        <div class="row between">
          <span class="badge ${cur.status === 'published' ? 'ok' : ''}">${esc(cur.status === 'published' ? T('published') : T('draft'))}</span>
          <button id="pubtoggle" class="btn">${esc(cur.status === 'published' ? T('unpublish') : T('publish'))}</button>
        </div>
        <textarea id="cfgjson" spellcheck="false" style="min-height:320px"></textarea>
        <button id="cfgsave" class="btn primary block">${esc(T('saveConfig'))}</button>
      </div>` : ''}
  `;

  document.getElementById('createform').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const body = { name: f.name.value.trim(), slug: f.slug.value.trim() };
      if (f.date.value.trim()) body.date = f.date.value.trim();
      const data = await api('/api/admin/events', { method: 'POST', body });
      selected = data.event.slug;
      f.reset();
      msg(T('created'), true);
      await refresh();
    } catch (err) {
      msg(err instanceof ApiError && err.body?.error === 'slug_taken' ? `${T('jsonError')}: slug` : `Error: ${err.message}`);
    }
  };

  for (const row of root.querySelectorAll('.eventrow')) {
    const open = async () => { selected = row.dataset.slug; await refresh(); };
    row.onclick = open;
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
  }

  if (!cur) return;

  {
    const ta = document.getElementById('cfgjson');
    try {
      const config = await api(`/api/events/${encodeURIComponent(cur.slug)}/config`);
      ta.value = JSON.stringify(config, null, 2);
    } catch {
      ta.value = '{\n  "event": { "name": ' + JSON.stringify(cur.name) + ', "date": ' + JSON.stringify(cur.date) + ' }\n}';
    }

    document.getElementById('cfgsave').onclick = async () => {
      let body;
      try {
        body = JSON.parse(ta.value);
      } catch (err) {
        msg(`${T('jsonError')}: ${err.message}`);
        return;
      }
      try {
        await api(`/api/admin/events/${encodeURIComponent(cur.slug)}/config`, { method: 'PUT', body });
        msg(T('configSaved'), true);
      } catch (err) {
        msg(err instanceof ApiError && err.body?.error === 'invalid_config' ? `${T('jsonError')}: ${err.body.message ?? ''}` : `Error: ${err.message}`);
      }
    };

    document.getElementById('pubtoggle').onclick = async () => {
      try {
        await api(`/api/admin/events/${encodeURIComponent(cur.slug)}/publish`, { method: 'POST', body: { published: cur.status !== 'published' } });
        msg(cur.status === 'published' ? T('statusDraft') : T('statusPublished'), true);
        await refresh();
      } catch (err) {
        msg(`Error: ${err.message}`);
      }
    };
  }
}

async function boot() {
  applyI18n(L);
  let user = null;
  try { user = await getSession(); } catch { /* treated as logged out */ }

  if (!user) {
    // Inline sign-in: magic link plus the dev-login shortcut when enabled.
    root.innerHTML = `
      <div class="card login">
        <h2 style="margin:0">${esc(T('loginTitle'))}</h2>
        <p class="muted">${esc(T('adminOnly'))}</p>
        <form id="adminlogin" class="login-form">
          <input type="email" name="email" placeholder="${esc(T('email'))}" autocomplete="email" inputmode="email" required>
          <button class="btn primary block" type="submit">${esc(T('signIn'))}</button>
        </form>
        <div id="adminmsg" class="small" role="status" style="min-height:18px"></div>
        <button id="admindev" class="btn block" hidden>🛠 ${esc(T('devLogin'))}</button>
        <a class="btn block" href="/">${esc(T('openApp'))}</a>
      </div>`;
    const form = document.getElementById('adminlogin');
    form.onsubmit = async (e) => {
      e.preventDefault();
      const email = form.email.value;
      const m = document.getElementById('adminmsg');
      if (!isEmail(email)) { m.textContent = T('loginError'); return; }
      try {
        await api('/api/auth/request', { method: 'POST', body: { email: email.trim() } });
        m.textContent = T('checkEmail');
      } catch (err) {
        m.textContent = T('loginError');
      }
    };
    if (await devLoginAvailable()) {
      const btn = document.getElementById('admindev');
      btn.hidden = false;
      btn.onclick = async () => {
        const email = isEmail(form.email.value) ? form.email.value.trim() : 'admin@example.com';
        try {
          await devLogin(email);
          location.reload();
        } catch {
          msg('Dev login failed');
        }
      };
    }
    return;
  }

  if (user.role !== 'admin') {
    root.innerHTML = `
      <div class="card"><h2 style="margin:0">${esc(T('adminTitle'))}</h2>
        <p class="muted">${esc(T('adminOnly'))}</p>
        <p class="small">${esc(T('signedInAs'))}: <strong>${esc(user.name || user.email)}</strong> (${esc(user.role)})</p>
        <a class="btn block" href="/">${esc(T('openApp'))}</a></div>`;
    return;
  }

  try {
    await refresh();
  } catch (err) {
    root.innerHTML = `<div class="card"><p class="muted">Error: ${esc(err.message)}</p><a class="btn block" href="/hub.html">${esc(T('backToHub'))}</a></div>`;
  }
}

boot();
