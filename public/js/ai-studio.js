/* Evvy AI organizer studio (task 21): deterministic checks panel plus
   per-item "Generate -> Review/edit -> Apply" flows. Drafts are shown for
   review and only POST /apply writes to the event — the review step is part
   of the API shape. All strings EN/SK/DE via /js/i18n/ai.js (one import). */

import { api } from './api.js';
import { getSession } from './auth.js';
import { storedLang, translator } from './i18n.js';
import { AI_I18N, CHECK_LABELS } from './i18n/ai.js';

const state = {
  lang: storedLang(),
  me: null,
  events: [],
  slug: null,
  sessions: [],
  checks: [],
};

const t = translator(AI_I18N, storedLang());
const cl = (code) => CHECK_LABELS[storedLang()]?.[code] ?? CHECK_LABELS.en[code] ?? code;
const $ = (sel) => document.querySelector(sel);
const $root = document.getElementById('studio-root');

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function msg(text, ok = false) {
  const box = $('#studio-msg');
  if (!box) return;
  box.textContent = text;
  box.style.color = ok ? 'var(--ok)' : 'var(--bad)';
  clearTimeout(msg._t);
  msg._t = setTimeout(() => { box.textContent = ''; }, 6000);
}

function isLlmError(err) {
  return err?.status === 503 || err?.status === 429 || err?.code === 'llm_unavailable';
}

function fail(err) {
  if (err?.status === 429) return msg(t('limitReached'));
  if (err?.status === 503) return msg(t('llmUnavailable'));
  msg(t('aiError'));
}

function toast(text) {
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = text;
  document.body.append(node);
  setTimeout(() => node.remove(), 3500);
}

// ---- data -------------------------------------------------------------------

async function loadEvents() {
  try {
    state.events = await api('/api/admin/events');
  } catch {
    // staff accounts cannot list drafts — published events are enough here
    state.events = await api('/api/events');
  }
  const wanted = new URLSearchParams(location.search).get('event');
  state.slug = state.events.find((e) => e.slug === wanted)?.slug ?? state.events[0]?.slug ?? null;
}

async function loadSessions() {
  state.sessions = [];
  if (!state.slug) return;
  try {
    state.sessions = await api(`/api/admin/events/${encodeURIComponent(state.slug)}/sessions`);
  } catch {
    try {
      const cfg = await api(`/api/events/${encodeURIComponent(state.slug)}/config`);
      state.sessions = cfg?.sessions ?? [];
    } catch { /* leave empty */ }
  }
}

async function runChecks() {
  const list = $('#checks-list');
  if (!list || !state.slug) return;
  list.innerHTML = `<p class="muted">${esc(t('checking'))}</p>`;
  try {
    const { issues } = await api(`/api/admin/ai/check/${encodeURIComponent(state.slug)}`);
    state.checks = issues;
    renderChecks();
  } catch (err) {
    list.innerHTML = `<p class="muted">${esc(t('aiError'))}</p>`;
  }
}

function renderChecks() {
  const list = $('#checks-list');
  if (!list) return;
  if (!state.checks.length) {
    list.innerHTML = `<div class="card ok"><strong>${esc(t('noIssues'))}</strong></div>`;
    return;
  }
  const rows = state.checks
    .map(
      (i) => `
      <div class="item notif">
        <div class="row between wrap">
          <span class="tag ${i.severity === 'warn' ? 'warn' : ''}">${esc(i.severity === 'warn' ? t('sevWarn') : t('sevInfo'))}</span>
          <span class="tag">${esc(cl(i.code))}</span>
        </div>
        <span class="small">${esc(i.message)}</span>
      </div>`
    )
    .join('');
  list.innerHTML = `
    <p class="muted">${esc(String(state.checks.length))} ${esc(t('issuesFound'))}</p>
    ${rows}`;
}

// ---- draft cards -------------------------------------------------------------
// One generic pattern: generate -> show editable draft -> apply / discard.

