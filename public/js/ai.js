// Evvy AI (task 08): one ES module for three static pages, chosen by
// <body data-page>: "assistant" (attendee chat), "ai-admin" (draft config,
// AI quiz, AI page) and "block-page" (renders a stored page). All AI calls
// go through the server API — the LLM key stays on the server.
// Task 21 (assistant v2): answers may carry validated deep links (rendered as
// buttons) and sources (chips); loading and daily-limit messages are localized
// via /js/i18n/ai.js.
import { AI_I18N } from './i18n/ai.js';
import { translator } from './i18n.js';

const I18N = {
  en: {
    assistantTitle: 'Event assistant',
    assistantHint: 'Ask anything about the event.',
    askPlaceholder: 'Type your question…',
    send: 'Send',
    thinking: 'Thinking…',
    signInTitle: 'Sign in required',
    signInBody: 'Sign in to ask the event assistant.',
    openHub: 'Open Evvy hub',
    aiAdminTitle: 'AI tools',
    aiAdminHint: 'Draft an event config, generate quiz questions, build a page.',
    adminOnly: 'Admins only — sign in with an admin account.',
    event: 'Event',
    draftTitle: 'Describe your event',
    draftPlaceholder: 'e.g. One-day Slovak AI meetup, 2 rooms, 4 talks',
    draftBtn: 'Draft config',
    draftResult: 'Draft config (not saved)',
    applyDraft: 'Apply to event',
    applied: 'Applied ✓',
    quizTitle: 'AI quiz questions',
    topic: 'Topic',
    count: 'Questions',
    quizBtn: 'Generate quiz',
    quizCreated: 'Quiz created ✓',
    openPlay: 'Open quiz screen',
    pageTitle: 'AI page builder',
    pagePlaceholder: 'e.g. Venue info page',
    pageBtn: 'Generate page',
    pageCreated: 'Page created ✓',
    openPage: 'Open page',
    aiError: 'AI request failed. Try again.',
    notFound: 'Page not found.',
    noEvent: 'No event available yet.',
  },
  sk: {
    assistantTitle: 'Asistent podujatia',
    assistantHint: 'Opýtajte sa čokoľvek o podujatí.',
    askPlaceholder: 'Napíšte svoju otázku…',
    send: 'Odoslať',
    thinking: 'Premýšľam…',
    signInTitle: 'Vyžaduje sa prihlásenie',
    signInBody: 'Prihláste sa a opýtajte sa asistenta podujatia.',
    openHub: 'Otvoriť Evvy hub',
    aiAdminTitle: 'AI nástroje',
    aiAdminHint: 'Návrh konfigurácie podujatia, generovanie kvízu, tvorba stránky.',
    adminOnly: 'Len pre administrátorov — prihláste sa admin účtom.',
    event: 'Podujatie',
    draftTitle: 'Opíšte svoje podujatie',
    draftPlaceholder: 'napr. Jednodňové slovenské AI meetup, 2 miestnosti, 4 prednášky',
    draftBtn: 'Vygenerovať konfiguráciu',
    draftResult: 'Návrh konfigurácie (nie je uložený)',
    applyDraft: 'Použiť na podujatie',
    applied: 'Použité ✓',
    quizTitle: 'AI kvízové otázky',
    topic: 'Téma',
    count: 'Počet otázok',
    quizBtn: 'Vygenerovať kvíz',
    quizCreated: 'Kvíz vytvorený ✓',
    openPlay: 'Otvoriť kvízovú obrazovku',
    pageTitle: 'AI tvorba stránok',
    pagePlaceholder: 'napr. Stránka s informáciami o mieste',
    pageBtn: 'Vygenerovať stránku',
    pageCreated: 'Stránka vytvorená ✓',
    openPage: 'Otvoriť stránku',
    aiError: 'AI požiadavka zlyhala. Skúste to znova.',
    notFound: 'Stránka nebola nájdená.',
    noEvent: 'Zatiaľ nie je dostupné žiadne podujatie.',
  },
  de: {
    assistantTitle: 'Event-Assistent',
    assistantHint: 'Fragen Sie alles zum Event.',
    askPlaceholder: 'Ihre Frage eingeben…',
    send: 'Senden',
    thinking: 'Denke nach…',
    signInTitle: 'Anmeldung erforderlich',
    signInBody: 'Melden Sie sich an, um den Event-Assistenten zu nutzen.',
    openHub: 'Evvy-Hub öffnen',
    aiAdminTitle: 'KI-Werkzeuge',
    aiAdminHint: 'Event-Konfiguration entwerfen, Quizfragen generieren, Seite bauen.',
    adminOnly: 'Nur für Admins — melden Sie sich mit einem Admin-Konto an.',
    event: 'Event',
    draftTitle: 'Beschreiben Sie Ihr Event',
    draftPlaceholder: 'z. B. Eintägiges slowakisches KI-Meetup, 2 Räume, 4 Vorträge',
    draftBtn: 'Konfiguration entwerfen',
    draftResult: 'Entwurf (nicht gespeichert)',
    applyDraft: 'Auf Event anwenden',
    applied: 'Angewendet ✓',
    quizTitle: 'KI-Quizfragen',
    topic: 'Thema',
    count: 'Fragen',
    quizBtn: 'Quiz generieren',
    quizCreated: 'Quiz erstellt ✓',
    openPlay: 'Quiz-Ansicht öffnen',
    pageTitle: 'KI-Seitenbau',
    pagePlaceholder: 'z. B. Seite mit Venue-Infos',
    pageBtn: 'Seite generieren',
    pageCreated: 'Seite erstellt ✓',
    openPage: 'Seite öffnen',
    aiError: 'KI-Anfrage fehlgeschlagen. Erneut versuchen.',
    notFound: 'Seite nicht gefunden.',
    noEvent: 'Noch kein Event verfügbar.',
  },
};

