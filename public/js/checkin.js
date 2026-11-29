/* Evvy — registration + QR ticket page (task 05). ES module, no build step.
   Flow: load /api/auth/me → pick event → "Register" (idempotent POST) →
   show ticket code + QR from /api/events/:slug/ticket.png. */
import { getLang, setLang, nextLang, translator, api } from './i18n.js';

const DICT = {
  en: {
    title: 'Your ticket',
    pickEvent: 'Event',
    signInNeeded: 'Sign in to get your ticket',
    signInHint: 'We send a one-time link to your email — no password.',
    emailLabel: 'Email',
    sendLink: 'Send sign-in link',
    linkSent: 'Check your inbox for the sign-in link, then come back here.',
    register: 'Register & get ticket',
    registered: 'You are registered',
    already: 'Already registered — this is your ticket.',
    yourCode: 'Ticket code',
    qrAlt: 'Ticket QR code',
    qrHint: 'Show this QR at the entrance and at every checkpoint.',
    openScanner: 'Staff: open scanner',
    loading: 'Loading…',
    errorGeneric: 'Something went wrong. Please try again.',
    notFound: 'Event not found.',
    backHome: 'Back to event',
    poweredBy: 'Evvy — the event companion',
  },
  sk: {
    title: 'Vaša vstupenka',
    pickEvent: 'Podujatie',
    signInNeeded: 'Prihláste sa pre vstupenku',
    signInHint: 'Na e-mail vám pošleme jednorazový odkaz — bez hesla.',
    emailLabel: 'E-mail',
    sendLink: 'Poslať prihlasovací odkaz',
    linkSent: 'Skontrolujte e-mail s odkazom a vráťte sa sem.',
    register: 'Registrovať a získať vstupenku',
    registered: 'Ste registrovaní',
    already: 'Už registrovaní — toto je vaša vstupenka.',
    yourCode: 'Kód vstupenky',
    qrAlt: 'QR kód vstupenky',
    qrHint: 'Ukážte tento QR pri vchode a na každom checkpointe.',
    openScanner: 'Personál: otvoriť skener',
    loading: 'Načítavam…',
    errorGeneric: 'Niečo sa pokazilo. Skúste to znova.',
    notFound: 'Podujatie nenájdené.',
    backHome: 'Späť na podujatie',
    poweredBy: 'Evvy — sprievodca podujatím',
  },
  de: {
    title: 'Ihr Ticket',
    pickEvent: 'Veranstaltung',
    signInNeeded: 'Melden Sie sich für Ihr Ticket an',
    signInHint: 'Wir senden einen Einmal-Link an Ihre E-Mail — ohne Passwort.',
    emailLabel: 'E-Mail',
    sendLink: 'Anmelde-Link senden',
    linkSent: 'Prüfen Sie Ihr Postfach und kehren Sie dann hierher zurück.',
    register: 'Registrieren & Ticket holen',
    registered: 'Sie sind registriert',
    already: 'Bereits registriert — das ist Ihr Ticket.',
    yourCode: 'Ticket-Code',
    qrAlt: 'Ticket-QR-Code',
    qrHint: 'Zeigen Sie diesen QR am Eingang und an jedem Checkpoint.',
    openScanner: 'Personal: Scanner öffnen',
    loading: 'Wird geladen…',
    errorGeneric: 'Etwas ist schiefgelaufen. Bitte erneut versuchen.',
    notFound: 'Veranstaltung nicht gefunden.',
    backHome: 'Zurück zur Veranstaltung',
    poweredBy: 'Evvy — der Event-Begleiter',
  },
};

const state = {
  lang: getLang(),
  me: null,
  events: [],
  slug: new URLSearchParams(location.search).get('event') || '',
  registration: null,
  busy: false,
  message: null,
  error: null,
};

const $main = document.getElementById('main');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');

// translator() is a callable Proxy: t('key') and t.key both work.
const t = () => translator(DICT, state.lang);
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function storeTicket(slug) {
  try {
    const tickets = JSON.parse(localStorage.getItem('evvy:tickets') || '{}');
    tickets[slug] = true;
    localStorage.setItem('evvy:tickets', JSON.stringify(tickets));
  } catch (e) { /* ignore */ }
}

function peekTicket(slug) {
  try {
    return Boolean(JSON.parse(localStorage.getItem('evvy:tickets') || '{}')[slug]);
  } catch (e) { return false; }
}

