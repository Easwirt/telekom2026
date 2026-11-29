/* Evvy — event lifecycle for organizers (task 19): duplicate, import
   (JSON / CSV / Google-Sheets CSV with dry-run), branding upload, simple
   block-page editor (FAQ/sponsors templates), printable QR sheet, full
   export and "preview as attendee" (new tab with preview ribbon).
   Admin mode; plain ES module over the JSON API, evvy.css only. */

import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { storedLang, applyI18n, translator, t } from './i18n.js';
import { LIFECYCLE_I18N } from './i18n/lifecycle.js';

const L = storedLang();
const T = translator(LIFECYCLE_I18N, L);
const TB = (k) => t(L, k); // base strings from the shared dict (slug, published, …)
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const root = document.getElementById('lifecycle-root');

let events = [];
let slug = null;        // selected event
let pages = [];         // pages of the selected event
let edit = null;        // { slug, title, blocks } page being edited
let branding = null;    // branding of the selected event (from export.json)

function msg(text, ok = false) {
  const el = document.getElementById('lcmsg');
  if (el) {
    el.textContent = text;
    el.style.color = ok ? 'var(--ok)' : 'var(--bad)';
    clearTimeout(msg._t);
    msg._t = setTimeout(() => { el.textContent = ''; }, 5000);
  }
}

// ---------- block editor templates ----------

const FAQ_TEMPLATE = () => [
  { type: 'heading', text: 'FAQ' },
  { type: 'faq', items: [{ q: 'Is there Wi-Fi?', a: 'Yes — network “EVENT”, the password is on your badge.' }] },
];
const SPONSORS_TEMPLATE = () => [
  { type: 'heading', text: 'Sponsors' },
  { type: 'text', text: 'Thank you to our partners for making this event possible.' },
  { type: 'sponsors', items: [{ name: 'Example Corp', tier: 'Gold', url: 'https://example.com', logo: 'https://picsum.photos/seed/logo/200/80' }] },
];

function newBlock(kind) {
  if (kind === 'heading') return { type: 'heading', text: '' };
  if (kind === 'text') return { type: 'text', text: '' };
  if (kind === 'list') return { type: 'list', items: [] };
  if (kind === 'faq') return { type: 'faq', items: [{ q: '', a: '' }] };
  if (kind === 'sponsors') return { type: 'sponsors', items: [{ name: '', tier: '', url: '', logo: '' }] };
  return null;
}

// ---------- rendering ----------

function csvResultHtml(data) {
  const errors = data.errors ?? [];
  const warnings = data.warnings ?? [];
  return `
    <p class="small" style="margin:8px 0 0">
      <span class="badge ${errors.length ? 'warn' : 'ok'}">${esc(T('lcCsvRows'))}: ${data.rows ?? 0}</span>
      <span class="badge ${data.imported ? 'ok' : ''}">${esc(T('lcImported'))}: ${data.imported ?? 0}</span>
      ${data.dry ? '<span class="badge">dry-run</span>' : ''}
    </p>
    ${errors.length
      ? `<table class="lctable"><thead><tr><th>${esc(T('lcLine'))}</th><th>${esc(T('lcErrors'))}</th></tr></thead>
         <tbody>${errors.map((e) => `<tr><td>${e.line}</td><td>${esc(e.message)}</td></tr>`).join('')}</tbody></table>`
      : ''}
    ${warnings.length
      ? `<table class="lctable"><thead><tr><th>${esc(T('lcLine'))}</th><th>⚠</th></tr></thead>
         <tbody>${warnings.map((w) => `<tr><td>${w.line}</td><td>${esc(w.message)}</td></tr>`).join('')}</tbody></table>`
      : (!errors.length ? `<p class="small ok" style="margin:6px 0 0">${esc(T('lcNoErrors'))}</p>` : '')}`;
}

