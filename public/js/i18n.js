/* Evvy i18n — EN/SK/DE strings shared by the app, login, hub and admin UI.
   Static pages mark elements with [data-i18n] and call applyI18n(lang). */

import { ATTENDEE_I18N } from './i18n/attendee.js';

export const I18N = {
  en: { home: 'Home', agenda: 'Agenda', map: 'Map', ask: 'Ask', me: 'Me', now: 'Happening now', next: 'Up next', before: 'Before event', live: 'Live', after: 'After event',
    countdown: 'Event starts in', planDay: 'Plan your day', mine: 'My agenda', all: 'All', add: 'Add to my agenda', remove: 'Remove from my agenda',
    conflict: 'Time clash with', parallel: 'Parallel — pick one', minLeft: 'min left', startsIn: 'starts in', min: 'min', room: 'Room', speakers: 'Speakers',
    route: 'Show route', checkin: 'Check in', checkedIn: 'Checked in', qa: 'Live Q&A', ask_q: 'Ask a question…', send: 'Send', captions: 'Live captions',
    react: 'React', slides: 'Slides', slidesAfter: 'Available after the session', download: 'Download', rate: 'Rate this session', crowd: 'Room pulse',
    full: 'Almost full', busy: 'Busy', calm: 'Plenty of space', suggest: 'Smart tip', concierge: 'Event concierge', conciergeHint: 'Ask anything — in English, Slovak or German.',
    connect: 'Smart networking', interests: 'Your interests', matches: 'People you should meet', meetAt: 'Suggested meetup', recap: 'Your personal recap',
    attended: 'sessions attended', photos: 'Event photos', feedback: 'Overall feedback', ics: 'Add my agenda to calendar', organizer: 'Organizer', practical: 'Practical info',
    wifi: 'Wi-Fi', help: 'Help desk', nothing: 'Nothing running right now.', you: 'You are here',
    signIn: 'Sign in', signOut: 'Sign out', email: 'Email', loginTitle: 'Sign in to Evvy', loginHint: 'We will email you a one-time sign-in link.',
    checkEmail: 'Check your inbox — the sign-in link is on its way.', loginError: 'Enter a valid email address.', sending: 'Sending…',
    devLogin: 'Dev login', welcome: 'Your companion for the event — no app needed.', signedInAs: 'Signed in as',
    hubTitle: 'Evvy hub', hubHint: 'One link for everything at the event.', openApp: 'Open app', admin: 'Admin',
    adminTitle: 'Event admin', adminHint: 'Create events, edit the JSON config, publish.', createEvent: 'Create event', name: 'Name', slug: 'Slug',
    date: 'Date', create: 'Create', published: 'Published', draft: 'Draft', publish: 'Publish', unpublish: 'Unpublish', saveConfig: 'Save config',
    editConfig: 'Edit config', configSaved: 'Config saved ✓', jsonError: 'Invalid JSON', adminOnly: 'Admins only — sign in with an admin account.',
    goLogin: 'Go to sign in', backToHub: 'Hub', loading: 'Loading…', created: 'Event created ✓', statusPublished: 'Published ✓', statusDraft: 'Moved back to draft ✓',
    hubAttendees: 'Attendees', hubStaff: 'Staff', hubOrganisers: 'Organisers',
    subRegister: 'Ticket + QR code', subLive: 'Q&A, reactions, announcements', subQuiz: 'Live quiz and polls', subChat: 'Event channels', subAssistant: 'Ask the event AI', subMap: 'Floor plan and rooms',
    subScan: 'Scan attendee tickets', subBigscreen: 'Projector view for quiz results', subStats: 'Check-ins and engagement', subAdmin: 'Events and config', subAiAdmin: 'Draft agendas, quizzes, pages' },
  sk: { home: 'Domov', agenda: 'Program', map: 'Mapa', ask: 'Opýtaj sa', me: 'Ja', now: 'Práve prebieha', next: 'Nasleduje', before: 'Pred podujatím', live: 'Naživo', after: 'Po podujatí',
    countdown: 'Podujatie začína o', planDay: 'Naplánujte si deň', mine: 'Môj program', all: 'Všetko', add: 'Pridať do programu', remove: 'Odobrať z programu',
    conflict: 'Časový konflikt s', parallel: 'Paralelne — vyberte jednu', minLeft: 'min zostáva', startsIn: 'začína o', min: 'min', room: 'Miestnosť', speakers: 'Rečníci',
    route: 'Ukázať cestu', checkin: 'Check-in', checkedIn: 'Prihlásený', qa: 'Otázky naživo', ask_q: 'Opýtajte sa…', send: 'Odoslať', captions: 'Živé titulky',
    react: 'Reagovať', slides: 'Prezentácia', slidesAfter: 'Dostupné po prednáške', download: 'Stiahnuť', rate: 'Ohodnoťte prednášku', crowd: 'Obsadenosť',
    full: 'Takmer plné', busy: 'Rušné', calm: 'Dosť miesta', suggest: 'Tip', concierge: 'Asistent podujatia', conciergeHint: 'Pýtajte sa po anglicky, slovensky alebo nemecky.',
    connect: 'Networking', interests: 'Vaše záujmy', matches: 'Ľudia, ktorých by ste mali spoznať', meetAt: 'Navrhované stretnutie', recap: 'Váš osobný súhrn',
    attended: 'navštívených sekcií', photos: 'Fotky', feedback: 'Celkové hodnotenie', ics: 'Pridať program do kalendára', organizer: 'Organizátor', practical: 'Praktické info',
    wifi: 'Wi-Fi', help: 'Infopult', nothing: 'Momentálne nič neprebieha.', you: 'Tu ste',
    signIn: 'Prihlásiť sa', signOut: 'Odhlásiť sa', email: 'E-mail', loginTitle: 'Prihláste sa do Evvy', loginHint: 'Posleme vám e-mailom jednorazový prihlasovací odkaz.',
    checkEmail: 'Skontrolujte e-mail — prihlasovací odkaz je na ceste.', loginError: 'Zadajte platnú e-mailovú adresu.', sending: 'Odosielam…',
    devLogin: 'Dev prihlásenie', welcome: 'Váš sprievodca podujatím — bez inštalácie.', signedInAs: 'Prihlásený ako',
    hubTitle: 'Evvy rozbočovač', hubHint: 'Jeden odkaz na všetko na podujatí.', openApp: 'Otvoriť appku', admin: 'Admin',
    adminTitle: 'Administrácia podujatí', adminHint: 'Vytvárajte podujatia, upravujte JSON konfiguráciu, publikujte.', createEvent: 'Vytvoriť podujatie', name: 'Názov', slug: 'Slug',
    date: 'Dátum', create: 'Vytvoriť', published: 'Publikované', draft: 'Koncept', publish: 'Publikovať', unpublish: 'Zrušiť publikovanie', saveConfig: 'Uložiť konfiguráciu',
    editConfig: 'Upraviť konfiguráciu', configSaved: 'Konfigurácia uložená ✓', jsonError: 'Neplatný JSON', adminOnly: 'Len pre administrátorov — prihláste sa admin účtom.',
    goLogin: 'Na prihlásenie', backToHub: 'Rozbočovač', loading: 'Načítavam…', created: 'Podujatie vytvorené ✓', statusPublished: 'Publikované ✓', statusDraft: 'Vrátené na koncept ✓',
    hubAttendees: 'Návštevníci', hubStaff: 'Personál', hubOrganisers: 'Organizátori',
    subRegister: 'Vstupenka + QR kód', subLive: 'Otázky, reakcie, oznamy', subQuiz: 'Kvíz a hlasovania naživo', subChat: 'Kanály podujatia', subAssistant: 'Opýtajte sa AI asistenta', subMap: 'Mapa a miestnosti',
    subScan: 'Skenovanie vstupeniek', subBigscreen: 'Premietanie výsledkov kvízu', subStats: 'Check-iny a aktivita', subAdmin: 'Podujatia a konfigurácia', subAiAdmin: 'Návrhy programu, kvízov a stránok' },
  de: { home: 'Start', agenda: 'Programm', map: 'Karte', ask: 'Fragen', me: 'Ich', now: 'Läuft gerade', next: 'Als Nächstes', before: 'Vor dem Event', live: 'Live', after: 'Nach dem Event',
    countdown: 'Das Event beginnt in', planDay: 'Tag planen', mine: 'Mein Programm', all: 'Alle', add: 'Zu meinem Programm', remove: 'Entfernen',
    conflict: 'Zeitkonflikt mit', parallel: 'Parallel — eine wählen', minLeft: 'Min übrig', startsIn: 'beginnt in', min: 'Min', room: 'Raum', speakers: 'Sprecher',
    route: 'Route zeigen', checkin: 'Einchecken', checkedIn: 'Eingecheckt', qa: 'Live-Fragen', ask_q: 'Frage stellen…', send: 'Senden', captions: 'Live-Untertitel',
    react: 'Reagieren', slides: 'Folien', slidesAfter: 'Nach der Session verfügbar', download: 'Herunterladen', rate: 'Session bewerten', crowd: 'Raumauslastung',
    full: 'Fast voll', busy: 'Belebt', calm: 'Viel Platz', suggest: 'Tipp', concierge: 'Event-Concierge', conciergeHint: 'Fragen Sie auf Englisch, Slowakisch oder Deutsch.',
    connect: 'Smart Networking', interests: 'Ihre Interessen', matches: 'Diese Leute sollten Sie treffen', meetAt: 'Vorgeschlagenes Treffen', recap: 'Ihre persönliche Zusammenfassung',
    attended: 'Sessions besucht', photos: 'Eventfotos', feedback: 'Gesamtfeedback', ics: 'Programm in Kalender', organizer: 'Organisator', practical: 'Praktische Infos',
    wifi: 'WLAN', help: 'Helpdesk', nothing: 'Gerade läuft nichts.', you: 'Sie sind hier',
    signIn: 'Anmelden', signOut: 'Abmelden', email: 'E-Mail', loginTitle: 'Bei Evvy anmelden', loginHint: 'Wir senden Ihnen einen Einmal-Link per E-Mail.',
    checkEmail: 'Schauen Sie in Ihr Postfach — der Anmelde-Link ist unterwegs.', loginError: 'Geben Sie eine gültige E-Mail-Adresse ein.', sending: 'Wird gesendet…',
    devLogin: 'Dev-Login', welcome: 'Ihr Begleiter für das Event — ohne App.', signedInAs: 'Angemeldet als',
    hubTitle: 'Evvy-Hub', hubHint: 'Ein Link für alles auf dem Event.', openApp: 'App öffnen', admin: 'Admin',
    adminTitle: 'Event-Verwaltung', adminHint: 'Events anlegen, JSON-Konfiguration bearbeiten, veröffentlichen.', createEvent: 'Event anlegen', name: 'Name', slug: 'Slug',
    date: 'Datum', create: 'Anlegen', published: 'Veröffentlicht', draft: 'Entwurf', publish: 'Veröffentlichen', unpublish: 'Zurückziehen', saveConfig: 'Konfiguration speichern',
    editConfig: 'Konfiguration bearbeiten', configSaved: 'Konfiguration gespeichert ✓', jsonError: 'Ungültiges JSON', adminOnly: 'Nur für Admins — melden Sie sich mit einem Admin-Konto an.',
    goLogin: 'Zur Anmeldung', backToHub: 'Hub', loading: 'Lädt…', created: 'Event angelegt ✓', statusPublished: 'Veröffentlicht ✓', statusDraft: 'Zurück zum Entwurf ✓',
    hubAttendees: 'Teilnehmer', hubStaff: 'Team', hubOrganisers: 'Organisatoren',
    subRegister: 'Ticket + QR-Code', subLive: 'Fragen, Reaktionen, Durchsagen', subQuiz: 'Live-Quiz und Umfragen', subChat: 'Event-Kanäle', subAssistant: 'Fragen Sie den Event-Assistenten', subMap: 'Grundriss und Räume',
    subScan: 'Tickets scannen', subBigscreen: 'Projektion der Quiz-Ergebnisse', subStats: 'Check-ins und Aktivität', subAdmin: 'Events und Konfiguration', subAiAdmin: 'Entwürfe für Agenda, Quiz und Seiten' }
};

