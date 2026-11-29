// Evvy Play (task 07): answer the live quiz or poll on your phone. Shows the
// active question pushed over the shared /ws layer, submits one answer per
// question (server enforces it), and reveals live results after answering.
// Plain ES module, no framework.
import { canInstall, promptInstall } from './pwa.js';
import { translator } from './i18n.js';

const I18N = {
  en: {
    reconnecting: 'Reconnecting…',
    live: 'Live',
    signInTitle: 'Sign in required',
    signInBody: 'Sign in to answer the live quiz or poll.',
    openHub: 'Open Evvy hub',
    waiting: 'No question is live right now. The host will start one soon.',
    quiz: 'Quiz',
    poll: 'Poll',
    results: 'Live results',
    openBig: 'Open big screen',
    votes: 'answers',
    right: 'Correct! 🎉',
    wrong: 'Not this one — better luck on the next question.',
    saved: 'Answer saved. Results update live.',
    already: 'You already answered this question.',
    quizEnded: 'Quiz finished — thanks for playing!',
    sendError: 'Could not save your answer. Try again.',
    error: 'Something went wrong. Try again.',
    install: 'Install app',
    lang: 'Language',
  },
  sk: {
    reconnecting: 'Opätovné pripájanie…',
    live: 'Naživo',
    signInTitle: 'Vyžaduje sa prihlásenie',
    signInBody: 'Prihlás sa, aby si mohol/a odpovedať na kvíz alebo anketu.',
    openHub: 'Otvoriť Evvy hub',
    waiting: 'Práve nie je aktívna žiadna otázka. Hostiteľ čoskoro spustí jednu.',
    quiz: 'Kvíz',
    poll: 'Anketa',
    results: 'Výsledky naživo',
    openBig: 'Otvoriť veľkú obrazovku',
    votes: 'odpovedí',
    right: 'Správne! 🎉',
    wrong: 'Táto nebola — skús to pri ďalšej otázke.',
    saved: 'Odpoveď uložená. Výsledky sa aktualizujú naživo.',
    already: 'Túto otázku si už zodpovedal/a.',
    quizEnded: 'Kvíz skončil — ďakujeme za hranie!',
    sendError: 'Odpoveď sa nepodarilo uložiť. Skús to znova.',
    error: 'Niečo sa pokazilo. Skús to znova.',
    install: 'Inštalovať aplikáciu',
    lang: 'Jazyk',
  },
  de: {
    reconnecting: 'Neuverbindung…',
    live: 'Live',
    signInTitle: 'Anmeldung erforderlich',
    signInBody: 'Melde dich an, um am Live-Quiz oder der Umfrage teilzunehmen.',
    openHub: 'Evvy-Hub öffnen',
    waiting: 'Gerade ist keine Frage aktiv. Die Moderation startet gleich eine.',
    quiz: 'Quiz',
    poll: 'Umfrage',
    results: 'Live-Ergebnisse',
    openBig: 'Großbild-Ansicht öffnen',
    votes: 'Antworten',
    right: 'Richtig! 🎉',
    wrong: 'Nicht diese — viel Glück bei der nächsten Frage.',
    saved: 'Antwort gespeichert. Die Ergebnisse aktualisieren sich live.',
    already: 'Du hast diese Frage schon beantwortet.',
    quizEnded: 'Quiz beendet — danke fürs Mitspielen!',
    sendError: 'Antwort konnte nicht gespeichert werden. Versuch es erneut.',
    error: 'Etwas ist schiefgelaufen. Versuch es erneut.',
    install: 'App installieren',
    lang: 'Sprache',
  },
};

const $ = (sel) => document.querySelector(sel);
let lang = 'en';
let slug = null;
let ws = null;
let retry = 0;
let reconnectTimer = null;
let pollTimer = null;
let current = null; // { quiz, question, answered }