function blockEditorHtml(block, i) {
  const head = `
    <div class="row between">
      <strong class="small">${esc(T('lcBlock' + block.type[0].toUpperCase() + block.type.slice(1)) ?? block.type)}</strong>
      <button class="btn" data-act="rmblock" data-i="${i}">${esc(T('lcRemoveBlock'))}</button>
    </div>`;
  let body = '';
  if (block.type === 'heading' || block.type === 'text') {
    body = block.type === 'heading'
      ? `<input data-edit="text" data-i="${i}" value="${esc(block.text)}" maxlength="200" placeholder="${esc(T('lcBlockHeading'))}">`
      : `<textarea data-edit="text" data-i="${i}" maxlength="2000" placeholder="${esc(T('lcBlockText'))}">${esc(block.text)}</textarea>`;
  } else if (block.type === 'list') {
    body = `<textarea data-edit="items-lines" data-i="${i}" placeholder="a\nb\nc">${esc(block.items.join('\n'))}</textarea>`;
  } else if (block.type === 'faq') {
    body = block.items.map((item, j) => `
      <div class="stack" style="border-left:3px solid var(--line2);padding-left:10px;margin:6px 0">
        <input data-edit="faq-q" data-i="${i}" data-j="${j}" value="${esc(item.q)}" placeholder="${esc(T('lcQuestion'))}">
        <textarea data-edit="faq-a" data-i="${i}" data-j="${j}" placeholder="${esc(T('lcAnswer'))}">${esc(item.a)}</textarea>
      </div>`).join('');
  } else if (block.type === 'sponsors') {
    body = block.items.map((item, j) => `
      <div class="grid2" style="border-left:3px solid var(--line2);padding-left:10px;margin:6px 0">
        <input data-edit="sp-name" data-i="${i}" data-j="${j}" value="${esc(item.name)}" placeholder="${esc(T('lcSponsorName'))}">
        <input data-edit="sp-tier" data-i="${i}" data-j="${j}" value="${esc(item.tier)}" placeholder="${esc(T('lcSponsorTier'))}">
        <input data-edit="sp-url" data-i="${i}" data-j="${j}" value="${esc(item.url)}" placeholder="${esc(T('lcSponsorUrl'))}">
        <input data-edit="sp-logo" data-i="${i}" data-j="${j}" value="${esc(item.logo)}" placeholder="${esc(T('lcSponsorLogo'))}">
      </div>`).join('');
  }
  return `<div class="card" style="padding:12px">${head}${body}</div>`;
}