function draftBox(id, { label, value, rows = 4, mono = false }) {
  return `
    <div class="field" id="${id}" hidden>
      <label class="frow-label">${esc(t('draftBadge'))}</label>
      <label class="small muted">${esc(label)}</label>
      <textarea class="${mono ? '' : 'note'}" id="${id}-input" rows="${rows}">${esc(value ?? '')}</textarea>
      <p class="small muted">${esc(t('reviewHint'))}</p>
      <div class="row wrap">
        <button class="btn primary" id="${id}-apply" type="button">${esc(t('apply'))}</button>
        <button class="btn ghost" id="${id}-discard" type="button">${esc(t('discard'))}</button>
      </div>
    </div>`;
}

function busy(btn, on) {
  if (!btn) return;
  btn.disabled = on;
  if (on) { btn.dataset.label = btn.textContent; btn.textContent = t('generating'); }
  else if (btn.dataset.label) btn.textContent = btn.dataset.label;
}

function wireDraft(boxId, applyFn, onDiscard) {
  const old = $(`#${boxId}`);
  if (!old) return;
  // Rebuild the box on every generation: fresh listeners, no stale closures
  // from a previous draft.
  const box = old.cloneNode(true);
  old.replaceWith(box);
  box.hidden = false;
  $(`#${boxId}-apply`)?.addEventListener('click', async () => {
    const btn = $(`#${boxId}-apply`);
    btn.disabled = true;
    try {
      const value = $(`#${boxId}-input`).value;
      await applyFn(value);
      box.hidden = true;
      toast(t('applied'));
    } catch (err) {
      fail(err);
    } finally {
      btn.disabled = false;
    }
  });
  $(`#${boxId}-discard`)?.addEventListener('click', () => {
    box.hidden = true;
    onDiscard?.();
  });
  box.hidden = false;
}

// ---- render ------------------------------------------------------------------

