/* Evvy — event stats (task 10). Admin-only demo wrap-up page: number tiles,
   per-checkpoint table and a CSV download. ES module, no build step. */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';

const DICT = {
  en: {
    title: 'Stats',
    pickEvent: 'Event',
    signInNeeded: 'Admins only — sign in with an admin account.',
    emailLabel: 'Email',
    sendLink: 'Send sign-in link',
    linkSent: 'Check your inbox for the sign-in link, then come back here.',
    devLogin: 'Dev login',
    notAdmin: 'Signed in, but this page is for admins.',
    registered: 'Registered',
    checkedIn: 'Checked in',
    quizParticipants: 'Quiz players',
    quizAvgScore: 'Avg quiz score',
    questions: 'Q&A questions',
    messages: 'Chat messages',
    checkpoints: 'Checkpoints',
    checkpoint: 'Checkpoint',
    checkins: 'Check-ins',
    downloadCsv: 'Download CSV',
    refresh: 'Refresh',
    noCheckpoints: 'No checkpoints yet.',
    loading: 'Loading…',
    errorGeneric: 'Something went wrong. Please try again.',
    notFound: 'Event not found.',
  },
  sk: {
    title: 'Štatistiky',
    pickEvent: 'Podujatie',
    signInNeeded: 'Len pre administrátorov — prihláste sa admin účtom.',
    emailLabel: 'E-mail',
    sendLink: 'Poslať prihlasovací odkaz',
    linkSent: 'Skontrolujte e-mail s odkazom a vráťte sa sem.',
    devLogin: 'Dev prihlásenie',
    notAdmin: 'Prihlásený, ale táto stránka je pre administrátorov.',
    registered: 'Registrovaní',
    checkedIn: 'Prihlásení na mieste',
    quizParticipants: 'Hráči kvízu',
    quizAvgScore: 'Priemer skóre',
    questions: 'Otázky z publika',
    messages: 'Správy v chate',
    checkpoints: 'Checkpointy',
    checkpoint: 'Checkpoint',
    checkins: 'Check-iny',
    downloadCsv: 'Stiahnuť CSV',
    refresh: 'Obnoviť',
    noCheckpoints: 'Zatiaľ žiadne checkpointy.',
    loading: 'Načítavam…',
    errorGeneric: 'Niečo sa pokazilo. Skúste to znova.',
    notFound: 'Podujatie nenájdené.',
  },
  de: {
    title: 'Statistiken',
    pickEvent: 'Veranstaltung',
    signInNeeded: 'Nur für Admins — melden Sie sich mit einem Admin-Konto an.',
    emailLabel: 'E-Mail',
    sendLink: 'Anmelde-Link senden',
    linkSent: 'Prüfen Sie Ihr Postfach und kehren Sie dann hierher zurück.',
    devLogin: 'Dev-Login',
    notAdmin: 'Angemeldet, aber diese Seite ist für Admins.',
    registered: 'Registriert',
    checkedIn: 'Eingecheckt',
    quizParticipants: 'Quiz-Spieler',
    quizAvgScore: 'Ø Quiz-Score',
    questions: 'Live-Fragen',
    messages: 'Chat-Nachrichten',
    checkpoints: 'Checkpoints',
    checkpoint: 'Checkpoint',
    checkins: 'Check-ins',
    downloadCsv: 'CSV herunterladen',
    refresh: 'Aktualisieren',
    noCheckpoints: 'Noch keine Checkpoints.',
    loading: 'Lädt…',
    errorGeneric: 'Etwas ist schiefgelaufen. Bitte erneut versuchen.',
    notFound: 'Veranstaltung nicht gefunden.',
  },
};

const L = getLang();
const T = translator(DICT, L);

const main = document.getElementById('main');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function tile(label, value) {
  return `<div class="tile"><span class="label">${esc(label)}</span><span class="value">${esc(value)}</span></div>`;
}

function renderError(text) {
  main.innerHTML = `<div class="card"><p class="muted">${esc(text)}</p><a class="btn block" href="/hub.html">Hub</a></div>`;
}