function sectionHtml() {
  const s = slug;
  return `
    <div id="lcmsg" class="small" role="status" style="min-height:18px"></div>

    <div class="card">
      <strong>${esc(T('lcDuplicate'))}</strong>
      <p class="muted small" style="margin:4px 0">${esc(T('lcDupHint'))}</p>
      <form id="dupform" class="stack">
        <input name="slug" placeholder="${esc(TB('slug'))} (copy-2)" required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxlength="80" autocomplete="off">
        <input name="name" placeholder="${esc(TB('name'))}" maxlength="200" autocomplete="off">
        <button class="btn primary" type="submit">${esc(T('lcDuplicate'))}</button>
      </form>
    </div>

    <div class="card">
      <strong>${esc(T('lcImport'))}</strong>
      <form id="jsonform" class="stack">
        <label class="small">${esc(T('lcImportJson'))}</label>
        <p class="muted small" style="margin:0">${esc(T('lcImportJsonHint'))}</p>
        <input type="file" name="file" accept=".json,application/json" required>
        <input name="slug" placeholder="${esc(TB('slug'))} (optional)" pattern="[a-z0-9]+(-[a-z0-9]+)*" maxlength="80" autocomplete="off">
        <button class="btn primary" type="submit">${esc(T('lcImportJson'))}</button>
      </form>
      <hr class="rule">
      <form id="csvform" class="stack">
        <label class="small">${esc(T('lcImportCsv'))}</label>
        <p class="muted small" style="margin:0">${esc(T('lcImportCsvHint'))}</p>
        <input type="file" name="file" accept=".csv,text/csv" required>
        <label class="row" style="gap:8px"><input type="checkbox" name="dry" checked> ${esc(T('lcDryRun'))}</label>
        <button class="btn primary" type="submit">${esc(T('lcImportCsv'))}</button>
      </form>
      <div id="csvresult" class="small"></div>
      <hr class="rule">
      <form id="sheetform" class="stack">
        <label class="small">${esc(T('lcSheet'))}</label>
        <p class="muted small" style="margin:0">${esc(T('lcSheetMock'))}</p>
        <input type="url" name="url" placeholder="${esc(T('lcSheetUrl'))}" required>
        <label class="row" style="gap:8px"><input type="checkbox" name="dry" checked> ${esc(T('lcDryRun'))}</label>
        <button class="btn primary" type="submit">${esc(T('lcSheet'))}</button>
      </form>
      <div id="sheetresult" class="small"></div>
    </div>

    <div class="card">
      <strong>${esc(T('lcBranding'))}</strong>
      <p class="muted small" style="margin:4px 0">${esc(T('lcBrandingHint'))}</p>
      <form id="brandform" class="stack">
        <label class="small">${esc(T('lcLogo'))}</label>
        <input type="file" name="logo" accept=".png,.jpg,.jpeg,.webp,.svg,image/png,image/jpeg,image/webp,image/svg+xml">
        <label class="small">${esc(T('lcHero'))}</label>
        <input type="file" name="hero" accept=".png,.jpg,.jpeg,.webp,.svg,image/png,image/jpeg,image/webp,image/svg+xml">
        <label class="row" style="gap:8px">${esc(T('lcAccent'))} <input type="color" name="accent" value="${esc(branding?.accent ?? '#E20074')}" style="min-height:44px;width:64px;padding:4px"></label>
        <button class="btn primary" type="submit">${esc(T('lcApplyBranding'))}</button>
      </form>
      ${branding ? `<p class="small" style="margin:8px 0 0">
        ${branding.logo ? `<img src="${esc(branding.logo)}" alt="logo" style="height:32px;border-radius:6px;background:#fff;padding:2px"> ` : ''}
        ${branding.hero ? `<img src="${esc(branding.hero)}" alt="hero" style="height:32px;border-radius:6px;background:#fff;padding:2px"> ` : ''}
        ${branding.accent ? `<span class="tag" style="background:${esc(branding.accent)};color:#fff">${esc(branding.accent)}</span>` : ''}
      </p>` : ''}
    </div>

    <div class="card">
      <strong>${esc(T('lcPages'))}</strong>
      <p class="muted small" style="margin:4px 0">${esc(T('lcPagesHint'))}</p>
      <div class="row wrap" style="gap:8px">
        <button class="btn" data-act="tpl" data-v="faq">${esc(T('lcNewFaq'))}</button>
        <button class="btn" data-act="tpl" data-v="sponsors">${esc(T('lcNewSponsors'))}</button>
      </div>
      <div class="stack" style="margin-top:8px">
        ${pages.map((p) => `<div class="row between" style="gap:8px">
          <span><strong>${esc(p.title)}</strong> <span class="muted small">/${esc(p.slug)} · ${p.blocks.length} blocks</span></span>
          <span class="row" style="gap:6px">
            <button class="btn" data-act="editpage" data-v="${esc(p.slug)}">${esc(T('lcEdit'))}</button>
            <button class="btn" data-act="delpage" data-v="${esc(p.slug)}">${esc(T('lcDelete'))}</button>
          </span></div>`).join('') || `<p class="muted small">—</p>`}
      </div>
      ${edit ? `
        <hr class="rule">
        <form id="pageform" class="stack">
          <label class="small">${esc(T('lcPageTitle'))} <code>/${esc(edit.slug)}</code></label>
          <input data-edit="title" value="${esc(edit.title)}" maxlength="200" required>
          <div class="stack">${edit.blocks.map(blockEditorHtml).join('')}</div>
          <div class="row wrap" style="gap:8px">
            <select data-edit="newblock" aria-label="${esc(T('lcAddBlock'))}" style="max-width:220px">
              <option value="">+ ${esc(T('lcAddBlock'))}</option>
              <option value="heading">${esc(T('lcBlockHeading'))}</option>
              <option value="text">${esc(T('lcBlockText'))}</option>
              <option value="list">${esc(T('lcBlockList'))}</option>
              <option value="faq">${esc(T('lcBlockFaq'))}</option>
              <option value="sponsors">${esc(T('lcBlockSponsors'))}</option>
            </select>
          </div>
          <div class="row" style="gap:8px">
            <button class="btn primary" type="submit">${esc(T('lcSave'))}</button>
            <button class="btn" type="button" data-act="cancelpage">${esc(T('lcCancel'))}</button>
          </div>
        </form>` : ''}
    </div>

    <div class="card">
      <strong>${esc(T('lcQr'))}</strong>
      <p class="muted small" style="margin:4px 0">${esc(T('lcQrHint'))}</p>
      <a class="btn primary block" href="/api/admin/events/${encodeURIComponent(s)}/qr-sheet.html" target="_blank" rel="noopener">${esc(T('lcQrSheet'))} ↗</a>
      <p class="muted small" style="margin:8px 0 0"><code>/api/events/${esc(s)}/qr.png</code> · <code>?target=room&room=&lt;id&gt;</code></p>
    </div>

    <div class="card">
      <strong>${esc(T('lcExport'))}</strong>
      <p class="muted small" style="margin:4px 0">${esc(T('lcExportHint'))}</p>
      <div class="row wrap" style="gap:8px">
        <a class="btn primary" href="/api/admin/events/${encodeURIComponent(s)}/export.json" download="export-${esc(s)}.json">${esc(T('lcExport'))}</a>
        <button class="btn" data-act="preview" title="${esc(T('lcPreviewHint'))}">${esc(T('lcPreview'))} ↗</button>
      </div>
    </div>`;
}

