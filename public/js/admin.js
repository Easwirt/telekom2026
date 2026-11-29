/* Evvy admin — events & templates (task 31). Organizers never edit raw JSON:
   events are created from templates (or an AI draft from a description) and
   edited with forms in the organizer editor. JSON appears only as
   Export JSON (download) and Import JSON (upload with a preview summary).
   The old full-config JSON textarea is gone. */

import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { I18N, translator, storedLang, applyI18n } from './i18n.js';
import { EDITOR_I18N } from './i18n/editor.js';

const L = storedLang();
const DICT = Object.fromEntries(Object.entries(I18N).map(([lang, dict]) => [lang, { ...dict, ...EDITOR_I18N[lang] }]));
// Callable-proxy translator: T('key') and T.key both work (task 27 unify).
const T = translator(DICT, L);

const root = document.getElementById('admin-root');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let selected = null;   // slug of the selected event
let templates = [];    // [{id,name,description,counts}]
let tplChoice = null;  // chosen template id
let aiDraft = null;    // {templateId,templateName,summary,event} preview
let importPreview = null; // {config, fileName} awaiting confirmation

function msg(text, ok = false) {
  const el = document.getElementById('adminmsg');
  if (el) {
    el.textContent = text;
    el.style.color = ok ? 'var(--ok)' : 'var(--bad)';
    clearTimeout(msg._t);
    msg._t = setTimeout(() => { el.textContent = ''; }, 5000);
  }
}

const fileCounts = (config) => ({
  sessions: Array.isArray(config?.sessions) ? config.sessions.length : 0,
  rooms: Array.isArray(config?.rooms) ? config.rooms.length : 0,
  speakers: Array.isArray(config?.speakers) ? config.speakers.length : 0,
  announcements: Array.isArray(config?.announcements) ? config.announcements.length : 0,
  people: Array.isArray(config?.people) ? config.people.length : 0,
});

function countBadges(config) {
  const c = fileCounts(config);
  return [c.sessions, c.rooms, c.speakers, c.announcements].filter(() => true)
    .length ? [
      `${c.sessions} ${T('tplSessions')}`,
      `${c.rooms} ${T('tplRooms')}`,
      `${c.speakers} ${T('tplSpeakers')}`,
      `${c.announcements} ${T('aiCountAnn')}`,
    ].map((s) => `<span class="tag">${esc(s)}</span>`).join(' ') : '';
}

async function refresh() {
  const events = await api('/api/admin/events');
  await render(events);
}

function templateCard(t) {
  const on = tplChoice === t.id ? ' on' : '';
  return `
    <div class="eventrow tpl${on}" data-tpl="${esc(t.id)}" role="button" tabindex="0">
      <span class="meta">
        <strong>${esc(t.name)}</strong>
        <span class="muted" style="display:block">${esc(t.description)}</span>
        <span class="row wrap" style="gap:6px;margin-top:4px">
          <span class="tag">${esc(t.counts.sessions)} ${esc(T('tplSessions'))}</span>
          <span class="tag">${esc(t.counts.rooms)} ${esc(T('tplRooms'))}</span>
          <span class="tag">${esc(t.counts.speakers)} ${esc(T('tplSpeakers'))}</span>
        </span>
      </span>
      <span aria-hidden="true">→</span>
    </div>`;
}