const $ = (sel) => document.querySelector(sel);
let lang = 'en';
let eventSlug = null;

// translator() is a callable Proxy: t('key') and t.key both work. The AI
// strings win over the shared dict, EN stays the fallback. Rebound whenever
// `lang` changes (see the lang switcher below).
const AI_DICT = {
  en: { ...I18N.en, ...AI_I18N.en },
  sk: { ...I18N.sk, ...AI_I18N.sk },
  de: { ...I18N.de, ...AI_I18N.de },
};
let t = translator(AI_DICT, lang);
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function detectLang() {
  try {
    const saved = localStorage.getItem('evvy:lang');
    if (saved && I18N[saved]) return saved;
  } catch { /* ignore */ }
  const nav = (navigator.language ?? 'en').slice(0, 2);
  return I18N[nav] ? nav : 'en';
}

function applyI18n() {
  document.documentElement.lang = lang;
  // ai-admin/block-page render into #ai-root/#page-root and have no #lang
  // select — only touch it when it exists.
  const langSel = $('#lang');
  if (langSel) langSel.value = lang;
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-ph]')) el.placeholder = t(el.dataset.i18nPh);
}

// First event matching ?event=, else the first published event.
async function resolveEvent() {
  const wanted = new URLSearchParams(location.search).get('event');
  const events = await api('/api/events');
  const event = events.find((e) => e.slug === wanted) ?? events[0] ?? null;
  eventSlug = event?.slug ?? null;
  return event;
}

function showSignedOut(root) {
  root.innerHTML = `
    <div class="card login">
      <h2 style="margin:0">${esc(t('signInTitle'))}</h2>
      <p class="muted">${esc(t('signInBody'))}</p>
      <a class="btn primary block" href="/">${esc(t('openHub'))}</a>
    </div>`;
}

function fail(msgEl, err) {
  if (msgEl) {
    msgEl.textContent = t('aiError');
    msgEl.style.color = 'var(--bad)';
    clearTimeout(fail._t);
    fail._t = setTimeout(() => { msgEl.textContent = ''; }, 5000);
  } else {
    alert(`${t('aiError')} (${err.message})`);
  }
}

// ---- assistant page -------------------------------------------------------