const isStaff = () => state.me?.role === 'admin' || state.me?.role === 'staff';

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = T.title;
  $langBtn.setAttribute('aria-label', `${state.lang} → ${nextLang(state.lang)}`);

  let body = '';
  if (state.error === 'event_not_found') {
    body = `<div class="card"><p>${T.notFound}</p>
      <a class="btn block" href="/" style="text-align:center;text-decoration:none">${T.backHome}</a></div>`;
  } else if (state.error) {
    body = `<div class="card" style="border-color:var(--bad)"><p>${esc(state.error)}</p></div>`;
  } else if (state.registration) {
    const r = state.registration;
    body = `
      <div class="card hero">
        <span class="live">✓ ${r.registered ? T.registered : T.already}</span>
        <strong class="big">${esc(r.event?.name || '')}</strong>
        <img src="/api/events/${encodeURIComponent(state.slug)}/ticket.png?t=${Date.now()}"
             alt="${T.qrAlt}" width="220" height="220"
             style="align-self:center;width:220px;height:220px;border-radius:12px;background:#fff;padding:8px">
        <span class="muted">${T.qrHint}</span>
        <span class="small muted">${T.yourCode}</span>
        <strong style="font-family:ui-monospace,Menlo,monospace;font-size:18px;letter-spacing:.04em">${esc(r.ticket_code)}</strong>
      </div>
      ${isStaff() ? `<a class="btn block" href="/scan.html" style="text-align:center;text-decoration:none">${T.openScanner}</a>` : ''}`;
  } else if (!state.me) {
    body = `
      <div class="card">
        <strong>${T.signInNeeded}</strong>
        <span class="muted">${T.signInHint}</span>
        <form id="loginForm">
          <label for="email">${T.emailLabel}</label>
          <input id="email" name="email" type="email" inputmode="email" autocomplete="email" required>
          <button class="btn primary block" type="submit" ${state.busy ? 'disabled' : ''}>${T.sendLink}</button>
        </form>
        ${state.message ? `<p class="small" style="color:var(--ok)">${esc(state.message)}</p>` : ''}
      </div>`;
  } else {
    const options = state.events
      .map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`)
      .join('');
    body = `
      <div class="card">
        <label for="event">${T.pickEvent}</label>
        <select id="event">${options || `<option>—</option>`}</select>
        <button class="btn primary block" id="registerBtn" ${state.busy || !state.slug ? 'disabled' : ''}>${T.register}</button>
        ${state.busy ? `<p class="muted">${T.loading}</p>` : ''}
        ${state.error ? `<p class="small" style="color:var(--bad)">${esc(state.error)}</p>` : ''}
      </div>`;
  }
  $main.innerHTML = body;
  // The workshops section (task 18) lives between main and the footer.
  const footer = document.getElementById('pageFooter');
  if (footer) footer.textContent = T.poweredBy;
  else $main.insertAdjacentHTML('beforeend', `<p class="muted" style="text-align:center">${T.poweredBy}</p>`);
}

async function loadWhoAmI() {
  try {
    const data = await api('/api/auth/me');
    state.me = data.user;
  } catch (e) {
    state.me = null;
  }
}

async function loadEvents() {
  state.events = await api('/api/events');
  if (!state.slug && state.events.length) {
    state.slug = state.events[0].slug;
    try {
      localStorage.setItem('evvy:lastEvent', state.slug);
    } catch (e) { /* ignore */ }
  }
  if (!state.events.some((e) => e.slug === state.slug) && state.events.length) {
    state.slug = state.events[0].slug;
  }
}

async function register() {
  const T = t();
  state.busy = true;
  state.error = null;
  render();
  try {
    state.registration = await api(`/api/events/${encodeURIComponent(state.slug)}/register`, { method: 'POST' });
    storeTicket(state.slug);
  } catch (err) {
    state.error = err.code === 'event_not_found' ? T.notFound : T.errorGeneric;
  }
  state.busy = false;
  render();
}

async function sendLoginLink(email) {
  const T = t();
  state.busy = true;
  state.error = null;
  render();
  try {
    await api('/api/auth/request', { method: 'POST', body: { email } });
    state.message = T.linkSent;
  } catch (err) {
    state.error = err.code === 'rate_limited' ? T.errorGeneric : T.errorGeneric;
  }
  state.busy = false;
  render();
}

document.addEventListener('click', (e) => {
  if (e.target.closest('#langBtn')) {
    state.lang = nextLang(state.lang);
    setLang(state.lang);
    render();
  }
  if (e.target.closest('#registerBtn')) register();
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'event') {
    state.slug = e.target.value;
    try { localStorage.setItem('evvy:lastEvent', state.slug); } catch (err) { /* ignore */ }
  }
});

document.addEventListener('submit', (e) => {
  if (e.target.id === 'loginForm') {
    e.preventDefault();
    const email = e.target.querySelector('#email')?.value?.trim();
    if (email) sendLoginLink(email);
  }
});

(async function init() {
  const T = t();
  try { state.slug = state.slug || localStorage.getItem('evvy:lastEvent') || ''; } catch (e) { /* ignore */ }
  render();
  await loadWhoAmI();
  try {
    await loadEvents();
  } catch (err) {
    state.error = T.errorGeneric;
    render();
    return;
  }
  // Returning visitor we already registered: silently re-POST (idempotent,
  // same code) so the ticket is on screen without an extra tap.
  if (state.me && state.slug && peekTicket(state.slug)) {
    await register();
  } else {
    render();
  }
})();