// translator() is a callable Proxy: t('key') and t.key both work;
// rebound whenever `lang` changes (see the lang switcher below).
let t = translator(I18N, lang);
const api = async (path, options = {}) => {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: options.body !== undefined ? { 'content-type': 'application/json' } : undefined,
    ...options,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) {
    const err = new Error(`${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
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
  for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
}

// ---- rendering ----------------------------------------------------------

function show(section) {
  for (const id of ['signed-out', 'waiting', 'quiz-card']) $(`#${id}`).hidden = id !== section;
}

function toast(text) {
  const box = document.createElement('div');
  box.className = 'toast';
  box.textContent = text;
  $('#toasts').append(box);
  setTimeout(() => box.remove(), 4000);
}

function renderResults(counts, total) {
  if (!current) return;
  const card = $('#results-card');
  card.hidden = false;
  const list = $('#results');
  list.textContent = '';
  const labels = current.question.options;
  counts.forEach((count, i) => {
    const pct = total > 0 ? Math.round((count / total) * 100) : 0;
    const row = document.createElement('div');
    row.className = 'resrow';
    const label = document.createElement('span');
    label.textContent = `${String.fromCharCode(65 + i)}. ${labels[i]}`;
    const num = document.createElement('span');
    num.textContent = `${count} · ${pct}%`;
    num.style.fontVariantNumeric = 'tabular-nums';
    const track = document.createElement('div');
    track.className = 'track';
    const fill = document.createElement('div');
    fill.className = 'fill';
    fill.style.width = `${pct}%`;
    track.append(fill);
    row.append(label, num, track);
    list.append(row);
  });
  $('#results-total').textContent = `${total} ${t('votes')}`;
}

function markAnswered(choice, verdict) {
  current.answered = true;
  const buttons = [...$('#options').children];
  buttons.forEach((btn, i) => {
    btn.disabled = true;
    btn.classList.toggle('picked', i === choice);
  });
  const v = $('#verdict');
  if (verdict) {
    v.hidden = false;
    v.textContent = verdict.text;
    v.className = `verdict ${verdict.ok ? 'ok' : 'bad'}`;
  }
}

function renderQuestion() {
  if (!current) return;
  const { quiz, question, answered } = current;
  show('quiz-card');
  const chip = $('#kind-chip');
  chip.textContent = quiz.kind === 'poll' ? t('poll') : t('quiz');
  $('#quiz-title').textContent = quiz.title;
  $('#question-text').textContent = question.text;

  const box = $('#options');
  box.textContent = '';
  $('#verdict').hidden = true;
  question.options.forEach((option, i) => {
    const btn = document.createElement('button');
    btn.className = 'opt';
    btn.type = 'button';
    const key = document.createElement('span');
    key.className = 'key';
    key.textContent = String.fromCharCode(65 + i);
    const label = document.createElement('span');
    label.textContent = option;
    btn.append(key, label);
    btn.addEventListener('click', () => answer(i));
    if (answered) btn.disabled = true;
    box.append(btn);
  });

  if (answered) {
    markAnswered(-1, null);
    const v = $('#verdict');
    v.hidden = false;
    v.textContent = t('already');
    v.className = 'verdict';
  }
}

// ---- data ---------------------------------------------------------------

async function loadResults() {
  try {
    const res = await api(`/api/events/${slug}/quizzes/${current.quiz.id}/results?question_id=${current.question.id}`);
    renderResults(res.counts, res.total);
  } catch {
    /* results are cosmetic here */
  }
}

async function loadActive() {
  let data;
  try {
    data = await api(`/api/events/${slug}/quizzes/active`);
  } catch (err) {
    if (err.status === 404) {
      current = null;
      $('#results-card').hidden = true;
      show('waiting');
    }
    return;
  }
  current = { quiz: data.quiz, question: data.question, answered: data.answered };
  renderQuestion();
  if (data.answered) loadResults();
}

async function answer(choice) {
  if (!current || current.answered) return;
  current.answered = true;
  [...$('#options').children].forEach((btn, i) => {
    btn.disabled = true;
    btn.classList.toggle('picked', i === choice);
  });
  try {
    const res = await api(`/api/events/${slug}/quizzes/${current.quiz.id}/answers`, {
      method: 'POST',
      body: { question_id: current.question.id, choice },
    });
    const verdict = current.quiz.kind === 'poll'
      ? { ok: true, text: t('saved') }
      : { ok: res.is_correct, text: res.is_correct ? t('right') : t('wrong') };
    markAnswered(choice, verdict);
    loadResults();
  } catch (err) {
    current.answered = false;
    if (err.status === 409) {
      toast(t('already'));
      loadActive();
    } else {
      [...$('#options').children].forEach((btn) => (btn.disabled = false));
      toast(t('sendError'));
    }
  }
}

// ---- websocket ----------------------------------------------------------

function setStatus(online) {
  $('#status').classList.toggle('off', !online);
  $('#status-text').textContent = online ? t('live') : t('reconnecting');
}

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
    if (msg.type === 'quiz:question' || msg.type === 'quiz:ended') loadActive();
    if (msg.type === 'quiz:answer' && current && msg.payload?.question_id === current.question.id) {
      if (msg.payload.counts) renderResults(msg.payload.counts, msg.payload.total);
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

// ---- boot ---------------------------------------------------------------

async function boot() {
  lang = detectLang();  t = translator(I18N, lang);
  $('#lang').value = lang;
  applyI18n();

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

  try {
    await api('/api/auth/me');
  } catch {
    $('#signed-out').hidden = false;
    return;
  }

  const events = await api('/api/events');
  if (!events.length) return;
  const wanted = new URLSearchParams(location.search).get('event');
  slug = events.find((e) => e.slug === wanted)?.slug ?? events[0].slug;
  const event = events.find((e) => e.slug === slug);
  document.title = `Evvy Play · ${event?.name ?? slug}`;
  $('#event-name').textContent = event?.name ?? slug;
  $('#big-link').href = `/bigscreen.html?event=${encodeURIComponent(slug)}`;

  await loadActive();
  connectWs();
  // Safety net for missed broadcasts (laptop sleep, flaky venue Wi-Fi).
  pollTimer = setInterval(loadActive, 5000);
}

window.addEventListener('beforeunload', () => {
  clearInterval(pollTimer);
  clearTimeout(reconnectTimer);
});

boot();