async function bootAssistant() {
  const root = $('#main');

  let me = null;
  try {
    me = (await api('/api/auth/me')).user;
  } catch { /* anonymous */ }
  if (!me) {
    $('#signin-title').textContent = t('signInTitle');
    $('#signin-body').textContent = t('signInBody');
    $('#open-hub').textContent = t('openHub');
    $('#chat-ui').hidden = true;
    $('#signed-out').hidden = false;
    return;
  }

  const event = await resolveEvent();
  if (!event) {
    $('#signin-title').textContent = t('noEvent');
    $('#signin-body').hidden = true;
    $('#signed-out').hidden = false;
    return;
  }
  $('#event-name').textContent = event.name || event.slug;
  $('#event-sub').textContent = t('assistantHint');
  $('#chat-ui').hidden = false;
  applyI18n();
  document.title = `Evvy Assistant · ${event.name ?? event.slug}`;

  const msgs = $('#msgs');
  const input = $('#input');
  input.placeholder = t('askPlaceholder');
  $('#send-btn').textContent = t('send');

  const bubble = (text, mine, thinking = false) => {
    const row = document.createElement('div');
    row.className = `msg${mine ? ' me' : ''}`;
    const b = document.createElement('div');
    b.className = `bubble${thinking ? ' thinking' : ''}`;
    b.textContent = text;
    row.append(b);
    return row;
  };

  // Task 21: validated deep links as buttons + verified sources as chips.
  const extras = (data) => {
    const row = document.createElement('div');
    row.className = 'stack';
    row.style.gap = '6px';
    const links = Array.isArray(data?.links) ? data.links : [];
    if (links.length) {
      const wrap = document.createElement('div');
      wrap.className = 'sugg';
      for (const link of links) {
        if (typeof link?.href !== 'string' || !link.href.startsWith('/')) continue;
        const a = document.createElement('a');
        a.className = 'chip';
        a.href = link.href;
        a.textContent = String(link.label ?? link.href).slice(0, 60);
        wrap.append(a);
      }
      if (wrap.children.length) row.append(wrap);
    }
    const src = data?.sources ?? {};
    const ids = [...(Array.isArray(src.sessions) ? src.sessions : []), ...(Array.isArray(src.rooms) ? src.rooms : [])];
    if (ids.length) {
      const wrap = document.createElement('div');
      wrap.className = 'row wrap';
      wrap.style.gap = '6px';
      const label = document.createElement('span');
      label.className = 'small muted';
      label.textContent = t('sourcesLabel');
      wrap.append(label);
      for (const id of ids.slice(0, 8)) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = String(id).slice(0, 40);
        wrap.append(tag);
      }
      row.append(wrap);
    }
    return row.children.length ? row : null;
  };

  const errorBubble = (err) => {
    if (err?.status === 429) return bubble(t('limitReached'), false, true);
    if (err?.status === 503) return bubble(t('llmUnavailable'), false, true);
    return bubble(err?.status === 401 ? t('signInBody') : t('aiError'), false, true);
  };

  $('#composer').addEventListener('submit', async (e) => {
    e.preventDefault();
    const question = input.value.trim();
    if (!question) return;
    $('#send-btn').disabled = true;
    msgs.append(bubble(question, true));
    const pending = bubble(t('thinking'), false, true);
    msgs.append(pending);
    msgs.scrollTop = msgs.scrollHeight;
    input.value = '';
    try {
      const data = await api(`/api/events/${encodeURIComponent(eventSlug)}/assistant`, {
        method: 'POST',
        body: { question },
      });
      pending.remove();
      const row = bubble(data.answer, false);
      const extra = extras(data);
      if (extra) row.append(extra);
      msgs.append(row);
      msgs.scrollTop = msgs.scrollHeight;
    } catch (err) {
      pending.remove();
      msgs.append(errorBubble(err));
    } finally {
      $('#send-btn').disabled = false;
      input.focus();
    }
  });
}

// ---- ai-admin page --------------------------------------------------------

