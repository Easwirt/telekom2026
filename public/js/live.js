// Evvy Live (task 06): realtime Q&A with upvotes, emoji reactions and
// announcement toasts over the shared /ws layer, with auto-reconnect and a
// PWA install button. Plain ES module, no framework.
import { canInstall, promptInstall } from './pwa.js';
import { translator } from './i18n.js';

const I18N = {
  en: {
    live: 'Live',
    reconnecting: 'Reconnecting…',
    signInTitle: 'Sign in required',
    signInBody: 'Sign in to join the live Q&A, vote and react.',
    openHub: 'Open Evvy hub',
    qa: 'Live Q&A',
    askPlaceholder: 'Ask the speaker…',
    send: 'Ask',
    votes: 'votes',
    announce: 'Announcements',
    none: 'Nothing yet.',
    react: 'Reactions',
    install: 'Install app',
    sent: 'Question sent.',
    error: 'Something went wrong. Try again.',
    lang: 'Language',
  },
  sk: {
    live: 'Naživo',
    reconnecting: 'Opätovné pripájanie…',
    signInTitle: 'Vyžaduje sa prihlásenie',
    signInBody: 'Prihlás sa, aby si sa mohol/a zapojiť do Q&A, hlasovať a reagovať.',
    openHub: 'Otvoriť Evvy hub',
    qa: 'Q&A naživo',
    askPlaceholder: 'Opýtaj sa rečníka…',
    send: 'Opýtať sa',
    votes: 'hlasov',
    announce: 'Oznamy',
    none: 'Zatiaľ nič.',
    react: 'Reakcie',
    install: 'Inštalovať aplikáciu',
    sent: 'Otázka odoslaná.',
    error: 'Niečo sa pokazilo. Skús to znova.',
    lang: 'Jazyk',
  },
  de: {
    live: 'Live',
    reconnecting: 'Neuverbindung…',
    signInTitle: 'Anmeldung erforderlich',
    signInBody: 'Melde dich an, um an der Live-Q&A teilzunehmen, abzustimmen und zu reagieren.',
    openHub: 'Evvy-Hub öffnen',
    qa: 'Live-Q&A',
    askPlaceholder: 'Frag die Speakerin …',
    send: 'Fragen',
    votes: 'Stimmen',
    announce: 'Ankündigungen',
    none: 'Noch nichts da.',
    react: 'Reaktionen',
    install: 'App installieren',
    sent: 'Frage gesendet.',
    error: 'Etwas ist schiefgelaufen. Versuch es erneut.',
    lang: 'Sprache',
  },
};

const REACTIONS = ['👍', '👏', '❤️', '😂', '😮', '🙏'];

const $ = (sel) => document.querySelector(sel);
let lang = 'en';
let slug = null;
let user = null;
let ws = null;
let retry = 0;
let reconnectTimer = null;
const questions = new Map();

// translator() is a callable Proxy: t('key') and t.key both work;
// rebound whenever `lang` changes (see the lang switcher below).
let t = translator(I18N, lang);
const api = async (path, options = {}) => {
  const res = await fetch(path, {
    headers: options.body !== undefined ? { 'content-type': 'application/json' } : undefined,
    ...options,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.status === 204 ? null : res.json();
};

// ---- i18n ---------------------------------------------------------------

function detectLang() {
  const saved = localStorage.getItem('evvy:lang');
  if (saved && I18N[saved]) return saved;
  const nav = (navigator.language ?? 'en').slice(0, 2);
  return I18N[nav] ? nav : 'en';
}

function applyI18n() {
  document.documentElement.lang = lang;
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-ph]')) el.placeholder = t(el.dataset.i18nPh);
  for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
  $('#status-text').textContent = ws && ws.readyState === WebSocket.OPEN ? t('live') : t('reconnecting');
  renderQuestions();
}

// ---- helpers ------------------------------------------------------------

function timeOf(iso) {
  return new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
}

function toast(title, body) {
  const box = document.createElement('div');
  box.className = 'toast';
  if (title) {
    const b = document.createElement('b');
    b.textContent = title;
    box.append(b);
  }
  if (body) {
    const p = document.createElement('span');
    p.textContent = body;
    box.append(p);
  }
  $('#toasts').append(box);
  setTimeout(() => box.remove(), 5000);
}

function floatEmoji(emoji) {
  const span = document.createElement('span');
  span.className = 'float';
  span.textContent = emoji;
  span.style.left = `${20 + Math.random() * 60}vw`;
  span.style.bottom = '140px';
  document.body.append(span);
  setTimeout(() => span.remove(), 1500);
}

// ---- rendering ----------------------------------------------------------

function sortedQuestions() {
  return [...questions.values()].sort(
    (a, b) => b.votes - a.votes || new Date(a.created_at) - new Date(b.created_at)
  );
}

function renderQuestions() {
  const list = $('#questions');
  list.textContent = '';
  const items = sortedQuestions();
  $('#q-empty').hidden = items.length > 0;
  for (const q of items) {
    const row = document.createElement('div');
    row.className = 'q';

    const vote = document.createElement('button');
    vote.className = `vote${q.has_voted ? ' on' : ''}`;
    vote.disabled = q.has_voted;
    vote.setAttribute('aria-label', `${q.votes} ${t('votes')}`);
    const count = document.createElement('span');
    count.textContent = String(q.votes);
    const small = document.createElement('small');
    small.textContent = '▲';
    vote.append(small, count);
    vote.addEventListener('click', () => voteFor(q.id));
    if (q.has_voted) vote.disabled = true;

    const stack = document.createElement('div');
    stack.className = 'stack';
    const p = document.createElement('p');
    p.textContent = q.text;
    const meta = document.createElement('time');
    meta.textContent = `${q.author || '?'} · ${timeOf(q.created_at)}`;
    stack.append(p, meta);

    row.append(vote, stack);
    list.append(row);
  }
}

function renderAnnouncements(items) {
  const list = $('#announcements');
  list.textContent = '';
  $('#ann-empty').hidden = items.length > 0;
  for (const a of items) {
    const box = document.createElement('div');
    box.className = 'ann';
    const title = document.createElement('b');
    title.textContent = a.title;
    const body = document.createElement('span');
    body.textContent = a.body;
    const time = document.createElement('time');
    time.textContent = timeOf(a.created_at);
    box.append(title, ...(a.body ? [body] : []), time);
    list.append(box);
  }
}

function setStatus(online) {
  $('#status').classList.toggle('off', !online);
  $('#status-text').textContent = online ? t('live') : t('reconnecting');
}

// ---- websocket ----------------------------------------------------------

function connectWs() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const url = `${location.origin.replace(/^http/, 'ws')}/ws`;
  ws = new WebSocket(url);

  ws.addEventListener('open', () => {
    retry = 0;
    ws.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
    setStatus(true);
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === 'joined') setStatus(true);

    if (msg.type === 'question:new' && msg.payload?.question) {
      const q = msg.payload.question;
      if (!questions.has(q.id)) {
        questions.set(q.id, q);
        renderQuestions();
      }
    }
    if (msg.type === 'question:vote' && msg.payload?.id) {
      const q = questions.get(msg.payload.id);
      if (q) {
        q.votes = msg.payload.votes;
        q.has_voted = q.has_voted || q.votes > 0;
        renderQuestions();
      }
    }
    if (msg.type === 'reaction' && msg.payload?.emoji) floatEmoji(msg.payload.emoji);
    if (msg.type === 'announcement' && msg.payload?.announcement) {
      const a = msg.payload.announcement;
      toast(a.title, a.body);
      prependAnnouncement(a);
    }
  });

  ws.addEventListener('close', () => {
    setStatus(false);
    const delay = Math.min(1000 * 2 ** retry, 10_000);
    retry++;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, delay);
  });
  ws.addEventListener('error', () => ws.close());
}