function renderLogin() {
  main.innerHTML = `
    <div class="card login">
      <p class="muted">${esc(T('signInNeeded'))}</p>
      <form id="loginform" class="login-form">
        <input type="email" name="email" placeholder="${esc(T('emailLabel'))}" autocomplete="email" inputmode="email" required>
        <button class="btn primary block" type="submit">${esc(T('sendLink'))}</button>
      </form>
      <div id="loginmsg" class="small" role="status" style="min-height:18px"></div>
      <button id="devbtn" class="btn block" hidden>🛠 ${esc(T('devLogin'))}</button>
      <a class="btn block" href="/">Evvy</a>
    </div>`;
  const form = document.getElementById('loginform');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const m = document.getElementById('loginmsg');
    if (!isEmail(form.email.value)) { m.textContent = T('errorGeneric'); return; }
    try {
      await api('/api/auth/request', { method: 'POST', body: { email: form.email.value.trim() } });
      m.textContent = T('linkSent');
    } catch {
      m.textContent = T('errorGeneric');
    }
  };
  devLoginAvailable().then((ok) => {
    if (!ok) return;
    const btn = document.getElementById('devbtn');
    btn.hidden = false;
    btn.onclick = async () => {
      try {
        await devLogin(isEmail(form.email.value) ? form.email.value.trim() : 'admin@example.com', 'admin');
        location.reload();
      } catch {
        document.getElementById('loginmsg').textContent = T('errorGeneric');
      }
    };
  });
}

function renderStats(slug, stats) {
  const cps = stats.perCheckpoint ?? [];
  main.innerHTML = `
    <label class="small" for="eventpick">${esc(T('pickEvent'))}</label>
    <select id="eventpick"></select>

    <div class="tiles">
      ${tile(T('registered'), stats.registered ?? 0)}
      ${tile(T('checkedIn'), stats.checkedIn ?? 0)}
      ${tile(T('quizParticipants'), stats.quiz?.participants ?? 0)}
      ${tile(T('quizAvgScore'), stats.quiz?.avgScore ?? 0)}
      ${tile(T('questions'), stats.questions ?? 0)}
      ${tile(T('messages'), stats.messages ?? 0)}
    </div>

    <div class="card">
      <h3>${esc(T('checkpoints'))}</h3>
      ${cps.length === 0 ? `<p class="muted">${esc(T('noCheckpoints'))}</p>` : `
      <table class="stat-table">
        <thead><tr><th>${esc(T('checkpoint'))}</th><th style="text-align:right">${esc(T('checkins'))}</th></tr></thead>
        <tbody>
          ${cps.map((cp) => `<tr><td>${esc(cp.name)}</td><td class="num">${esc(cp.count ?? 0)}</td></tr>`).join('')}
        </tbody>
      </table>`}
    </div>

    <div class="row wrap">
      <a class="btn primary" href="/api/events/${encodeURIComponent(slug)}/stats.csv" download>${esc(T('downloadCsv'))}</a>
      <button id="refreshbtn" class="btn">${esc(T('refresh'))}</button>
    </div>`;

  const pick = document.getElementById('eventpick');
  api('/api/events').then((events) => {
    pick.innerHTML = events
      .map((e) => `<option value="${esc(e.slug)}" ${e.slug === slug ? 'selected' : ''}>${esc(e.name)}</option>`)
      .join('');
    pick.onchange = () => {
      location.href = `/stats.html?event=${encodeURIComponent(pick.value)}`;
    };
  }).catch(() => { pick.hidden = true; });

  document.getElementById('refreshbtn').onclick = loadStats;
}

async function loadStats() {
  main.innerHTML = `<p class="muted">${esc(T('loading'))}</p>`;
  let slug = new URLSearchParams(location.search).get('event');
  try {
    if (!slug) {
      const events = await api('/api/events');
      slug = events[0]?.slug;
      if (!slug) return renderError(T('notFound'));
    }
    const stats = await api(`/api/events/${encodeURIComponent(slug)}/stats`);
    renderStats(slug, stats);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return renderError(T('notFound'));
    renderError(err.message || T('errorGeneric'));
  }
}

async function boot() {
  document.title = `Evvy — ${T('title')}`;
  document.getElementById('pageTitle').textContent = T('title');
  const langBtn = document.getElementById('langBtn');
  langBtn.textContent = L.toUpperCase();
  langBtn.onclick = () => {
    const next = nextLang(L);
    setLang(next);
    location.reload();
  };

  let user = null;
  try { user = await getSession(); } catch { /* treated as logged out */ }
  if (!user) return renderLogin();
  if (user.role !== 'admin') return renderError(T('notAdmin'));
  await loadStats();
}

boot();
