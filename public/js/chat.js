// Evvy Chat (task 07): #general plus one channel per session. History comes
// from the REST endpoint, new messages arrive over the shared /ws layer and
// are filtered by channel, so every open phone stays in sync. Plain ES
// module, no framework.
import { canInstall, promptInstall } from './pwa.js';
import { translator } from './i18n.js';

const I18N = {
  en: {
    reconnecting: 'Reconnecting…',
    live: 'Live',
    signInTitle: 'Sign in required',
    signInBody: 'Sign in to join the event chat.',
    openHub: 'Open Evvy hub',
    general: 'General',
    messagePlaceholder: 'Message…',
    send: 'Send',
    empty: 'No messages yet. Say hello!',
    sendError: 'Message not sent. Try again.',
    error: 'Something went wrong. Try again.',
    install: 'Install app',
    lang: 'Language',
  },
  sk: {
    reconnecting: 'Opätovné pripájanie…',
    live: 'Naživo',
    signInTitle: 'Vyžaduje sa prihlásenie',
    signInBody: 'Prihlás sa, aby si sa mohol/a pridať do chatu podujatia.',
    openHub: 'Otvoriť Evvy hub',
    general: 'Všeobecný',
    messagePlaceholder: 'Správa…',
    send: 'Poslať',
    empty: 'Zatiaľ žiadne správy. Pozdrav ostatných!',
    sendError: 'Správa sa neodoslala. Skús to znova.',
    error: 'Niečo sa pokazilo. Skús to znova.',
    install: 'Inštalovať aplikáciu',
    lang: 'Jazyk',
  },
  de: {
    reconnecting: 'Neuverbindung…',
    live: 'Live',
    signInTitle: 'Anmeldung erforderlich',
    signInBody: 'Melde dich an, um am Event-Chat teilzunehmen.',
    openHub: 'Evvy-Hub öffnen',
    general: 'Allgemein',
    messagePlaceholder: 'Nachricht…',
    send: 'Senden',
    empty: 'Noch keine Nachrichten. Sag hallo!',
    sendError: 'Nachricht nicht gesendet. Versuch es erneut.',
    error: 'Etwas ist schiefgelaufen. Versuch es erneut.',
    install: 'App installieren',
    lang: 'Sprache',
  },
};

const $ = (sel) => document.querySelector(sel);
let lang = 'en';
let slug = null;
let me = null;
let channel = null; // null until switchChannel() runs — boot() loads #general first
let channels = []; // { id, name }
let ws = null;
let retry = 0;
let reconnectTimer = null;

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
  for (const el of document.querySelectorAll('[data-i18n-ph]')) el.placeholder = t(el.dataset.i18nPh);
  for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
}

// ---- rendering ----------------------------------------------------------

function timeOf(iso) {
  return new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
}

function channelName(id) {
  const ch = channels.find((c) => c.id === id);
  return ch ? ch.name : id;
}

function renderChannels() {
  const nav = $('#channels');
  nav.textContent = '';
  for (const ch of channels) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `channel${ch.id === channel ? ' on' : ''}`;
    btn.textContent = `# ${ch.name}`;
    btn.setAttribute('aria-pressed', String(ch.id === channel));
    btn.addEventListener('click', () => switchChannel(ch.id));
    nav.append(btn);
  }
}

function renderMessages(messages) {
  const box = $('#msgs');
  box.textContent = '';
  if (!messages.length) {
    const p = document.createElement('p');
    p.className = 'muted small';
    p.style.textAlign = 'center';
    p.textContent = t('empty');
    box.append(p);
    return;
  }
  for (const m of messages) box.append(renderMessage(m));
  box.scrollTop = box.scrollHeight;
}

function renderMessage(m) {
  const row = document.createElement('div');
  row.className = `msg${m.user_id === me?.id ? ' me' : ''}`;
  row.dataset.id = m.id;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  if (m.user_id !== me?.id) {
    const author = document.createElement('b');
    author.style.fontSize = '13px';
    author.textContent = m.author || '?';
    bubble.append(author);
  }
  bubble.append(document.createTextNode(m.text));
  const time = document.createElement('time');
  time.textContent = `${m.user_id === me?.id ? '' : `${m.author || '?'} · `}${timeOf(m.created_at)}`;
  row.append(bubble, time);
  return row;
}

function appendMessage(m) {
  const box = $('#msgs');
  const empty = box.querySelector('p');
  if (empty) empty.remove();
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.append(renderMessage(m));
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

// ---- data ---------------------------------------------------------------

async function switchChannel(id) {
  if (id === channel) return;
  channel = id;
  renderChannels();
  $('#input').placeholder = `${t('messagePlaceholder')} #${channelName(id)}`;
  try {
    renderMessages(await api(`/api/events/${slug}/channels/${encodeURIComponent(id)}/messages`));
  } catch {
    renderMessages([]);
  }
}

async function send(event) {
  event.preventDefault();
  const input = $('#input');
  const text = input.value.trim();
  if (!text) return;
  $('#send-btn').disabled = true;
  try {
    const m = await api(`/api/events/${slug}/channels/${encodeURIComponent(channel)}/messages`, {
      method: 'POST',
      body: { text },
    });
    input.value = '';
    appendMessage(m);
  } catch {
    alert(t('sendError'));
  } finally {
    $('#send-btn').disabled = false;
    input.focus();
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
    if (msg.type === 'chat:message' && msg.payload?.message) {
      const m = msg.payload.message;
      if (m.channel === channel && !$('#msgs').querySelector(`[data-id="${m.id}"]`)) {
        appendMessage(m);
      }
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
  $('#composer').addEventListener('submit', send);

  try {
    const res = await api('/api/auth/me');
    me = res.user;
  } catch {
    $('#signed-out').hidden = false;
    return;
  }

  const events = await api('/api/events');
  if (!events.length) return;
  const wanted = new URLSearchParams(location.search).get('event');
  slug = events.find((e) => e.slug === wanted)?.slug ?? events[0].slug;
  const event = events.find((e) => e.slug === slug);
  document.title = `Evvy Chat · ${event?.name ?? slug}`;
  $('#event-name').textContent = event?.name ?? slug;

  // #general plus one channel per session, named after the session title.
  channels = [{ id: 'general', name: t('general') }];
  try {
    const config = await api(`/api/events/${slug}/config`);
    for (const s of config.sessions ?? []) {
      channels.push({ id: `session-${s.id}`, name: s.title });
    }
  } catch {
    /* general only */
  }

  $('#chat-ui').hidden = false;
  renderChannels();
  await switchChannel('general');
  connectWs();
}

boot();