// ---- data ---------------------------------------------------------------

function prependAnnouncement(a) {
  const list = $('#announcements');
  const box = document.createElement('div');
  box.className = 'ann';
  const title = document.createElement('b');
  title.textContent = a.title;
  const body = document.createElement('span');
  body.textContent = a.body;
  const time = document.createElement('time');
  time.textContent = timeOf(a.created_at);
  box.append(title, ...(a.body ? [body] : []), time);
  list.prepend(box);
  $('#ann-empty').hidden = true;
}

async function askQuestion() {
  const input = $('#ask-input');
  const text = input.value.trim();
  if (!text) return;
  $('#ask-btn').disabled = true;
  try {
    const q = await api(`/api/events/${slug}/questions`, { method: 'POST', body: { text } });
    questions.set(q.id, q);
    input.value = '';
    renderQuestions();
  } catch {
    toast(null, t('error'));
  } finally {
    $('#ask-btn').disabled = false;
  }
}

async function voteFor(id) {
  const q = questions.get(id);
  if (!q || q.has_voted) return;
  q.has_voted = true;
  q.votes++;
  renderQuestions();
  try {
    const res = await api(`/api/events/${slug}/questions/${id}/vote`, { method: 'POST', body: {} });
    q.votes = res.votes;
  } catch {
    /* keep the optimistic vote; the list refreshes on reconnect */
  }
  renderQuestions();
}

async function react(emoji) {
  floatEmoji(emoji);
  try {
    await api(`/api/events/${slug}/reactions`, { method: 'POST', body: { emoji } });
  } catch {
    /* local burst already shown */
  }
}

// ---- boot ---------------------------------------------------------------

function renderReactions() {
  const box = $('#reacts');
  box.textContent = '';
  for (const emoji of REACTIONS) {
    const btn = document.createElement('button');
    btn.className = 'react';
    btn.textContent = emoji;
    btn.setAttribute('aria-label', emoji);
    btn.addEventListener('click', () => react(emoji));
    box.append(btn);
  }
}

async function boot() {
  lang = detectLang();  t = translator(I18N, lang);
  $('#lang').value = lang;
  applyI18n();
  renderReactions();

  document.addEventListener('evvy:installable', () => {
    $('#install-btn').hidden = !canInstall();
  });
  $('#install-btn').addEventListener('click', async () => {
    if (await promptInstall()) $('#install-btn').hidden = true;
  });

  $('#lang').addEventListener('change', () => {
    lang = $('#lang').value;
    t = translator(I18N, lang);
    localStorage.setItem('evvy:lang', lang);
    applyI18n();
  });
  $('#ask-btn').addEventListener('click', askQuestion);
  $('#ask-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      askQuestion();
    }
  });

  let me;
  try {
    me = await api('/api/auth/me');
  } catch {
    $('#signed-out').hidden = false;
    return;
  }
  user = me.user;

  const events = await api('/api/events');
  if (!events.length) {
    $('#event-name').textContent = 'Evvy';
    return;
  }
  const wanted = new URLSearchParams(location.search).get('event');
  slug = events.find((e) => e.slug === wanted)?.slug ?? events[0].slug;
  document.title = `Evvy Live · ${events.find((e) => e.slug === slug)?.name ?? slug}`;
  $('#event-name').textContent = events.find((e) => e.slug === slug)?.name ?? slug;

  const [qs, anns] = await Promise.all([
    api(`/api/events/${slug}/questions`),
    api(`/api/events/${slug}/announcements`),
  ]);
  for (const q of qs) questions.set(q.id, q);
  renderQuestions();
  renderAnnouncements(anns);
  $('#live-ui').hidden = false;

  connectWs();
}

boot();