function render() {
  const selected = events.find((e) => e.slug === slug);
  root.innerHTML = `
    <h2 style="margin:0">${esc(T('lcTitle'))}</h2>
    <p class="muted">${esc(T('lcHint'))}</p>
    <div class="card">
      <label class="small" for="evpick">${esc(T('lcPick'))}</label>
      <select id="evpick">
        ${events.map((e) => `<option value="${esc(e.slug)}" ${e.slug === slug ? 'selected' : ''}>${esc(e.name)} (${esc(e.slug)}) · ${e.status === 'published' ? TB('published') : TB('draft')}</option>`).join('')}
      </select>
    </div>
    ${selected ? `<div class="row between" style="margin:8px 0"><span class="badge ${selected.status === 'published' ? 'ok' : ''}">${esc(selected.status === 'published' ? TB('published') : TB('draft'))}</span></div>${sectionHtml()}`
      : `<p class="muted">${esc(T('lcNone'))}</p>`}
  `;

  const picker = document.getElementById('evpick');
  if (picker) picker.onchange = async () => { slug = picker.value || null; edit = null; await loadEventState(); render(); };
  if (!selected) return;
  wire();
}

// ---------- event handlers ----------

async function loadEventState() {
  pages = [];
  branding = null;
  edit = null;
  if (!slug) return;
  try {
    const exp = await api(`/api/admin/events/${encodeURIComponent(slug)}/export.json`);
    pages = exp.pages ?? [];
    branding = exp.branding ?? null;
  } catch {
    try { pages = await api(`/api/admin/events/${encodeURIComponent(slug)}/pages`); } catch { /* keep empty */ }
  }
}

function readEditInputs(container) {
  if (!edit) return;
  for (const el of container.querySelectorAll('[data-edit]')) {
    const i = Number(el.dataset.i);
    const j = el.dataset.j !== undefined ? Number(el.dataset.j) : undefined;
    const kind = el.dataset.edit;
    if (kind === 'title') edit.title = el.value;
    else if (kind === 'text') edit.blocks[i].text = el.value;
    else if (kind === 'items-lines') edit.blocks[i].items = el.value.split('\n').map((s) => s.trim()).filter(Boolean);
    else if (kind === 'faq-q') edit.blocks[i].items[j].q = el.value;
    else if (kind === 'faq-a') edit.blocks[i].items[j].a = el.value;
    else if (kind === 'sp-name') edit.blocks[i].items[j].name = el.value;
    else if (kind === 'sp-tier') edit.blocks[i].items[j].tier = el.value;
    else if (kind === 'sp-url') edit.blocks[i].items[j].url = el.value;
    else if (kind === 'sp-logo') edit.blocks[i].items[j].logo = el.value;
  }
}