for (const [lang, dict] of Object.entries(ATTENDEE_I18N)) Object.assign(I18N[lang] ??= {}, dict);

export const LANGS = ['en', 'sk', 'de'];

export function t(lang, key) {
  return (I18N[lang] || I18N.en)[key] ?? I18N.en[key] ?? key;
}

export function normalizeLang(value) {
  return LANGS.includes(value) ? value : 'en';
}

// For static pages (hub.html, admin.html): fills [data-i18n] and wires
// [data-setlang] buttons to switch and remember the language.
export function applyI18n(lang) {
  const cur = normalizeLang(lang);
  document.documentElement.lang = cur;
  for (const el of document.querySelectorAll('[data-i18n]')) {
    el.textContent = t(cur, el.dataset.i18n);
  }
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
    el.setAttribute('placeholder', t(cur, el.dataset.i18nPlaceholder));
  }
  for (const el of document.querySelectorAll('[data-setlang]')) {
    el.classList.toggle('on', el.dataset.setlang === cur);
    el.onclick = () => {
      saveLang(el.dataset.setlang);
      applyI18n(el.dataset.setlang);
    };
  }
}

/* One shared storage key (plain string) for every page. The old task-04 key
   stored JSON — it is read once for migration, then removed. */
const KEY = 'evvy:lang';
const LEGACY_KEY = 'ek:lang'; // old task-04 key, migrated away below