function render() {
  const lang = state.lang;
  const events = state.events
    .map((e) => `<option value="${esc(e.slug)}"${e.slug === state.slug ? ' selected' : ''}>${esc(e.name || e.slug)}</option>`)
    .join('');
  const sessions = state.sessions
    .map((s) => `<option value="${esc(s.id)}">${esc(s.title || s.id)}${s.start ? ` · ${esc(s.start)}` : ''}</option>`)
    .join('');

  $root.innerHTML = `
    <h2 style="margin:0">${esc(t('studioTitle'))}</h2>
    <p class="muted">${esc(t('studioHint'))}</p>
    <div id="studio-msg" class="small" role="status" style="min-height:18px"></div>

    <div class="card filters">
      <div class="frow">
        <label class="frow-label" for="pick-event">${esc(t('pickEvent'))}</label>
        <select id="pick-event">${events || '<option value="">—</option>'}</select>
      </div>
    </div>

    <section class="card">
      <strong>${esc(t('checksTitle'))}</strong>
      <p class="muted small">${esc(t('checksHint'))}</p>
      <button class="btn" id="recheck" type="button">${esc(t('recheck'))}</button>
      <div id="checks-list" class="stack"><p class="muted">${esc(t('checking'))}</p></div>
    </section>

    <section class="card">
      <strong>${esc(t('describeTitle'))}</strong>
      <div class="frow">
        <label class="frow-label" for="desc-session">${esc(t('describePick'))}</label>
        <select id="desc-session">${sessions}</select>
      </div>
      <button class="btn primary block" id="desc-gen" type="button" ${state.sessions.length ? '' : 'disabled'}>${esc(t('describeBtn'))}</button>
      ${draftBox('desc-draft', { label: t('descLabel'), rows: 5 })}
    </section>

    <section class="card">
      <strong>${esc(t('translateTitle'))}</strong>
      <div class="frow">
        <label class="frow-label" for="tr-target">${esc(t('translateTarget'))}</label>
        <select id="tr-target">
          <option value="sk">SK</option><option value="de">DE</option><option value="en">EN</option>
        </select>
      </div>
      <div class="frow">
        <label class="frow-label" for="tr-scope">${esc(t('translateScope'))}</label>
        <select id="tr-scope">
          <option value="all">${esc(t('translateAll'))}</option>
          ${sessions}
        </select>
      </div>
      <button class="btn primary block" id="tr-gen" type="button">${esc(t('translateBtn'))}</button>
      ${draftBox('tr-draft', { label: t('itemsLabel'), rows: 8 })}
    </section>

    <section class="card">
      <strong>${esc(t('announceTitle'))}</strong>
      <div class="frow">
        <label class="frow-label" for="ann-topic">${esc(t('announceTopic'))}</label>
        <input id="ann-topic" maxlength="200" autocomplete="off">
      </div>
      <div class="frow">
        <label class="frow-label" for="ann-audience">${esc(t('announceAudience'))}</label>
        <select id="ann-audience">
          <option value="all">all</option><option value="staff">staff</option><option value="speakers">speakers</option>
          <option value="registered">registered</option><option value="checked_in">checked-in</option>
        </select>
      </div>
      <button class="btn primary block" id="ann-gen" type="button">${esc(t('announceBtn'))}</button>
      ${draftBox('ann-draft', { label: t('titleLabel'), rows: 5 })}
    </section>

    <section class="card">
      <strong>${esc(t('faqTitle'))}</strong>
      <button class="btn primary block" id="faq-gen" type="button">${esc(t('faqBtn'))}</button>
      ${draftBox('faq-draft', { label: t('itemsLabel'), rows: 8 })}
    </section>

    <section class="card">
      <strong>${esc(t('quizTitle'))}</strong>
      <p class="small muted">${esc(t('quizMockNote'))} <span class="tag">${esc(t('mockNote'))}</span></p>
      <div class="frow">
        <label class="frow-label" for="quiz-text">${esc(t('quizText'))}</label>
        <textarea class="note" id="quiz-text" rows="4" maxlength="8000"></textarea>
      </div>
      <div class="frow">
        <label class="frow-label" for="quiz-count">${esc(t('quizCount'))}</label>
        <input id="quiz-count" type="number" min="1" max="10" value="5" inputmode="numeric">
      </div>
      <button class="btn primary block" id="quiz-gen" type="button">${esc(t('quizBtn'))}</button>
      ${draftBox('quiz-draft', { label: t('questionsLabel'), rows: 10, mono: true })}
    </section>`;

  $('#pick-event')?.addEventListener('change', async () => {
    state.slug = $('#pick-event').value;
    history.replaceState(null, '', `?event=${encodeURIComponent(state.slug)}`);
    await loadSessions();
    render();
    runChecks();
  });
  $('#recheck')?.addEventListener('click', runChecks);

  // describe
  $('#desc-gen')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    busy(btn, true);
    try {
      const { draft } = await api('/api/admin/ai/describe', {
        method: 'POST',
        body: { eventSlug: state.slug, sessionId: $('#desc-session').value },
      });
      wireDraft('desc-draft', async (value) => {
        await api('/api/admin/ai/apply', {
          method: 'POST',
          body: { eventSlug: state.slug, kind: 'desc', draft: { ...draft, desc: value } },
        });
        msg(t('appliedDesc'), true);
        runChecks();
      });
      $('#desc-draft-input').value = draft.desc;
    } catch (err) {
      fail(err);
    } finally {
      busy(btn, false);
    }
  });

  // translate
  $('#tr-gen')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    busy(btn, true);
    try {
      const scope = $('#tr-scope').value;
      const body = { eventSlug: state.slug, target: $('#tr-target').value };
      if (scope !== 'all') body.sessionIds = [scope];
      const { draft } = await api('/api/admin/ai/translate', { method: 'POST', body });
      wireDraft('tr-draft', async (value) => {
        const items = JSON.parse(value);
        await api('/api/admin/ai/apply', {
          method: 'POST',
          body: { eventSlug: state.slug, kind: 'translate', draft: { ...draft, items } },
        });
        msg(t('appliedTranslate'), true);
        runChecks();
      }, () => {});
      $('#tr-draft-input').value = JSON.stringify(draft.items, null, 2);
    } catch (err) {
      if (isLlmError(err)) fail(err); else msg(t('aiError'));
    } finally {
      busy(btn, false);
    }
  });

  // announcement
  $('#ann-gen')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const topic = $('#ann-topic').value.trim();
    if (!topic) return;
    busy(btn, true);
    try {
      const { draft } = await api('/api/admin/ai/announcement', {
        method: 'POST',
        body: { eventSlug: state.slug, topic, audience: $('#ann-audience').value },
      });
      wireDraft('ann-draft', async (value) => {
        const [title, ...rest] = String(value).split('\n');
        await api('/api/admin/ai/apply', {
          method: 'POST',
          body: {
            eventSlug: state.slug,
            kind: 'announcement',
            draft: { ...draft, title: title.trim() || draft.title, text: rest.join('\n').trim() || draft.text },
          },
        });
        msg(t('appliedAnnouncement'), true);
      });
      $('#ann-draft-input').value = `${draft.title}\n${draft.text}`;
    } catch (err) {
      fail(err);
    } finally {
      busy(btn, false);
    }
  });

  // faq
  $('#faq-gen')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    busy(btn, true);
    try {
      const { draft } = await api('/api/admin/ai/faq', { method: 'POST', body: { eventSlug: state.slug } });
      wireDraft('faq-draft', async (value) => {
        const items = JSON.parse(value);
        await api('/api/admin/ai/apply', {
          method: 'POST',
          body: { eventSlug: state.slug, kind: 'faq', draft: { items } },
        });
        msg(t('appliedFaq'), true);
      });
      $('#faq-draft-input').value = JSON.stringify(draft.items, null, 2);
    } catch (err) {
      fail(err);
    } finally {
      busy(btn, false);
    }
  });

  // quiz from material
  $('#quiz-gen')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const text = $('#quiz-text').value.trim();
    if (!text) return;
    busy(btn, true);
    try {
      const { draft } = await api('/api/admin/ai/quiz-from-material', {
        method: 'POST',
        body: { eventSlug: state.slug, text, count: Number($('#quiz-count').value) || 5 },
      });
      wireDraft('quiz-draft', async (value) => {
        const parsed = JSON.parse(value);
        await api('/api/admin/ai/apply', {
          method: 'POST',
          body: { eventSlug: state.slug, kind: 'quiz', draft: { ...draft, questions: parsed.questions ?? parsed } },
        });
        msg(t('appliedQuiz'), true);
      });
      $('#quiz-draft-input').value = JSON.stringify(draft.questions, null, 2);
    } catch (err) {
      if (err?.code === 'material_unavailable' || err?.body?.error === 'material_unavailable') msg(`${t('mockNote')}: material unavailable`);
      else fail(err);
    } finally {
      busy(btn, false);
    }
  });

  renderChecks();
}

// ---- boot --------------------------------------------------------------------

async function boot() {
  state.me = await getSession();
  if (!state.me || (state.me.role !== 'admin' && state.me.role !== 'staff')) {
    $root.innerHTML = `
      <div class="card login">
        <h2 style="margin:0">${esc(t('studioTitle'))}</h2>
        <p class="muted">${esc(t('adminOnly'))}</p>
        <a class="btn primary block" href="/admin.html">Sign in</a>
      </div>`;
    return;
  }
  await loadEvents();
  if (!state.slug) {
    $root.innerHTML = `<div class="card"><p class="muted">No event available yet.</p></div>`;
    return;
  }
  await loadSessions();
  render();
  runChecks();
}

boot();