function wire() {
  const s = () => encodeURIComponent(slug);

  document.getElementById('dupform')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const body = { slug: f.slug.value.trim() };
      if (f.name.value.trim()) body.name = f.name.value.trim();
      await api(`/api/admin/events/${s()}/duplicate`, { method: 'POST', body });
      msg(T('lcDupDone'), true);
      events = await api('/api/admin/events');
      slug = body.slug;
      await loadEventState();
      render();
    } catch (err) {
      msg(err instanceof ApiError && err.status === 409 ? '409 — slug' : `Error: ${err.message}`);
    }
  });

  document.getElementById('jsonform')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData();
    fd.append('file', f.file.files[0]);
    if (f.slug.value.trim()) fd.append('slug', f.slug.value.trim());
    try {
      const res = await fetch('/api/admin/events/import', { method: 'POST', body: fd, credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`${res.status} ${data.error ?? ''}`);
      msg(`${T('lcImportDone')} ${data.event?.slug ?? ''}`, true);
      events = await api('/api/admin/events');
      slug = data.event?.slug ?? slug;
      await loadEventState();
      render();
    } catch (err) {
      msg(`Error: ${err.message}`);
    }
  });

  const showResult = async (form, resultEl, path) => {
    const fd = new FormData();
    fd.append('file', form.file.files[0]);
    const dry = form.dry.checked ? '?dry=1' : '';
    try {
      const res = await fetch(`${path}${dry}`, { method: 'POST', body: fd, credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`${res.status} ${data.error ?? ''}${data.message ? ': ' + data.message : ''}`);
      document.getElementById(resultEl).innerHTML = csvResultHtml(data);
      msg(T('lcImportDone'), true);
      if (!form.dry.checked) await loadEventState();
    } catch (err) {
      document.getElementById(resultEl).innerHTML = '';
      msg(`Error: ${err.message}`);
    }
  };

  document.getElementById('csvform')?.addEventListener('submit', (e) => {
    e.preventDefault();
    showResult(e.target, 'csvresult', `/api/admin/events/${s()}/import/csv`);
  });

  document.getElementById('sheetform')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const data = await api(`/api/admin/events/${s()}/import/sheet`, {
        method: 'POST',
        body: { url: f.url.value.trim() },
      });
      document.getElementById('sheetresult').innerHTML = csvResultHtml({ ...data, dry: f.dry.checked });
      msg(T('lcImportDone'), true);
      if (!f.dry.checked) await loadEventState();
    } catch (err) {
      msg(`Error: ${err.message}`);
    }
  });

  document.getElementById('brandform')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData();
    if (f.logo.files[0]) fd.append('logo', f.logo.files[0]);
    if (f.hero.files[0]) fd.append('hero', f.hero.files[0]);
    if (f.accent.value) fd.append('accent', f.accent.value);
    if (!f.logo.files[0] && !f.hero.files[0] && !f.accent.value) return;
    try {
      const res = await fetch(`/api/admin/events/${s()}/branding`, { method: 'POST', body: fd, credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`${res.status} ${data.error ?? ''}`);
      branding = data.branding ?? branding;
      msg(T('lcBrandingDone'), true);
      render();
    } catch (err) {
      msg(`Error: ${err.message}`);
    }
  });

  document.getElementById('pageform')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    readEditInputs(e.target);
    try {
      await api(`/api/admin/events/${s()}/pages/${encodeURIComponent(edit.slug)}`, {
        method: 'PUT',
        body: { title: edit.title, blocks: edit.blocks },
      });
      msg(T('lcPageSaved'), true);
      pages = await api(`/api/admin/events/${s()}/pages`);
      render();
    } catch (err) {
      msg(`Error: ${err.message}`);
    }
  });

  root.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const v = el.dataset.v;
    if (act === 'preview') {
      window.open(`/?e=${encodeURIComponent(slug)}&preview=1`, '_blank', 'noopener');
    } else if (act === 'tpl') {
      const base = v === 'faq' ? 'faq' : 'sponsors';
      const exists = pages.some((p) => p.slug === base);
      edit = {
        slug: exists ? `${base}-${Date.now().toString(36)}` : base,
        title: v === 'faq' ? 'FAQ' : 'Sponsors',
        blocks: v === 'faq' ? FAQ_TEMPLATE() : SPONSORS_TEMPLATE(),
      };
      render();
    } else if (act === 'editpage') {
      const p = pages.find((x) => x.slug === v);
      if (p) { edit = { slug: p.slug, title: p.title, blocks: JSON.parse(JSON.stringify(p.blocks)) }; render(); }
    } else if (act === 'delpage') {
      try {
        await api(`/api/admin/events/${s()}/pages/${encodeURIComponent(v)}`, { method: 'DELETE' });
        if (edit?.slug === v) edit = null;
        pages = pages.filter((p) => p.slug !== v);
        msg(T('lcPageDeleted'), true);
        render();
      } catch (err) {
        msg(`Error: ${err.message}`);
      }
    } else if (act === 'cancelpage') {
      edit = null;
      render();
    } else if (act === 'rmblock') {
      edit?.blocks.splice(Number(el.dataset.i), 1);
      render();
    }
  });

  root.addEventListener('change', (e) => {
    if (e.target.dataset?.edit === 'newblock') {
      const kind = e.target.value;
      e.target.value = '';
      if (kind && edit) {
        readEditInputs(root);
        edit.blocks.push(newBlock(kind));
        render();
      }
    }
  });

  root.addEventListener('input', (e) => {
    if (e.target.dataset?.edit && edit && e.target.dataset.edit !== 'newblock') {
      readEditInputs(root); // keep state on every keystroke so re-renders keep data
    }
  });
}