function render(events) {
  const cur = events.find((e) => e.slug === selected);
  root.innerHTML = `
    <h2 style="margin:0">${esc(T('edTitle'))}</h2>
    <p class="muted">${esc(T('edHint'))}</p>
    <div id="adminmsg" class="small" role="status" style="min-height:18px"></div>

    <h3>${esc(T('tplTitle'))}</h3>
    <p class="muted small" style="margin-top:0">${esc(T('tplHint'))}</p>
    <div class="stack" id="tpl-list">
      ${templates.map(templateCard).join('') || `<p class="muted">—</p>`}
    </div>
    <form id="createform" class="card">
      <input name="name" placeholder="${esc(T('name'))}" required maxlength="200" autocomplete="off">
      <input name="slug" placeholder="${esc(T('slug'))}" required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxlength="80" autocomplete="off">
      <input name="date" placeholder="${esc(T('date'))} (2027-05-12)" maxlength="40" autocomplete="off">
      <button class="btn primary" type="submit" ${tplChoice ? '' : 'disabled'}>${esc(T('create'))}</button>
    </form>

    <h3>${esc(T('aiCreateTitle'))}</h3>
    <p class="muted small" style="margin-top:0">${esc(T('aiCreateHint'))}</p>
    <form id="aiform" class="card">
      <textarea name="description" rows="3" style="min-height:84px" maxlength="2000" placeholder="${esc(T('aiCreatePlaceholder'))}"></textarea>
      <button class="btn primary" type="submit">${esc(T('aiCreateTitle'))}</button>
    </form>
    <div id="aidraft">
      ${aiDraft ? `
        <div class="card">
          <strong>${esc(T('aiDraftTitle'))}</strong>
          <p class="small" style="margin:6px 0 0"><span class="tag">${esc(T('aiDraftTemplate'))}: ${esc(aiDraft.templateName)}</span></p>
          ${aiDraft.summary ? `<p class="muted small" style="margin:6px 0 0">${esc(T('aiSummary'))}: ${esc(aiDraft.summary)}</p>` : ''}
          <div class="stack" style="margin-top:8px">
            <input value="${esc(aiDraft.event.name)}" data-draft="name" maxlength="200" autocomplete="off">
            <input value="${esc(aiDraft.event.slug)}" data-draft="slug" pattern="[a-z0-9]+(-[a-z0-9]+)*" maxlength="80" autocomplete="off">
            <input value="${esc(aiDraft.event.date)}" data-draft="date" placeholder="${esc(T('date'))} (2027-05-12)" maxlength="40" autocomplete="off">
            <input value="${esc(aiDraft.event.tagline)}" data-draft="tagline" placeholder="${esc(T('fTagline'))}" maxlength="200" autocomplete="off">
            <input value="${esc(aiDraft.event.venueName)}" data-draft="venueName" placeholder="${esc(T('fVenueName'))}" maxlength="200" autocomplete="off">
          </div>
          <div class="row wrap" style="gap:8px;margin-top:10px">
            <button class="btn primary" id="aidraft-create">${esc(T('aiCreateEvent'))}</button>
            <button class="btn ghost" id="aidraft-discard">${esc(T('aiDiscard'))}</button>
          </div>
        </div>` : ''}
    </div>

    <h3>${esc(T('edManageTitle'))}</h3>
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
      <h3>${esc(cur.name)}</h3>
      <div class="card">
        <div class="row between">
          <span class="badge ${cur.status === 'published' ? 'ok' : ''}">${esc(cur.status === 'published' ? T('published') : T('draft'))}</span>
          <button id="pubtoggle" class="btn">${esc(cur.status === 'published' ? T('unpublish') : T('publish'))}</button>
        </div>
        <div class="row wrap" style="gap:8px;margin-top:10px">
          <a class="btn primary" href="/organizer.html?event=${encodeURIComponent(cur.slug)}">${esc(T('openEditor'))}</a>
          <a class="btn" href="/api/admin/events/${encodeURIComponent(cur.slug)}/export.json" download="export-${esc(cur.slug)}.json">${esc(T('exportJson'))}</a>
        </div>
        <hr class="rule">
        <form id="importform" class="stack">
          <strong>${esc(T('importJson'))}</strong>
          <p class="muted small" style="margin:0">${esc(T('importHint'))}</p>
          <input type="file" name="file" accept=".json,application/json" required>
          <input name="slug" placeholder="${esc(T('slug'))} (optional)" pattern="[a-z0-9]+(-[a-z0-9]+)*" maxlength="80" autocomplete="off">
          <button class="btn" type="submit">${esc(T('importPreview'))}</button>
        </form>
        <div id="importpreview"></div>
      </div>` : ''}
  `;

  // template choice
  for (const card of root.querySelectorAll('.tpl')) {
    const pick = () => {
      tplChoice = card.dataset.tpl;
      render(events);
    };
    card.onclick = pick;
    card.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } };
  }

  document.getElementById('createform').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    if (!tplChoice) { msg(T('tplHint')); return; }
    try {
      const body = { templateId: tplChoice, name: f.name.value.trim(), slug: f.slug.value.trim() };
      if (f.date.value.trim()) body.date = f.date.value.trim();
      const data = await api('/api/admin/events/from-template', { method: 'POST', body });
      selected = data.event.slug;
      f.reset();
      msg(T('created'), true);
      await refresh();
    } catch (err) {
      msg(createErrorText(err));
    }
  };

  document.getElementById('aiform').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const description = f.description.value.trim();
    if (!description) return;
    msg(T('aiThinking'), true);
    try {
      const data = await api('/api/admin/ai/draft-event', { method: 'POST', body: { description } });
      aiDraft = data.draft;
      msg('');
      await refresh();
    } catch (err) {
      msg(aiErrorText(err));
    }
  };

  const draftCreate = document.getElementById('aidraft-create');
  if (draftCreate) {
    draftCreate.onclick = async () => {
      const read = (key) => root.querySelector(`[data-draft="${key}"]`)?.value?.trim() ?? '';
      const name = read('name');
      const slug = read('slug');
      if (!name || !slug) { msg(T('jsonError')); return; }
      try {
        const body = {
          templateId: aiDraft.templateId,
          name,
          slug,
          overrides: {},
        };
        if (read('date')) body.date = read('date');
        if (read('tagline')) body.overrides.tagline = read('tagline');
        if (read('venueName')) body.overrides.venueName = read('venueName');
        const data = await api('/api/admin/events/from-template', { method: 'POST', body });
        aiDraft = null;
        selected = data.event.slug;
        msg(T('created'), true);
        await refresh();
      } catch (err) {
        msg(createErrorText(err));
      }
    };
    document.getElementById('aidraft-discard').onclick = () => { aiDraft = null; refresh(); };
  }

  for (const row of root.querySelectorAll('.eventrow[data-slug]')) {
    const open = async () => { selected = row.dataset.slug; importPreview = null; await refresh(); };
    row.onclick = open;
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
  }

  if (!cur) return;

  document.getElementById('pubtoggle').onclick = async () => {
    try {
      await api(`/api/admin/events/${encodeURIComponent(cur.slug)}/publish`, { method: 'POST', body: { published: cur.status !== 'published' } });
      msg(cur.status === 'published' ? T('statusDraft') : T('statusPublished'), true);
      await refresh();
    } catch (err) {
      msg(`Error: ${err.message}`);
    }
  };

  document.getElementById('importform').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const file = f.file.files[0];
    if (!file) return;
    let config;
    try {
      config = JSON.parse(await file.text());
    } catch {
      msg(T('importBadFile'));
      return;
    }
    if (!config || typeof config !== 'object' || Array.isArray(config) || !config.event?.name) {
      msg(T('importBadFile'));
      return;
    }
    importPreview = { config, fileName: file.name };
    const box = document.getElementById('importpreview');
    box.innerHTML = `
      <div class="card flat">
        <strong>${esc(T('importPreview'))}</strong>
        <p class="small" style="margin:6px 0 0">${esc(config.event.name)}${config.event.date ? ' · ' + esc(config.event.date) : ''}</p>
        <div class="row wrap" style="gap:6px;margin-top:6px">${countBadges(config)}</div>
        <div class="row wrap" style="gap:8px;margin-top:10px">
          <button class="btn primary" id="importconfirm">${esc(T('importConfirm'))}</button>
          <button class="btn ghost" id="importcancel" type="button">${esc(T('importCancel'))}</button>
        </div>
      </div>`;
    document.getElementById('importcancel').onclick = () => {
      importPreview = null;
      box.innerHTML = '';
    };
    document.getElementById('importconfirm').onclick = async () => {
      const fd = new FormData();
      fd.append('file', file);
      const slugOverride = f.slug.value.trim();
      if (slugOverride) fd.append('slug', slugOverride);
      try {
        const res = await fetch('/api/admin/events/import', { method: 'POST', body: fd, credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`${res.status} ${data.error ?? ''}`);
        importPreview = null;
        selected = data.event?.slug ?? selected;
        msg(T('importDone'), true);
        await refresh();
      } catch (err) {
        msg(`Error: ${err.message}`);
      }
    };
  };
}

function createErrorText(err) {
  if (err instanceof ApiError) {
    if (err.body?.error === 'slug_taken') return `${T('jsonError')}: slug`;
    if (err.body?.error === 'invalid_template') return T('aiInvalid');
    return `Error: ${err.message}`;
  }
  return `Error: ${err.message}`;
}

function aiErrorText(err) {
  if (err instanceof ApiError) {
    if (err.status === 503) return T('aiNotConfigured');
    if (err.status === 429) return T('aiLimit');
    if (err.status === 502) return T('aiInvalid');
    if (err.status === 404) return T('aiError');
    return `Error: ${err.message}`;
  }
  return T('aiError');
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
      <div class="card"><h2 style="margin:0">${esc(T('edTitle'))}</h2>
        <p class="muted">${esc(T('adminOnly'))}</p>
        <p class="small">${esc(T('signedInAs'))}: <strong>${esc(user.name || user.email)}</strong> (${esc(user.role)})</p>
        <a class="btn block" href="/">${esc(T('openApp'))}</a></div>`;
    return;
  }

  try {
    try {
      templates = await api('/api/admin/templates');
    } catch {
      templates = [];
    }
    if (templates.length && !tplChoice) tplChoice = templates[0].id;
    const events = await api('/api/admin/events');
    if (events.length && !selected) selected = events[0].slug; // Export/Import visible on load
    window.__events = events;
    await render(events);
  } catch (err) {
    root.innerHTML = `<div class="card"><p class="muted">Error: ${esc(err.message)}</p><a class="btn block" href="/hub.html">${esc(T('backToHub'))}</a></div>`;
  }
}

boot();