function saveLang(lang) {
  try {
    localStorage.setItem(KEY, lang);
    localStorage.removeItem(LEGACY_KEY);
  } catch (e) { /* ignore */ }
}

// Reads the stored language or migrates the legacy task-04 JSON key once.
// Returns null when nothing (valid) is stored.
function readStoredLang() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && LANGS.includes(saved)) return saved;
    const legacy = localStorage.getItem(LEGACY_KEY);
    if (legacy) {
      const lang = normalizeLang(JSON.parse(legacy));
      saveLang(lang);
      return lang;
    }
  } catch (e) { /* storage unavailable or unparsable — fall through */ }
  return null;
}

export function storedLang() {
  return readStoredLang() ?? 'en';
}

/* --- helpers for subpages (register, scan) — merged from task 05 --- */

export function getLang() {
  const saved = readStoredLang();
  if (saved) return saved;
  const nav = String(navigator.language || 'en').slice(0, 2).toLowerCase();
  return LANGS.includes(nav) ? nav : 'en';
}

export function setLang(lang) {
  if (!LANGS.includes(lang)) return;
  saveLang(lang);
  document.documentElement.lang = lang;
}

export function nextLang(lang) {
  return LANGS[(LANGS.indexOf(lang) + 1) % LANGS.length];
}

/* dict: { en: {...}, sk: {...}, de: {...} } — returns a callable proxy: both
   T('key') and T.key work (stats.js calls it like a function, checkin.js /
   map.js like a map), chosen language over EN, unknown keys fall back to the
   key name itself. */
export function translator(dict, lang) {
  const l = LANGS.includes(lang) ? lang : 'en';
  const merged = { ...dict.en, ...dict[l] };
  const fn = (key) => (key in merged ? merged[key] : String(key));
  return new Proxy(fn, {
    get: (target, prop) => (typeof prop === 'string' ? target(prop) : target[prop]),
  });
}

/* fetch helper: JSON in/out, throws {status, code} on error responses. */
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON (e.g. PNG) */ }
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.error;
    throw err;
  }
  return data;
}