// ---------- boot ----------

async function boot() {
  applyI18n(L);
  let user = null;
  try { user = await getSession(); } catch { /* logged out */ }

  if (!user) {
    root.innerHTML = `
      <div class="card login">
        <h2 style="margin:0">${esc(T('lcTitle'))}</h2>
        <p class="muted">${esc(TB('adminOnly'))}</p>
        <form id="lclogin" class="login-form">
          <input type="email" name="email" placeholder="${esc(TB('email'))}" autocomplete="email" inputmode="email" required>
          <button class="btn primary block" type="submit">${esc(TB('signIn'))}</button>
        </form>
        <div id="lcmsg" class="small" role="status" style="min-height:18px"></div>
        <button id="lcdev" class="btn block" hidden>🛠 ${esc(TB('devLogin'))}</button>
        <a class="btn block" href="/admin.html">${esc(TB('admin'))}</a>
      </div>`;
    const form = document.getElementById('lclogin');
    form.onsubmit = async (e) => {
      e.preventDefault();
      const m = document.getElementById('lcmsg');
      if (!isEmail(form.email.value)) { m.textContent = TB('loginError'); return; }
      try {
        await api('/api/auth/request', { method: 'POST', body: { email: form.email.value.trim() } });
        m.textContent = TB('checkEmail');
      } catch { m.textContent = TB('loginError'); }
    };
    if (await devLoginAvailable()) {
      const btn = document.getElementById('lcdev');
      btn.hidden = false;
      btn.onclick = async () => {
        try {
          await devLogin(isEmail(form.email.value) ? form.email.value.trim() : 'admin@example.com');
          location.reload();
        } catch { msg('Dev login failed'); }
      };
    }
    return;
  }

  if (user.role !== 'admin') {
    root.innerHTML = `
      <div class="card"><h2 style="margin:0">${esc(T('lcTitle'))}</h2>
        <p class="muted">${esc(TB('adminOnly'))}</p>
        <p class="small">${esc(TB('signedInAs'))}: <strong>${esc(user.name || user.email)}</strong> (${esc(user.role)})</p>
        <a class="btn block" href="/">${esc(TB('openApp'))}</a></div>`;
    return;
  }

  try {
    events = await api('/api/admin/events');
    if (events.length && !slug) slug = events[0].slug;
    await loadEventState();
    render();
  } catch (err) {
    root.innerHTML = `<div class="card"><p class="muted">Error: ${esc(err.message)}</p><a class="btn block" href="/hub.html">${esc(TB('backToHub'))}</a></div>`;
  }
}

boot();