async function bootAiAdmin() {
  const root = $('#ai-root');
  applyI18n();

  let me = null;
  try {
    me = (await api('/api/auth/me')).user;
  } catch { /* anonymous */ }
  if (!me || (me.role !== 'admin' && me.role !== 'staff')) {
    root.innerHTML = `
      <div class="card login">
        <h2 style="margin:0">${esc(t('aiAdminTitle'))}</h2>
        <p class="muted">${esc(t('adminOnly'))}</p>
        <a class="btn primary block" href="/admin.html">Sign in</a>
      </div>`;
    return;
  }

  let events = [];
  try {
    events = await api('/api/admin/events');
  } catch { /* fall through with empty list */ }
  const wanted = new URLSearchParams(location.search).get('event');
  const selected = events.find((e) => e.slug === wanted)?.slug ?? events[0]?.slug ?? '';
  const options = events
    .map((e) => `<option value="${esc(e.slug)}"${e.slug === selected ? ' selected' : ''}>${esc(e.name)} (${esc(e.slug)})</option>`)
    .join('');

  root.innerHTML = `
    <h2 style="margin:0">${esc(t('aiAdminTitle'))}</h2>
    <p class="muted">${esc(t('aiAdminHint'))}</p>
    <div id="aimsg" class="small" role="status" style="min-height:18px"></div>

    <form id="draftform" class="card">
      <strong>${esc(t('draftTitle'))}</strong>
      <textarea id="draftdesc" maxlength="4000" rows="3" placeholder="${esc(t('draftPlaceholder'))}"></textarea>
      <button class="btn primary block" type="submit">${esc(t('draftBtn'))}</button>
    </form>

    <div class="card" id="draftout" hidden>
      <strong>${esc(t('draftResult'))}</strong>
      <textarea id="draftjson" spellcheck="false" style="min-height:260px"></textarea>
      <div class="row between">
        <label class="small" for="applytarget">${esc(t('event'))}</label>
        <select id="applytarget" style="min-height:44px">${options || `<option value="">—</option>`}</select>
      </div>
      <button id="applybtn" class="btn primary block">${esc(t('applyDraft'))}</button>
    </div>

    <form id="quizform" class="card">
      <strong>${esc(t('quizTitle'))}</strong>
      <input id="quiztopic" maxlength="200" placeholder="${esc(t('topic'))}" autocomplete="off">
      <label class="small" for="quizcount">${esc(t('count'))}</label>
      <input id="quizcount" type="number" min="1" max="20" value="3" inputmode="numeric">
      <button class="btn primary block" type="submit">${esc(t('quizBtn'))}</button>
      <p class="small" id="quizout" style="min-height:18px"></p>
    </form>

    <form id="pageform" class="card">
      <strong>${esc(t('pageTitle'))}</strong>
      <input id="pageprompt" maxlength="1000" placeholder="${esc(t('pagePlaceholder'))}" autocomplete="off">
      <button class="btn primary block" type="submit">${esc(t('pageBtn'))}</button>
      <p class="small" id="pageout" style="min-height:18px"></p>
    </form>`;

  const msg = (text, ok = false) => {
    const el = $('#aimsg');
    el.textContent = text;
    el.style.color = ok ? 'var(--ok)' : 'var(--bad)';
    clearTimeout(msg._t);
    msg._t = setTimeout(() => { el.textContent = ''; }, 5000);
  };

  const target = () => $('#applytarget').value || selected;

  $('#draftform').addEventListener('submit', async (e) => {
    e.preventDefault();
    const description = $('#draftdesc').value.trim();
    if (!description) return;
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    try {
      const draft = await api('/api/admin/ai/event-draft', { method: 'POST', body: { description } });
      $('#draftjson').value = JSON.stringify(draft, null, 2);
      $('#draftout').hidden = false;
    } catch (err) {
      fail($('#aimsg'), err);
    } finally {
      btn.disabled = false;
    }
  });

  $('#applybtn').addEventListener('click', async () => {
    const slugTarget = target();
    if (!slugTarget) return;
    let body;
    try {
      body = JSON.parse($('#draftjson').value);
    } catch {
      msg(t('aiError'));
      return;
    }
    try {
      await api(`/api/admin/events/${encodeURIComponent(slugTarget)}/config`, { method: 'PUT', body });
      msg(t('applied'), true);
    } catch (err) {
      fail($('#aimsg'), err);
    }
  });

  $('#quizform').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('#quizout');
    if (!eventSlug && !target()) { out.textContent = t('noEvent'); return; }
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    out.textContent = t('thinking');
    try {
      const quiz = await api(`/api/events/${encodeURIComponent(target())}/quizzes/ai`, {
        method: 'POST',
        body: { topic: $('#quiztopic').value.trim(), count: Number($('#quizcount').value) || 3 },
      });
      out.innerHTML = `${esc(t('quizCreated'))} <strong>${esc(quiz.title)}</strong> — ${quiz.questions.length} · <a href="/play.html?event=${encodeURIComponent(target())}">${esc(t('openPlay'))}</a>`;
    } catch (err) {
      out.textContent = '';
      fail($('#aimsg'), err);
    } finally {
      btn.disabled = false;
    }
  });

  $('#pageform').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('#pageout');
    if (!eventSlug && !target()) { out.textContent = t('noEvent'); return; }
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    out.textContent = t('thinking');
    try {
      const page = await api(`/api/events/${encodeURIComponent(target())}/pages/ai`, {
        method: 'POST',
        body: { prompt: $('#pageprompt').value.trim() },
      });
      out.innerHTML = `${esc(t('pageCreated'))} <a href="/page.html?event=${encodeURIComponent(target())}&amp;slug=${encodeURIComponent(page.slug)}">${esc(t('openPage'))}</a>`;
    } catch (err) {
      out.textContent = '';
      fail($('#aimsg'), err);
    } finally {
      btn.disabled = false;
    }
  });
}

// ---- block-page renderer --------------------------------------------------

// Same allow-list as the server-side normalizeBlocks: no javascript: etc.
const SAFE_HREF_RE = /^(?:https?:|mailto:|#|\/)/;

function renderBlock(block) {
  if (block.type === 'heading') {
    const h = document.createElement('h2');
    h.textContent = block.text;
    return h;
  }
  if (block.type === 'text') {
    const p = document.createElement('p');
    p.textContent = block.text;
    return p;
  }
  if (block.type === 'image') {
    const img = document.createElement('img');
    img.src = block.src;
    img.alt = block.alt ?? '';
    img.loading = 'lazy';
    return img;
  }
  if (block.type === 'list') {
    const ul = document.createElement('ul');
    for (const item of block.items ?? []) {
      const li = document.createElement('li');
      li.textContent = item;
      ul.append(li);
    }
    return ul;
  }
  if (block.type === 'button') {
    const a = document.createElement('a');
    a.className = 'btn primary';
    const href = typeof block.href === 'string' && SAFE_HREF_RE.test(block.href) ? block.href : '#';
    a.href = href;
    a.textContent = block.label;
    return a;
  }
  // FAQ + sponsors blocks (task 19 templates): the pages editor stores them,
  // so the public viewer renders them too (matches pages-admin normalizeBlocks).
  if (block.type === 'faq') {
    const wrap = document.createElement('div');
    wrap.style.display = 'grid';
    wrap.style.gap = '10px';
    for (const item of block.items ?? []) {
      const el = document.createElement('div');
      el.className = 'item';
      const q = document.createElement('strong');
      q.textContent = item?.q ?? '';
      const a = document.createElement('span');
      a.className = 'muted';
      a.textContent = item?.a ?? '';
      el.append(q, a);
      wrap.append(el);
    }
    return wrap;
  }
  if (block.type === 'sponsors') {
    const wrap = document.createElement('div');
    wrap.className = 'hubgrid';
    for (const item of block.items ?? []) {
      const el = document.createElement('div');
      el.className = 'item';
      const src = typeof item?.logo === 'string' && /^(?:https?:\/\/|\/|data:image\/)/.test(item.logo) ? item.logo : '';
      if (src) {
        const img = document.createElement('img');
        img.src = src;
        img.alt = `${item?.name ?? 'Sponsor'} logo`;
        img.loading = 'lazy';
        img.style.maxHeight = '56px';
        img.style.width = 'auto';
        el.append(img);
      }
      const name = document.createElement('strong');
      name.textContent = item?.name ?? '';
      if (item?.tier) {
        const tier = document.createElement('span');
        tier.className = 'tag';
        tier.textContent = item.tier;
        el.append(name, tier);
      } else {
        el.append(name);
      }
      if (typeof item?.url === 'string' && SAFE_HREF_RE.test(item.url)) {
        const link = document.createElement('a');
        link.className = 'small';
        link.href = item.url;
        link.rel = 'noopener';
        link.textContent = item.url.replace(/^https?:\/\//, '');
        el.append(link);
      }
      wrap.append(el);
    }
    return wrap;
  }
  return null;
}

async function bootBlockPage() {
  const root = $('#page-root');
  const params = new URLSearchParams(location.search);
  const ev = params.get('event');
  const pageSlug = params.get('slug') ?? params.get('page');
  if (!ev || !pageSlug) {
    root.innerHTML = `<div class="card"><p class="muted">${esc(t('notFound'))}</p></div>`;
    return;
  }

  // Event name for the header is best-effort — the page read is the point.
  try {
    const events = await api('/api/events');
    const event = events.find((e) => e.slug === ev);
    if (event) document.title = `Evvy · ${event.name} — page`;
  } catch { /* keep default title */ }

  try {
    const page = await api(`/api/events/${encodeURIComponent(ev)}/pages/${encodeURIComponent(pageSlug)}`);
    root.innerHTML = `<h2 style="margin:0">${esc(page.title)}</h2><div class="blocks stack"></div>`;
    const wrap = root.querySelector('.blocks');
    for (const block of page.blocks ?? []) {
      const el = renderBlock(block);
      if (el) wrap.append(el);
    }
  } catch (err) {
    root.innerHTML = `<div class="card"><p class="muted">${esc(err.status === 404 ? t('notFound') : t('aiError'))}</p></div>`;
  }
}

// ---- boot -----------------------------------------------------------------

async function boot() {
  lang = detectLang();  t = translator(AI_DICT, lang);
  const page = document.body.dataset.page;
  $('#lang')?.addEventListener('change', () => {
    lang = $('#lang').value;
    t = translator(AI_DICT, lang);
    try { localStorage.setItem('evvy:lang', lang); } catch { /* ignore */ }
    location.reload();
  });

  if (page === 'assistant') return bootAssistant();
  if (page === 'ai-admin') return bootAiAdmin();
  if (page === 'block-page') return bootBlockPage();
}

boot();
