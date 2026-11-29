/* Evvy — zero-install event companion. Vanilla JS ES modules, no build step.
   main.js boots the app directly (Attendee Mode at / — no login gate since
   task 14; sign-in is an optional header button), whose config comes from
   the API (/api/events, then /api/events/:slug/config) with public/event.js
   kept only as an offline fallback / import sample. Personal agenda extras
   (Plan A/B, notes, filters, speaker sheets, materials) live in
   public/js/attendee/*.js. */

import { api, ApiError } from './api.js';
import { getSession, requestMagicLink, devLogin, devLoginAvailable, logout as authLogout, isEmail } from './auth.js';
import { I18N, storedLang, translator } from './i18n.js';
import { LIFECYCLE_I18N } from './i18n/lifecycle.js'; // task 19: preview ribbon strings
import { applyAccent } from './accent.js';
import { esc, initials } from './attendee/util.js';
import {
  readLocalAgenda, writeLocalAgenda, loadServerAgenda, putAgendaItem, deleteAgendaItem, mergeGuestAgenda,
} from './attendee/agenda.js';
import { BLOCKS, emptyFilters, isFiltering, matches, filterOptions } from './attendee/filters.js';
import { speakerById, speakerSheetHTML } from './attendee/speakers.js';
import { loadMaterials } from './attendee/materials.js';
import { downloadBlob, downloadICS } from './attendee/ics.js';
import { isOnline } from './offline.js'; // also wires the offline banner (task 17)
import { DICT as TRANSCRIBE_I18N } from './i18n/transcribe.js'; // task 30: recording notice + replay link
import './pwa.js'; // registers /sw.js so / keeps working offline (task 17)

// ---------- storage (safe) ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('ek:' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ek:' + k, JSON.stringify(v)); } catch { /* private mode */ } }
};

// ---------- state ----------
let CFG = null;
const S = {
  user: null,
  eventSlug: null,
  tab: 'home',
  lang: storedLang(),
  clock: 10 * 60 + 20,           // demo minutes since midnight on event day
  live: false,                   // follow real clock
  agenda: {},                    // session id -> { plan: 'A'|'B', note } (server or localStorage)
  saved: [],                     // ids currently in the personal agenda (derived from S.agenda)
  checked: store.get('checked', []),
  interests: store.get('interests', ['ai', 'cloud']),
  filterMine: false,
  filters: emptyFilters(),       // schedule filters (block/track/topic/speaker)
  detail: null,
  speaker: null,                 // speaker profile sheet (task 14)
  materials: {},                 // session id -> materials list (task 20 slot; absent = hidden)
  mapTarget: null,
  chat: [],
  questions: { main: [{ t: 'How will AI change network operations by 2030?', v: 14, me: false }, { t: 'What are the next steps after today?', v: 6, me: false }] },
  reactions: {},
  ratings: store.get('ratings', {}),
  overall: store.get('overall', 0),
  capLang: 'en',
  capIdx: 0,
  organizer: false,
  preview: false,                // task 19: ?preview=1 ribbon
  pushed: [],
  recState: null,                // task 30: { recording, replay } for the open session sheet
  toast: null
};
// Callable-proxy translators: T('key') and T.key both work (task 27 unify).
// `let` — rebound whenever the language changes (login form + in-app switch).
let T = translator(I18N, S.lang);
let TP = translator(LIFECYCLE_I18N, S.lang); // task 19 dict
let TT = translator(TRANSCRIBE_I18N, S.lang); // task 30 dict

// ---------- helpers ----------
const toMin = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
const fmt = (m) => Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0');
const room = (id) => CFG.rooms.find((r) => r.id === id) || { name: id, capacity: 100, x: 0, y: 0, w: 10, h: 10 };
const sessions = () => (CFG?.sessions ?? []).map((s) => ({ ...s, s: toMin(s.start), e: toMin(s.end) })).sort((a, b) => a.s - b.s);
const sess = (id) => sessions().find((s) => s.id === id);
const now = () => S.clock;
const dayStart = () => Math.min(...sessions().map((s) => s.s));
const dayEnd = () => Math.max(...sessions().map((s) => s.e));
const phase = () => (now() < dayStart() ? 'before' : now() >= dayEnd() ? 'after' : 'live');
const isLive = (s) => now() >= s.s && now() < s.e;
const persist = () => { store.set('checked', S.checked); store.set('interests', S.interests); store.set('lang', S.lang); store.set('ratings', S.ratings); store.set('overall', S.overall); };
const set = (patch) => { Object.assign(S, patch); if (patch.agenda) S.saved = Object.keys(patch.agenda); persist(); render(); };
const toast = (msg) => { S.toast = msg; render(); clearTimeout(toast._t); toast._t = setTimeout(() => { S.toast = null; render(); }, 2600); };

// ---------- personal agenda (task 14) ----------
// Guests: localStorage. Signed-in users: server rows via /api/events/:slug/
// agenda — the local map is optimistic and corrected from the response.
function applyAgenda(map) {
  S.agenda = map;
  S.saved = Object.keys(map);
  if (!S.user) writeLocalAgenda(map);
}

async function saveAgendaItem(id, item, kind) {
  const clean = { plan: item?.plan === 'B' ? 'B' : 'A', note: String(item?.note ?? '').slice(0, 2000) };
  applyAgenda({ ...S.agenda, [id]: clean });
  if (S.user) {
    try {
      const savedItem = await putAgendaItem(S.eventSlug, id, clean);
      applyAgenda({ ...S.agenda, [id]: savedItem });
    } catch {
      toast(T('saveFailed'));
      return;
    }
  }
  if (kind === 'note') { toast(T('noteSaved')); return; }
  if (kind === 'silent') return;
  const cf = conflicts(id);
  if (cf.length) toast(`${T('conflict')}: ${cf.map((x) => x.title).join(', ')} — ${T('planBHint')}`);
  else toast(clean.plan === 'B' ? T('planBSaved') : '★ ' + T('mine'));
}

async function removeAgendaItem(id) {
  const map = { ...S.agenda };
  delete map[id];
  applyAgenda(map);
  if (S.user) {
    try { await deleteAgendaItem(S.eventSlug, id); } catch { toast(T('saveFailed')); }
  } else toast('—');
}

// Simulated live occupancy: base demand from tags + saves, deterministic wobble by minute.
function occupancy(s) {
  const r = room(s.room);
  if (!isLive(s) && !(s.s - now() > 0 && s.s - now() <= 15)) return 0;
  const demand = { main: 0.93, b1: 0.97, b2: 0.55, lunch: 0.7 }[s.id] || 0.6;
  const ramp = isLive(s) ? 1 : 0.35;
  const wobble = Math.sin((now() + s.id.length * 7) / 3) * 0.04;
  return Math.max(0, Math.min(1, demand * ramp + wobble)) * (r.capacity ? 1 : 0);
}
const crowdLabel = (o) => (o > 0.88 ? T('full') : o > 0.6 ? T('busy') : T('calm'));
const crowdTag = (o) => (o > 0.88 ? 'warn' : o > 0.6 ? '' : 'ok');

function conflicts(id) {
  const a = sess(id); if (!a) return [];
  return S.saved.filter((x) => x !== id).map(sess).filter((b) => b && b.s < a.e && a.s < b.e);
}
function score(s) { return s.tags.filter((x) => S.interests.includes(x)).length; }

// ---------- brand ----------
const LOGO = `<span class="logo" aria-hidden="true">E</span>`;

// ---------- icons ----------
const ICON = {
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  agenda: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  map: '<path d="M9 4l-6 2v14l6-2 6 2 6-2V4l-6 2-6-2zM9 4v14M15 6v14"/>',
  ask: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/><path d="M9 10h6M9 14h4"/>',
  me: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'
};
const svg = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;

// ---------- login screen ----------
async function renderLogin() {
  document.documentElement.lang = S.lang;
  const invalid = new URLSearchParams(location.search).get('login') === 'invalid';
  document.getElementById('app').innerHTML = `
    <div class="shell">
      <header class="top">
        <div class="top-row">
          <div class="brand">${LOGO}<span class="brandname">Evvy</span></div>
          <button class="hbtn" data-act="lang" aria-label="Change language">${S.lang.toUpperCase()}</button>
        </div>
        <div class="phase">${esc(T('welcome'))}</div>
      </header>
      <main id="main">
        ${invalid ? `<div class="card warn"><span class="small">${esc(T('loginError'))}</span></div>` : ''}
        <div class="card login">
          <h2 style="margin:0">${esc(T('loginTitle'))}</h2>
          <p class="muted">${esc(T('loginHint'))}</p>
          <form id="loginform" class="login-form">
            <label for="loginemail">${esc(T('email'))}</label>
            <input id="loginemail" type="email" name="email" autocomplete="email" inputmode="email" required>
            <button class="btn primary block" type="submit">${esc(T('signIn'))}</button>
          </form>
          <div id="loginmsg" class="small" role="status"></div>
          <button id="devlogin" class="btn block" hidden>🛠 ${esc(T('devLogin'))}</button>
        </div>
        <a class="btn block" href="/hub.html">${esc(T('hubTitle'))}</a>
      </main>
    </div>`;

  document.querySelector('[data-act="lang"]').onclick = () => {
    const ls = ['en', 'sk', 'de'];
    S.lang = ls[(ls.indexOf(S.lang) + 1) % ls.length];
    T = translator(I18N, S.lang);
    TP = translator(LIFECYCLE_I18N, S.lang);
    TT = translator(TRANSCRIBE_I18N, S.lang);
    store.set('lang', S.lang);
    renderLogin();
  };

  const form = document.getElementById('loginform');
  const emailInput = document.getElementById('loginemail');
  const msg = document.getElementById('loginmsg');
  const submit = form.querySelector('button[type=submit]');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const email = emailInput.value;
    if (!isEmail(email)) { msg.textContent = T('loginError'); return; }
    submit.disabled = true; submit.textContent = T('sending');
    try {
      await requestMagicLink(email);
      msg.textContent = T('checkEmail');
      form.hidden = true;
    } catch (err) {
      msg.textContent = err instanceof ApiError && err.status === 429 ? T('loginError') : T('loginError');
      submit.disabled = false; submit.textContent = T('signIn');
    }
  };

  // "Dev login" only appears when the dev backdoor is actually enabled.
  if (await devLoginAvailable()) {
    const btn = document.getElementById('devlogin');
    btn.hidden = false;
    btn.onclick = async () => {
      const email = isEmail(emailInput.value) ? emailInput.value.trim() : 'att@example.com';
      btn.disabled = true;
      try {
        await devLogin(email);
        location.href = '/';
      } catch {
        btn.disabled = false;
        msg.textContent = 'Dev login failed';
      }
    };
  }
}

// ---------- config loading (API first, event.js as fallback) ----------
async function fetchEventConfig() {
  // AC: main.js fetches /api/events, then /api/events/:slug/config.
  // Task 19 preview (?e=<slug>&preview=1): drafts are hidden from the public
  // list, so admins/staff fetch the config directly with the preview flag.
  const params = new URLSearchParams(location.search);
  if (params.get('preview') === '1' && params.get('e')) {
    try {
      const previewConfig = await api(`/api/events/${encodeURIComponent(params.get('e'))}/config?preview=1`);
      S.eventSlug = params.get('e');
      return previewConfig;
    } catch { /* fall back to the normal published flow */ }
  }
  const events = await api('/api/events');
  if (!Array.isArray(events) || events.length === 0) return null;
  const wanted = new URLSearchParams(location.search).get('e');
  const event = events.find((e) => e.slug === wanted) ?? events[0];
  const config = await api(`/api/events/${encodeURIComponent(event.slug)}/config`);
  S.eventSlug = event.slug;
  return config;
}

async function loadConfig() {
  const override = store.get('config', null); // organizer "Apply" (local preview)
  if (override) { CFG = override; return; }
  try {
    CFG = (await fetchEventConfig()) ?? window.EVENT_CONFIG ?? null;
    // Remember the real config so an offline revisit shows it, not the demo.
    if (CFG?.event) store.set('lastconfig', { slug: S.eventSlug, config: CFG });
  } catch {
    // Offline: the service worker serves /api/events/:slug/config from cache,
    // but the /api/events list is live-only — fall back to the last real
    // config, then to the bundled demo (public/event.js).
    const saved = store.get('lastconfig', null);
    CFG = saved?.config ?? window.EVENT_CONFIG ?? null;
    if (saved?.slug) S.eventSlug = saved.slug;
  }
}

// ---------- header ----------
function viewHeader() {
  const ph = phase();
  const ann = CFG.announcements.concat(S.pushed).filter((a) => toMin(a.at) <= now()).sort((a, b) => toMin(b.at) - toMin(a.at))[0];
  const who = S.user?.name || S.user?.email || '';
  return `
    <header class="top">
      <div class="top-row">
        <div class="brand">${LOGO}<span class="brandname">Evvy</span></div>
        <div class="row" style="gap:6px">
          <button class="hbtn" data-act="lang" aria-label="Change language">${S.lang.toUpperCase()}</button>
          ${S.user
            ? `<button class="hbtn" data-act="logout" aria-label="${esc(T('signOut'))}">${esc(T('signOut'))}</button>`
            : `<button class="hbtn" data-act="login" aria-label="${esc(T('signIn'))}">${esc(T('signIn'))}</button>`}
        </div>
      </div>
      <div><div class="eyebrow">${esc(CFG.event.dateLabel ?? CFG.event.date ?? '')} · ${esc(typeof CFG.event.venue === 'string' ? CFG.event.venue : CFG.event.venue?.name ?? CFG.event.venue?.address ?? '')}</div><div class="title">${esc(CFG.event.name)}</div></div>
      <div class="phase"><span class="dot ${ph === 'live' ? 'pulse' : ''}"></span>${T(ph)} · ${fmt(now())}${who ? ` · ${esc(T('signedInAs'))} ${esc(who)}` : ''}</div>
    </header>
    ${ann ? `<div class="ticker" role="status"><span aria-hidden="true">●</span>${esc(ann.text)}</div>` : ''}`;
}

function sessionItem(s, opts = {}) {
  const saved = S.saved.includes(s.id);
  const cf = saved && conflicts(s.id).length;
  const live = isLive(s);
  const o = occupancy(s);
  const rec = score(s) > 0 && !saved && s.e > now();
  return `<button class="item ${saved ? 'saved' : ''} ${cf ? 'conflict' : ''}" data-act="open" data-id="${s.id}">
    <span class="row between small muted"><span>${s.start}–${s.end}</span>
      <span class="row" style="gap:4px">${live ? `<span class="tag acc">LIVE</span>` : ''}${saved ? '<span class="tag">★</span>' : ''}${saved && S.agenda[s.id]?.plan === 'B' ? `<span class="tag">${esc(T('planB'))}</span>` : ''}${rec ? `<span class="tag ok">${S.lang === 'en' ? 'For you' : S.lang === 'sk' ? 'Pre vás' : 'Für Sie'}</span>` : ''}${cf ? `<span class="tag warn">!</span>` : ''}</span></span>
    <strong>${esc(s.title)}</strong>
    <span class="muted">${esc(room(s.room).name)}${s.speakers.length ? ' · ' + s.speakers.map((id) => esc((CFG.speakers.find((p) => p.id === id) || {}).name)).join(', ') : ''}</span>
    ${opts.crowd && o ? `<span class="meter"><span class="bar"><span style="width:${Math.round(o * 100)}%"></span></span><span class="tag ${crowdTag(o)}">${crowdLabel(o)} ${Math.round(o * 100)}%</span></span>` : ''}
  </button>`;
}

function viewHome() {
  const ph = phase();
  const all = sessions();
  if (ph === 'before') {
    const diff = dayStart() - now();
    const mineList = all.filter((s) => S.saved.includes(s.id));
    const clashes = mineList.filter((s) => conflicts(s.id).length);
    return `
    ${!S.user ? `<div class="card flat"><span class="small muted">${esc(T('guestHint'))}</span></div>` : ''}
    <div class="card hero" style="align-items:flex-start">
      <span class="muted">${T('countdown')}</span>
      <span class="huge">${Math.floor(diff / 60)}h ${diff % 60}m</span>
      <span class="small">${esc(room(all[0].room).name)} · ${all[0].start}</span>
    </div>
    <h2>${T('planDay')}</h2>
    ${clashes.length ? `<div class="card warn"><strong>${T('conflict')}…</strong><p class="small">${clashes.map((s) => esc(s.title)).join(' / ')} — ${S.lang === 'en' ? 'keep one, we will remind you at the right time.' : S.lang === 'sk' ? 'nechajte jednu, pripomenieme vám ju.' : 'behalten Sie eine.'}</p></div>` : ''}
    <div class="stack">${all.map((s) => sessionItem(s)).join('')}</div>
    <button class="btn primary block" data-act="ics">${T('ics')}</button>
    ${practical()}`;
  }
  if (ph === 'after') return viewRecap();

  const live = all.filter(isLive);
  const next = all.filter((s) => s.s > now()).slice(0, 3);
  const tip = smartTip(live, next);
  return `
    ${!S.user ? `<div class="card flat"><span class="small muted">${esc(T('guestHint'))}</span></div>` : ''}
    <h2>${T('now')}</h2>
    ${live.length ? live.map((s) => {
      const o = occupancy(s); const pct = Math.round(((now() - s.s) / (s.e - s.s)) * 100);
      const mine = S.saved.includes(s.id);
      return `<button class="item ${mine ? 'now' : ''}" data-act="open" data-id="${s.id}">
        <span class="row between"><span class="live">● LIVE · ${s.e - now()} ${T('minLeft')}</span><span class="muted">${s.start}–${s.end}</span></span>
        <span class="big">${esc(s.title)}</span>
        <span class="muted">${esc(room(s.room).name)} ${mine ? '· ★ ' + T('mine') : ''}</span>
        <span class="bar"><span style="width:${pct}%"></span></span>
        <span class="meter"><span>${T('crowd')}</span><span class="bar"><span style="width:${Math.round(o * 100)}%;background:var(--ink2)"></span></span><span class="tag ${crowdTag(o)}">${crowdLabel(o)}</span></span>
      </button>`;
    }).join('') : `<div class="card"><p>${T('nothing')}</p></div>`}
    ${tip ? `<div class="card dark"><span class="eyebrow">${T('suggest')}</span><p>${tip.text}</p>${tip.btn || ''}</div>` : ''}
    <h3>${T('next')}</h3>
    <div class="stack">${next.map((s) => sessionItem(s, { crowd: true })).join('') || `<p class="muted">—</p>`}</div>
    ${practical()}`;
}

// The "AI-ish" proactive layer: context-aware nudges no static agenda app gives.
function smartTip(live, next) {
  const soon = next.find((s) => s.s - now() <= 15);
  if (soon) {
    const parallel = next.filter((s) => s.s === soon.s);
    const mine = parallel.find((s) => S.saved.includes(s.id));
    if (parallel.length > 1) {
      const target = mine || parallel.sort((a, b) => score(b) - score(a))[0];
      const o = occupancy(target);
      const alt = parallel.find((s) => s !== target);
      let text = `<strong>${esc(target.title)}</strong> ${T('startsIn')} ${soon.s - now()} ${T('min')} — ${esc(room(target.room).name)}, ~3 min walk.`;
      if (o > 0.88 && alt) text += ` ${S.lang === 'en' ? 'It is filling up fast — head over now, or try' : S.lang === 'sk' ? 'Rýchlo sa zapĺňa — choďte hneď, alebo skúste' : 'Füllt sich schnell — jetzt los, oder'} <strong>${esc(alt.title)}</strong> (${crowdLabel(occupancy(alt)).toLowerCase()}).`;
      return { text, btn: `<button class="btn primary" data-act="route" data-id="${target.room}">${T('route')}</button>` };
    }
    return { text: `<strong>${esc(soon.title)}</strong> ${T('startsIn')} ${soon.s - now()} ${T('min')} — ${esc(room(soon.room).name)}.`, btn: `<button class="btn primary" data-act="route" data-id="${soon.room}">${T('route')}</button>` };
  }
  const cur = live[0];
  if (cur && !S.checked.includes(cur.id)) return { text: (S.lang === 'en' ? 'You are in ' : S.lang === 'sk' ? 'Ste na ' : 'Sie sind in ') + `<strong>${esc(cur.title)}</strong>? ${S.lang === 'en' ? 'Check in to unlock live Q&A, captions and your recap.' : S.lang === 'sk' ? 'Prihláste sa pre otázky, titulky a súhrn.' : 'Einchecken für Q&A, Untertitel und Recap.'}`, btn: `<button class="btn primary" data-act="checkin" data-id="${cur.id}">${T('checkin')}</button>` };
  return null;
}

function practical() {
  return `<div class="card"><strong>${T('practical')}</strong>
    <span class="small">${T('wifi')}: ${esc(CFG.event.wifi?.ssid ?? '—')} / ${esc(CFG.event.wifi?.password ?? '—')}</span>
    <span class="small">${T('help')}: ${esc(CFG.event.helpdesk ?? '—')}</span></div>`;
}

// ---------- schedule filters (task 14) ----------
function filterBar() {
  const f = S.filters;
  const { tracks, topics, speakers } = filterOptions(sessions(), CFG);
  const row = (label, act, options, current) => `<div class="frow"><span class="frow-label">${esc(label)}</span><div class="sugg">
      <button class="chip ${!current ? 'on' : ''}" data-act="${act}" data-v="">${esc(T('all'))}</button>
      ${options.map((o) => `<button class="chip ${current === o.v ? 'on' : ''}" data-act="${act}" data-v="${esc(o.v)}" aria-pressed="${current === o.v}">${esc(o.label)}</button>`).join('')}
    </div></div>`;
  return `<div class="card flat filters">
    ${row(T('when'), 'fblock', BLOCKS.map((b) => ({ v: b, label: T(b) })), f.block)}
    ${row(T('track'), 'ftrack', tracks.map((x) => ({ v: x, label: x })), f.track)}
    ${row(T('topic'), 'ftopic', topics.map((x) => ({ v: x, label: x })), f.topic)}
    ${row(T('speaker'), 'fspeaker', speakers.map((p) => ({ v: p.id, label: p.name })), f.speaker)}
  </div>`;
}

function viewAgenda() {
  let list = sessions().filter((s) => matches(s, S.filters));
  if (S.filterMine) list = list.filter((s) => S.saved.includes(s.id));
  const starts = [...new Set(list.map((s) => s.start))];
  return `
    <div class="row between"><h2>${T('agenda')}</h2>
      <div class="row" style="gap:6px"><button class="chip ${!S.filterMine ? 'on' : ''}" data-act="filter" data-v="0">${T('all')}</button><button class="chip ${S.filterMine ? 'on' : ''}" data-act="filter" data-v="1">${T('mine')}</button></div></div>
    ${filterBar()}
    ${starts.map((st) => { const items = list.filter((s) => s.start === st); return `
      <div class="slot"><div class="t">${st}</div><div class="stack">
        ${items.length > 1 ? `<span class="muted" style="font-weight:600">${T('parallel')}</span>` : ''}
        ${items.map((s) => sessionItem(s, { crowd: true })).join('')}
      </div></div>`; }).join('') || `<div class="card"><p class="muted">${T('nothing')}</p></div>`}
    <div class="grid2">
      <button class="btn block" data-act="ics">${T('ics')}</button>
      <button class="btn block" data-act="print">${T('printAgenda')}</button>
    </div>`;
}

function viewMap() {
  const all = sessions();
  const target = S.mapTarget ? room(S.mapTarget) : null;
  const ent = CFG.entrance;
  let route = '';
  if (target && ent) {
    const tx = target.x + target.w / 2, ty = target.y + target.h / 2;
    route = `<path class="route" d="M${ent.x} ${ent.y} L${ent.x} ${(ent.y + ty) / 2} L${tx} ${(ent.y + ty) / 2} L${tx} ${ty}"/>`;
  }
  const rects = CFG.rooms.map((r) => {
    const s = all.find((x) => x.room === r.id && isLive(x));
    const o = s ? occupancy(s) : 0;
    const isT = target && target.id === r.id;
    const fill = isT ? 'var(--accent)' : o > 0.88 ? 'var(--warn)' : o > 0 ? 'var(--ink2)' : 'var(--soft)';
    const ink = isT || o > 0 ? '#fff' : 'var(--ink)';
    return `<g data-act="maproom" data-id="${r.id}" style="cursor:pointer" role="button" tabindex="0" aria-label="${esc(r.name)}">
      <rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="2" fill="${fill}" stroke="var(--line)" stroke-width=".4"/>
      <text x="${r.x + 2}" y="${r.y + 5}" font-size="3.2" font-weight="700" fill="${ink}">${esc(r.name)}</text>
      <text x="${r.x + 2}" y="${r.y + 9.5}" font-size="2.6" fill="${ink}">${s ? Math.round(o * 100) + '% · ' + esc(s.title) : r.capacity + ' seats'}</text></g>`;
  }).join('');
  const steps = target ? [
    `${T('you')}: ${esc(ent?.label ?? 'Entrance')}`,
    target.building === 'BCT2' ? (S.lang === 'en' ? 'Exit BCT1 through the glass corridor, 60 m to BCT2' : S.lang === 'sk' ? 'Prejdite skleneným koridorom do BCT2 (60 m)' : 'Durch den Glaskorridor nach BCT2 (60 m)') : (S.lang === 'en' ? 'Stay in BCT1, follow the main hallway' : S.lang === 'sk' ? 'Zostaňte v BCT1, choďte hlavnou chodbou' : 'In BCT1 bleiben, Hauptflur folgen'),
    `${esc(target.name)} — ${esc(target.floor)} · ~${target.building === 'BCT2' ? 4 : 2} min`
  ] : [];
  return `
    <h2>${T('map')}</h2>
    <div class="card map" style="padding:10px">
      <svg viewBox="0 0 100 92" role="img" aria-label="Venue map">
        <rect x="1" y="4" width="98" height="46" rx="3" fill="none" stroke="var(--line)" stroke-width=".6"/>
        <text x="3" y="3" font-size="2.6" fill="var(--muted)" font-weight="700">BCT1</text>
        <rect x="1" y="58" width="98" height="33" rx="3" fill="none" stroke="var(--line)" stroke-width=".6"/>
        <text x="3" y="57" font-size="2.6" fill="var(--muted)" font-weight="700">BCT2</text>
        ${rects}${route}
        ${ent ? `<circle cx="${ent.x}" cy="${ent.y}" r="2.2" fill="var(--accent)" stroke="#fff" stroke-width=".6"/>
        <text x="${ent.x + 3}" y="${ent.y + 1}" font-size="2.6" font-weight="700" fill="var(--ink)">${T('you')}</text>` : ''}
      </svg>
    </div>
    ${target ? `<div class="card"><strong>${esc(target.name)}</strong><ol style="margin:0;padding-left:18px;line-height:1.7" class="small">${steps.map((s) => `<li>${s}</li>`).join('')}</ol>
      <span class="muted">${S.lang === 'en' ? 'Step-free route. Indoor beacons / QR signs can replace the demo position.' : S.lang === 'sk' ? 'Bezbariérová trasa.' : 'Barrierefreie Route.'}</span></div>`
      : `<p class="muted">${S.lang === 'en' ? 'Tap a room to get a route. Colours show live occupancy.' : S.lang === 'sk' ? 'Ťuknite na miestnosť pre trasu.' : 'Raum antippen für Route.'}</p>`}
    <div class="row wrap" style="gap:8px">
      <a class="btn" href="/map3d.html?e=${encodeURIComponent(S.eventSlug || '')}">🗺 ${esc(T('map3dView'))}</a>
      <a class="btn" href="/trip.html?event=${encodeURIComponent(S.eventSlug || '')}">🚆 ${esc(T('planTrip'))}</a>
    </div>
    <div class="grid2">${CFG.rooms.map((r) => `<button class="btn" data-act="maproom" data-id="${r.id}">${esc(r.name)}</button>`).join('')}</div>`;
}

// ---------- concierge (local intent engine; swapped for the LLM backend by a later task) ----------
function answer(qRaw) {
  const q = qRaw.toLowerCase();
  const all = sessions();
  const has = (...w) => w.some((x) => q.includes(x));
  const r = CFG.rooms.find((rm) => q.includes(rm.name.toLowerCase()) || q.includes(rm.id));
  if (r) {
    const s = all.find((x) => x.room === r.id);
    return { text: `${r.name} — ${r.building ?? ''}, ${r.floor ?? ''}. ${s ? s.title + ' ' + s.start + '–' + s.end + '.' : ''}`, act: { label: T('route'), act: 'route', id: r.id }, act2: { label: T('map3dView'), act: 'map3d', id: r.id } };
  }
  if (has('lunch', 'food', 'eat', 'obed', 'jedlo', 'essen', 'mittag', 'canteen')) {
    const l = all.find((s) => s.tags.includes('food'));
    if (!l) return { text: T('nothing') };
    return { text: `${l.title}: ${l.start}–${l.end}, ${room(l.room).name}. ${l.desc ?? ''}`, act: { label: T('route'), act: 'route', id: l.room } };
  }
  if (has('wifi', 'wi-fi', 'internet', 'wlan')) return { text: `${T('wifi')}: ${CFG.event.wifi?.ssid ?? '—'} / ${CFG.event.wifi?.password ?? '—'}` };
  if (has('slide', 'present', 'prezent', 'folie', 'material')) return { text: S.lang === 'en' ? 'Slides unlock in each session card right after it ends, and all of them are in your recap (Me tab).' : S.lang === 'sk' ? 'Prezentácie sa odomknú po skončení sekcie, všetky nájdete v záložke Ja.' : 'Folien werden nach jeder Session freigeschaltet (Tab Ich).', act: { label: T('me'), act: 'tab', id: 'me' } };
  if (has('recommend', 'which', 'should i', 'odporuč', 'ktor', 'empfehl', 'welche', 'breakout')) {
    const cand = all.filter((s) => s.e > now() && s.speakers.length).sort((a, b) => score(b) - score(a))[0];
    if (cand) return { text: `${S.lang === 'en' ? 'Based on your interests' : S.lang === 'sk' ? 'Podľa vašich záujmov' : 'Basierend auf Ihren Interessen'} (${S.interests.join(', ')}): ${cand.title} — ${room(cand.room).name}, ${cand.start}.`, act: { label: T('add'), act: 'save', id: cand.id } };
  }
  if (has('next', 'now', 'teraz', 'ďalej', 'jetzt', 'nächst', 'what')) {
    const live = all.filter(isLive); const nx = all.find((s) => s.s > now());
    return { text: `${live.length ? T('now') + ': ' + live.map((s) => s.title + ' (' + room(s.room).name + ')').join(', ') + '. ' : ''}${nx ? T('next') + ': ' + nx.title + ' ' + nx.start + ', ' + room(nx.room).name + '.' : ''}` || T('nothing') };
  }
  if (has('meet', 'network', 'people', 'ľud', 'leute', 'kontakt')) return { text: S.lang === 'en' ? 'I matched you with people who share your interests — see Me → Smart networking.' : S.lang === 'sk' ? 'Našiel som ľudí s podobnými záujmami — pozrite Ja → Networking.' : 'Passende Kontakte finden Sie unter Ich → Networking.', act: { label: T('connect'), act: 'tab', id: 'me' } };
  if (has('help', 'pomoc', 'hilfe', 'lost', 'stratil')) return { text: `${T('help')}: ${CFG.event.helpdesk ?? '—'}. ${CFG.entrance?.label ?? ''}.` };
  if (has('how do i get', 'get to the event', 'trip', 'anreise', 'ankommen', 'cestu', 'cesta', 'príchod', 'prichod', 'doviedl')) return { text: S.lang === 'en' ? 'Let the trip agent plan your whole door-to-door journey — route, weather, parking, hotels and a checklist.' : S.lang === 'sk' ? 'Agent naplánuje celú vašu cestu od dverí po dvere — trasu, počasie, parkovanie, hotely aj kontrolný zoznam.' : 'Der Trip-Agent plant Ihre komplette Tür-an-Tür-Anreise — Route, Wetter, Parken, Hotels und Checkliste.', act: { label: S.lang === 'en' ? 'Plan my trip' : S.lang === 'sk' ? 'Naplánovať cestu' : 'Reise planen', act: 'trip', id: S.eventSlug } };
  return { text: S.lang === 'en' ? 'I can help with rooms, what is on now, lunch, Wi-Fi, slides, recommendations and networking.' : S.lang === 'sk' ? 'Pomôžem s miestnosťami, programom, obedom, Wi-Fi, prezentáciami a networkingom.' : 'Ich helfe bei Räumen, Programm, Mittagessen, WLAN, Folien und Networking.' };
}

function viewAsk() {
  const sugg = S.lang === 'sk' ? ['Čo je teraz?', 'Kde je obed?', 'Ktorý breakout mi odporúčaš?', 'Kde je G.0.31?', 'Wi-Fi heslo'] :
    S.lang === 'de' ? ['Was läuft jetzt?', 'Wo gibt es Mittagessen?', 'Welche Breakout-Session empfiehlst du?', 'Wo ist G.0.31?', 'WLAN Passwort'] :
      ['What is on now?', 'Where is lunch?', 'Which breakout should I join?', 'Where is G.0.31?', 'Wi-Fi password', 'Where are the slides?'];
  return `
    <h2>${T('concierge')}</h2>
    <p class="muted">${T('conciergeHint')}</p>
    <a class="btn block" href="/assistant.html?event=${encodeURIComponent(S.eventSlug || '')}">${esc(T('openAssistant'))}</a>
    <div class="chat" aria-live="polite">
      ${S.chat.length ? S.chat.map((m) => `<div class="msg ${m.me ? 'me' : 'bot'}">${esc(m.text)}${m.act ? `<div style="margin-top:8px"><button class="btn primary" data-act="${m.act.act}" data-id="${m.act.id}">${esc(m.act.label)}</button>${m.act2 ? ` <button class="btn" data-act="${m.act2.act}" data-id="${m.act2.id}">${esc(m.act2.label)}</button>` : ''}</div>` : ''}</div>`).join('') : `<div class="msg bot">${S.lang === 'en' ? 'Hi! I know the whole agenda, the venue and what is happening right now.' : S.lang === 'sk' ? 'Ahoj! Poznám celý program, miesto aj to, čo sa práve deje.' : 'Hallo! Ich kenne das Programm, den Ort und was gerade passiert.'}</div>`}
    </div>
    <div class="sugg">${sugg.map((s) => `<button class="chip" data-act="askq" data-q="${esc(s)}">${esc(s)}</button>`).join('')}</div>
    <form class="row" data-form="ask" style="position:sticky;bottom:84px;background:var(--bg);padding:6px 0">
      <label for="askin" class="sr" style="position:absolute;left:-9999px">Question</label>
      <input id="askin" type="text" name="q" autocomplete="off" placeholder="${T('ask_q')}">
      <button class="btn primary" type="submit">${T('send')}</button>
    </form>`;
}

function viewRecap() {
  const all = sessions();
  const att = all.filter((s) => S.checked.includes(s.id) || (S.saved.includes(s.id) && s.e <= now()));
  const tags = [...new Set(att.flatMap((s) => s.tags))];
  return `
    <h2>${T('recap')}</h2>
    <div class="card hero">
      <div class="row" style="gap:16px">
        <span class="huge">${att.length}</span><span>${T('attended')}<br><span class="muted">${tags.slice(0, 4).join(' · ')}</span></span>
      </div>
      <p class="small">${S.lang === 'en' ? 'Auto-generated summary: key takeaways from your sessions, slides and photos you appear in — ready to share with your team.' : S.lang === 'sk' ? 'Automatický súhrn vašich sekcií, prezentácií a fotiek.' : 'Automatische Zusammenfassung Ihrer Sessions, Folien und Fotos.'}</p>
      <ul class="small" style="margin:0;padding-left:18px;line-height:1.6">${att.map((s) => `<li><strong>${esc(s.title)}</strong> — [AI TAKEAWAY FROM TRANSCRIPT]</li>`).join('') || '<li>—</li>'}</ul>
    </div>
    <h3>${T('slides')}</h3>
    <div class="stack">${all.filter((s) => s.speakers.length).map((s) => `<div class="card" style="flex-direction:row;align-items:center;justify-content:space-between;padding:12px 14px">
      <span><strong class="small">${esc(s.title)}</strong><br><span class="muted">PDF · [SIZE]</span></span>
      <button class="btn" ${s.e > now() ? 'disabled' : ''} data-act="dl" data-id="${s.id}">${s.e > now() ? s.end : T('download')}</button></div>`).join('')}</div>
    <h3>${T('photos')}</h3>
    <div class="grid3">${Array.from({ length: 6 }, (_, i) => `<div class="ph">${i < 2 ? (S.lang === 'en' ? '[PHOTO · you]' : '[FOTO]') : '[PHOTO]'}</div>`).join('')}</div>
    <div class="card"><strong>${T('feedback')}</strong>
      <div class="row">${[1, 2, 3, 4, 5].map((n) => `<button class="vote ${S.overall >= n ? 'on' : ''}" data-act="overall" data-v="${n}" aria-label="${n} / 5">${n}</button>`).join('')}</div>
      ${S.overall ? `<span class="muted">${S.overall}/5 ✓</span>` : ''}
    </div>`;
}

function viewMe() {
  const allTags = [...new Set(CFG.sessions.flatMap((s) => s.tags).concat((CFG.people ?? []).flatMap((p) => p.tags)))].filter((x) => x !== 'food' && x !== 'keynote');
  const matches = (CFG.people ?? []).map((p) => ({ ...p, m: p.tags.filter((x) => S.interests.includes(x)) })).filter((p) => p.m.length).sort((a, b) => b.m.length - a.m.length).slice(0, 3);
  const lunch = sessions().find((s) => s.tags.includes('food'));
  return `
    ${phase() === 'after' ? '' : viewRecapMini()}
    <h2>${T('connect')}</h2>
    <div class="card"><label>${T('interests')}</label>
      <div class="sugg">${allTags.map((x) => `<button class="chip ${S.interests.includes(x) ? 'on' : ''}" data-act="interest" data-v="${x}" aria-pressed="${S.interests.includes(x)}">${esc(x)}</button>`).join('')}</div></div>
    <h3>${T('matches')}</h3>
    ${matches.map((p) => `<div class="card" style="flex-direction:row;align-items:center">
      <span class="avatar">${esc(p.name.split(' ').map((x) => x[0]).join(''))}</span>
      <span style="flex:1;min-width:0"><strong>${esc(p.name)}</strong> <span class="muted">· ${esc(p.from ?? '')}</span><br><span class="muted">${esc(p.role ?? '')} · ${p.m.map(esc).join(', ')} · ${p.langs.join('/').toUpperCase()}</span></span>
      <button class="btn" data-act="meet" data-v="${esc(p.name)}">${S.lang === 'en' ? 'Say hi' : S.lang === 'sk' ? 'Pozdraviť' : 'Hallo'}</button></div>`).join('') || `<p class="muted">—</p>`}
    ${lunch ? `<div class="card dark"><span class="eyebrow">${T('meetAt')}</span><p>${esc(lunch.title)} · ${lunch.start} · ${esc(room(lunch.room).name)} — ${S.lang === 'en' ? 'table 4, "AI & Cloud" sign' : S.lang === 'sk' ? 'stôl 4, tabuľa „AI & Cloud“' : 'Tisch 4'}</p></div>` : ''}
    ${phase() === 'after' ? viewRecap() : ''}`;
}
function viewRecapMini() {
  return `<div class="card" style="flex-direction:row;align-items:center;justify-content:space-between">
    <span><strong>${S.saved.length}</strong> <span class="muted">${T('mine')}</span> · <strong>${S.checked.length}</strong> <span class="muted">${T('checkedIn')}</span></span>
    <button class="btn" data-act="ics">.ics</button></div>`;
}

// ---------- task 30: recording notice + replay link on the session sheet ----------
function loadRecState(id) {
  S.recState = null;
  api(`/api/events/${encodeURIComponent(S.eventSlug)}/sessions/${encodeURIComponent(id)}/recording-state`)
    .then((rs) => { if (S.detail === id) { S.recState = rs; render(); } })
    .catch(() => { /* recording info is optional decoration */ });
}

// ---------- session detail sheet ----------
const CAPTIONS = {
  en: ['…so the network becomes a platform, not just a pipe.', 'Today 70% of incidents are detected before customers notice.', 'Let us look at three use cases from this year.'],
  sk: ['…takže sieť sa stáva platformou, nielen potrubím.', 'Dnes odhalíme 70 % incidentov skôr, než si ich zákazník všimne.', 'Pozrime sa na tri prípady použitia z tohto roka.'],
  de: ['…das Netz wird zur Plattform, nicht nur zur Leitung.', 'Heute erkennen wir 70 % der Störungen, bevor Kunden sie bemerken.', 'Schauen wir uns drei Anwendungsfälle an.']
};
function viewDetail() {
  const s = sess(S.detail); if (!s) return '';
  const r = room(s.room);
  const saved = S.saved.includes(s.id);
  const ag = S.agenda[s.id];
  const plan = ag?.plan;
  const cf = conflicts(s.id);
  const live = isLive(s);
  const done = s.e <= now();
  const qs = (S.questions[s.id] || []).slice().sort((a, b) => b.v - a.v);
  const rx = S.reactions[s.id] || { clap: 0, idea: 0, q: 0 };
  const o = occupancy(s);
  const mats = S.materials[s.id];
  return `<div class="overlay" data-act="close"><div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(s.title)}" data-stop>
    <div class="row between"><span class="muted">${s.start}–${s.end} · ${esc(r.name)}</span><button class="btn icon ghost" data-act="close" aria-label="Close">✕</button></div>
    <h2 style="margin:0">${esc(s.title)}</h2>
    <div class="row wrap" style="gap:6px">${live ? '<span class="tag acc">LIVE</span>' : ''}${plan === 'B' ? `<span class="tag">${esc(T('planB'))}</span>` : ''}${s.tags.map((x) => `<span class="tag">${esc(x)}</span>`).join('')}${o ? `<span class="tag ${crowdTag(o)}">${crowdLabel(o)} ${Math.round(o * 100)}%</span>` : ''}</div>
    <p class="small">${esc(s.desc ?? '')}</p>
    ${s.speakers.map((id) => { const p = CFG.speakers.find((x) => x.id === id) || {}; return `<button class="item" data-act="speaker" data-id="${esc(id)}" style="flex-direction:row;align-items:center" aria-label="${esc(p.name ?? '?')}">${p.photo_url ? `<img class="profile-photo" src="${esc(p.photo_url)}" alt="">` : `<span class="avatar">${esc(initials(p.name || '?'))}</span>`}<span style="min-width:0;text-align:left"><strong>${esc(p.name ?? '?')}</strong><br><span class="muted">${esc(p.role ?? '')} · ${esc((p.lang || 'en').toUpperCase())}</span></span></button>`; }).join('')}
    ${S.recState?.recording ? `<div class="recnotice"><span class="recdot" aria-hidden="true"></span><span>${esc(TT('recNoticeAttendee'))}</span></div>` : ''}
    ${S.recState?.replay ? `<a class="btn block" href="/replay.html?e=${encodeURIComponent(S.eventSlug || '')}&s=${encodeURIComponent(s.id)}">▶ ${esc(TT('watchReplay'))}</a>` : ''}
    ${cf.length ? `<div class="card warn"><span class="small"><strong>${T('conflict')}:</strong> ${cf.map((c) => esc(c.title)).join(', ')}${saved ? '' : ' — ' + esc(T('planBHint'))}</span></div>` : ''}
    <div class="grid3">
      ${saved ? `
        <button class="btn ${plan !== 'B' ? 'primary' : ''}" data-act="plan" data-id="${s.id}" data-v="A">${plan !== 'B' ? '★' : '☆'} ${esc(T('planA'))}</button>
        <button class="btn ${plan === 'B' ? 'primary' : ''}" data-act="plan" data-id="${s.id}" data-v="B">${plan === 'B' ? '★' : '☆'} ${esc(T('planB'))}</button>
        <button class="btn" data-act="save" data-id="${s.id}">${T('remove')}</button>` : `
        <button class="btn primary" data-act="save" data-id="${s.id}" data-v="A">☆ ${esc(T('planA'))}</button>
        ${cf.length ? `<button class="btn" data-act="save" data-id="${s.id}" data-v="B">☆ ${esc(T('planB'))}</button>` : ''}
        <button class="btn" data-act="route" data-id="${s.room}">${T('route')}</button>`}
    </div>
    <div class="card"><label for="noteinput">${T('note')}</label>
      <textarea id="noteinput" class="note" maxlength="2000" placeholder="${esc(T('notePlaceholder'))}">${esc(ag?.note ?? '')}</textarea>
      <button class="btn block" data-act="savenote" data-id="${s.id}">${T('saveNote')}</button></div>
    ${live ? `
      <button class="btn block ${S.checked.includes(s.id) ? '' : 'primary'}" data-act="checkin" data-id="${s.id}">${S.checked.includes(s.id) ? '✓ ' + T('checkedIn') : T('checkin')}</button>
      <div class="card"><div class="row between"><strong>${T('captions')}</strong>
        <select data-act="caplang" aria-label="Caption language" style="width:auto;min-height:44px;padding:4px 8px">${['en', 'sk', 'de'].map((l) => `<option value="${l}" ${S.capLang === l ? 'selected' : ''}>${l.toUpperCase()}</option>`).join('')}</select></div>
        <div class="captions" aria-live="polite">${esc(CAPTIONS[S.capLang][S.capIdx % 3])}</div>
        <span class="muted">${S.lang === 'en' ? 'Speech-to-text + machine translation for international guests.' : S.lang === 'sk' ? 'Prepis reči + strojový preklad pre zahraničných hostí.' : 'Spracherkennung + Übersetzung.'}</span></div>
      <div class="card"><strong>${T('react')}</strong><div class="grid3">
        <button class="btn" data-act="react" data-id="${s.id}" data-v="clap">Applause ${rx.clap}</button>
        <button class="btn" data-act="react" data-id="${s.id}" data-v="idea">Insight ${rx.idea}</button>
        <button class="btn" data-act="react" data-id="${s.id}" data-v="q">Lost me ${rx.q}</button></div></div>
      <div class="card"><strong>${T('qa')}</strong>
        ${qs.map((q) => `<div class="q"><button class="vote ${q.me ? 'on' : ''}" data-act="upvote" data-id="${s.id}" data-v="${esc(q.t)}" aria-label="Upvote">▲ ${q.v}</button><span class="small" style="padding-top:12px">${esc(q.t)}</span></div>`).join('') || '<span class="muted">—</span>'}
        <form class="row" data-form="question" data-id="${s.id}"><input type="text" name="q" placeholder="${T('ask_q')}" aria-label="${T('ask_q')}" autocomplete="off"><button class="btn primary" type="submit">${T('send')}</button></form></div>` : ''}
    <div class="card"><div class="row between"><strong>${T('slides')}</strong><button class="btn" ${done ? '' : 'disabled'} data-act="dl" data-id="${s.id}">${done ? T('download') : T('slidesAfter')}</button></div></div>
    ${mats?.length ? `<div class="card"><strong>${T('materials')}</strong><div class="stack">${mats.map((m) => `<a class="btn" href="${esc(m.url ?? m.href)}" target="_blank" rel="noopener">${esc(m.title ?? m.name ?? 'PDF')}</a>`).join('')}</div></div>` : ''}
    ${done ? `<div class="card"><strong>${T('rate')}</strong><div class="row">${[1, 2, 3, 4, 5].map((n) => `<button class="vote ${(S.ratings[s.id] || 0) >= n ? 'on' : ''}" data-act="rate" data-id="${s.id}" data-v="${n}" aria-label="${n} / 5">${n}</button>`).join('')}</div></div>` : ''}
  </div></div>`;
}

// ---------- speaker profile sheet (task 14) ----------
function speakerSheet() {
  const p = speakerById(CFG, S.speaker);
  if (!p) return '';
  return speakerSheetHTML(CFG, p, { speakersTitle: T('speakers'), theirSessions: T('theirSessions') });
}

// ---------- organizer ----------
function viewOrganizer() {
  const all = sessions();
  const stats = all.map((s) => ({ s, saves: Math.round(40 + score(s) * 30 + (S.saved.includes(s.id) ? 1 : 0) + s.id.length * 9), o: occupancy(s) }));
  return `<div class="overlay" data-act="orgclose"><div class="sheet" role="dialog" aria-modal="true" aria-label="Organizer" data-stop>
    <div class="row between"><h2 style="margin:0">${T('organizer')}</h2><button class="btn icon ghost" data-act="orgclose" aria-label="Close">✕</button></div>
    <div class="card"><strong>${S.lang === 'en' ? 'Live dashboard' : 'Dashboard'}</strong>
      ${stats.map((x) => `<div class="meter"><span style="width:120px" class="small">${esc(x.s.title)}</span><span class="bar"><span style="width:${Math.min(100, x.saves / 2)}%"></span></span><span class="small">${x.saves} ★</span></div>`).join('')}
      <span class="muted">${S.lang === 'en' ? 'Interest from personal agendas → move a breakout to a bigger room before it overflows.' : 'Záujem podľa osobných programov.'}</span></div>
    <form class="card" data-form="push"><label for="pushin">${S.lang === 'en' ? 'Push announcement to all attendees' : 'Odoslať oznam všetkým'}</label>
      <input id="pushin" type="text" name="t" placeholder="Breakout 1 moved to BCT1 Aurel" autocomplete="off"><button class="btn primary" type="submit">${T('send')}</button></form>
    <div class="card"><label for="cfg">${S.lang === 'en' ? 'Event config (JSON) — local preview; permanent edits live in the admin' : 'Konfigurácia podujatia (JSON) — lokálny náhľad'}</label>
      <textarea id="cfg" spellcheck="false">${esc(JSON.stringify(CFG, null, 2))}</textarea>
      <div class="grid2"><button class="btn primary" data-act="cfgapply">Apply</button><button class="btn" data-act="cfgreset">Reset</button></div>
      <button class="btn" data-act="cfgexport">Export event.js</button></div>
    <div class="card"><strong>QR</strong><span class="muted">${S.lang === 'en' ? 'One link on badges & room signs. Room-sign QR opens the session directly: ' : 'Jeden odkaz na menovkách: '}<code>?s=b1</code></span></div>
  </div></div>`;
}

// ---------- accent (event config) ----------
// applyAccent lives in ./accent.js, shared with bigscreen.html.

// ---------- render ----------
function render() {
  document.documentElement.lang = S.lang;
  applyAccent(CFG.event.accent || '#E20074');
  const views = { home: viewHome, agenda: viewAgenda, map: viewMap, ask: viewAsk, me: viewMe };
  const focusId = document.activeElement && document.activeElement.id;
  const scrollY = window.scrollY;
  if (!document.getElementById('demo')) {
    document.getElementById('app').innerHTML = `<div class="shell"><div class="demobar" id="demo" role="group" aria-label="Demo controls">
      <span>Demo time</span><strong id="democlock"></strong>
      <input type="range" id="demorange" step="5" data-act="clock" aria-label="Demo time">
      <button class="chip" id="demoorg" data-act="org"></button><a class="chip" href="/hub.html">Hub</a></div>
      ${S.preview ? `<div class="preview-ribbon" role="status">◀ PREVIEW · ${esc(TP('lcPreview'))} ▶</div>` : ''}
      <div id="view"></div></div><div id="overlays"></div>`;
  }
  const rng = document.getElementById('demorange');
  rng.min = dayStart() - 120; rng.max = dayEnd() + 180; if (document.activeElement !== rng) rng.value = now();
  document.getElementById('democlock').textContent = fmt(now());
  const ob = document.getElementById('demoorg'); ob.textContent = T('organizer'); ob.className = 'chip' + (S.organizer ? ' on' : '');
  document.getElementById('view').innerHTML = `${viewHeader()}<main id="main">${views[S.tab]()}</main>`;
  document.getElementById('overlays').innerHTML = `
    <nav class="tabs" aria-label="Sections">${['home', 'agenda', 'map', 'ask', 'me'].map((k) => `<button class="${S.tab === k ? 'on' : ''}" data-act="tab" data-id="${k}" aria-current="${S.tab === k ? 'page' : 'false'}">${svg(k)}${T(k)}</button>`).join('')}</nav>
    ${S.detail ? viewDetail() : ''}${S.speaker ? speakerSheet() : ''}${S.organizer ? viewOrganizer() : ''}
    ${S.toast ? `<div class="toast" role="status">${esc(S.toast)}</div>` : ''}`;
  window.scrollTo(0, scrollY);
  if (focusId) { const el = document.getElementById(focusId); if (el) el.focus(); }
}

// ---------- ICS export (real) — see attendee/ics.js ----------
function exportICS() {
  if (!CFG) return;
  downloadICS(CFG, sessions(), S.saved);
  toast('.ics ✓');
}

// ---------- events ----------
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  if (el.matches('.overlay') && e.target.closest('[data-stop]')) return; // click inside sheet
  const act = el.dataset.act, id = el.dataset.id, v = el.dataset.v;
  switch (act) {
    case 'tab': set({ tab: id, detail: null, speaker: null }); window.scrollTo(0, 0); break;
    case 'lang': {
      const ls = CFG.event.languages || ['en'];
      const next = ls[(ls.indexOf(S.lang) + 1) % ls.length];
      T = translator(I18N, next);
      TP = translator(LIFECYCLE_I18N, next);
      TT = translator(TRANSCRIBE_I18N, next);
      set({ lang: next, capLang: next });
      break;
    }
    case 'login': renderLogin(); break;
    case 'logout': store.set('agenda', {}); authLogout().finally(() => { location.href = '/'; }); break;
    case 'open': set({ detail: id, speaker: null }); loadRecState(id); if (!S.materials[id]) loadMaterials(S.eventSlug, id).then((m) => { if (m && m.length) { S.materials[id] = m; if (S.detail === id) render(); } }).catch(() => {}); break;
    case 'close': set({ detail: null, speaker: null }); break;
    case 'speaker': set({ speaker: id, detail: null }); break;
    case 'save': {
      if (S.agenda[id]) removeAgendaItem(id);
      else saveAgendaItem(id, { plan: v === 'B' ? 'B' : 'A', note: S.agenda[id]?.note ?? '' });
      break;
    }
    case 'plan': if (S.agenda[id]) saveAgendaItem(id, { ...S.agenda[id], plan: v === 'B' ? 'B' : 'A' }); break;
    case 'savenote': {
      const val = (document.getElementById('noteinput') || {}).value ?? '';
      saveAgendaItem(id, { plan: S.agenda[id]?.plan ?? 'A', note: val.slice(0, 2000) }, 'note');
      break;
    }
    case 'fblock': set({ filters: { ...S.filters, block: S.filters.block === v ? '' : v } }); break;
    case 'ftrack': set({ filters: { ...S.filters, track: S.filters.track === v ? '' : v } }); break;
    case 'ftopic': set({ filters: { ...S.filters, topic: S.filters.topic === v ? '' : v } }); break;
    case 'fspeaker': set({ filters: { ...S.filters, speaker: S.filters.speaker === v ? '' : v } }); break;
    case 'print': window.print(); break;
    case 'filter': set({ filterMine: v === '1' }); break;
    case 'route': case 'maproom': set({ tab: 'map', mapTarget: id, detail: null }); window.scrollTo(0, 0); break;
    case 'trip': location.href = '/trip.html' + (id ? `?event=${encodeURIComponent(id)}` : ''); break;
    case 'map3d': location.href = `/map3d.html?e=${encodeURIComponent(S.eventSlug || '')}` + (id ? `&to=${encodeURIComponent(id)}` : ''); break;
    case 'checkin': if (!S.checked.includes(id)) { set({ checked: S.checked.concat(id) }); toast('✓ ' + T('checkedIn')); } break;
    case 'react': { const r = S.reactions[id] || { clap: 0, idea: 0, q: 0 }; r[v]++; S.reactions[id] = r; render(); break; }
    case 'upvote': { const q = (S.questions[id] || []).find((x) => x.t === v); if (q) { q.me = !q.me; q.v += q.me ? 1 : -1; render(); } break; }
    case 'rate': S.ratings[id] = Number(v); persist(); render(); break;
    case 'overall': set({ overall: Number(v) }); break;
    case 'dl': toast(T('download') + ': ' + (sess(id) || {}).title + '.pdf (demo)'); break;
    case 'ics': exportICS(); break;
    case 'interest': set({ interests: S.interests.includes(v) ? S.interests.filter((x) => x !== v) : S.interests.concat(v) }); break;
    case 'meet': toast((S.lang === 'en' ? 'Intro sent to ' : S.lang === 'sk' ? 'Pozdrav odoslaný: ' : 'Gesendet an ') + v); break;
    case 'askq': ask(el.dataset.q); break;
    case 'org': set({ organizer: !S.organizer }); break;
    case 'orgclose': set({ organizer: false }); break;
    case 'cfgapply': try { CFG = JSON.parse(document.getElementById('cfg').value); store.set('config', CFG); toast('Config applied ✓'); render(); } catch (err) { toast('JSON error: ' + err.message); } break;
    case 'cfgreset': store.set('config', null); loadConfig().then(render); break;
    case 'cfgexport': downloadBlob(new Blob(['window.EVENT_CONFIG = ' + JSON.stringify(CFG, null, 2) + ';\n'], { type: 'text/javascript' }), 'event.js'); break;
  }
});
document.addEventListener('input', (e) => {
  if (e.target.dataset.act === 'clock') { S.clock = Number(e.target.value); render(); }
});
document.addEventListener('change', (e) => { if (e.target.dataset.act === 'caplang') set({ capLang: e.target.value }); });
document.addEventListener('submit', (e) => {
  const f = e.target.closest('[data-form]'); if (!f) return; e.preventDefault();
  const val = (f.querySelector('input') || {}).value || ''; if (!val.trim()) return;
  if (f.dataset.form === 'ask') ask(val);
  if (f.dataset.form === 'question') { (S.questions[f.dataset.id] = S.questions[f.dataset.id] || []).push({ t: val.trim(), v: 1, me: true }); render(); }
  if (f.dataset.form === 'push') { S.pushed.push({ at: fmt(now()), text: val.trim() }); toast('Pushed to ' + (CFG.event.attendees ?? 'all') + ' attendees'); render(); }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && (S.detail || S.speaker || S.organizer)) { set({ detail: null, speaker: null, organizer: false }); return; }
  // Non-native controls (map rooms carry role="button") must work with the
  // keyboard too: Enter/Space activate whatever a click would.
  if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof Element) {
    const el = e.target.closest('[data-act][role="button"], [data-act][tabindex]:not(button):not(a):not(input):not(select):not(textarea)');
    if (el) { e.preventDefault(); el.click(); }
  }
});

function ask(q) {
  S.chat.push({ me: true, text: q });
  const a = answer(q);
  S.chat.push({ me: false, text: a.text, act: a.act });
  render();
  const inp = document.getElementById('askin'); if (inp) inp.focus();
  window.scrollTo(0, document.body.scrollHeight);
}

// ---------- boot ----------
// Attendee Mode opens without login (task 14): the schedule is public, the
// personal agenda lives in localStorage for guests and on the server for
// signed-in users (a guest copy is merged into the account on login).
async function boot() {
  // Task 19: ?preview=1 shows the preview ribbon (only admin/staff sessions
  // can actually load a draft event's config).
  S.preview = new URLSearchParams(location.search).get('preview') === '1';
  try {
    S.user = await getSession();
    if (S.user) store.set('user', S.user); // remembered for offline boot
  } catch {
    // /api/auth/me is per-user data and never cached: when it is simply
    // unreachable (offline), restore the last known session so the cached
    // event renders (task 17). Guests continue without login (task 14).
    S.user = isOnline() ? null : store.get('user', null);
  }

  await loadConfig().catch(() => { CFG = window.EVENT_CONFIG ?? null; });
  if (!CFG || !CFG.event) {
    document.getElementById('app').innerHTML = `<div class="shell"><main style="padding:24px"><div class="card"><strong>Evvy</strong><p class="muted">No event is available right now. Check back soon.</p></div></main></div>`;
    return;
  }
  // The magic-link screen stays reachable (header button, failed verify links).
  if (new URLSearchParams(location.search).get('login') === 'invalid') { renderLogin(); return; }

  // Personal agenda: server for signed-in users, localStorage for guests;
  // non-empty guest items are merged into the account once, then cleared.
  try {
    if (S.user) {
      const guestHadItems = Object.keys(readLocalAgenda()).length > 0;
      S.agenda = await mergeGuestAgenda(S.eventSlug);
      S.saved = Object.keys(S.agenda);
      if (guestHadItems) toast(T('agendaMerged'));
    } else {
      applyAgenda(readLocalAgenda());
    }
  } catch {
    applyAgenda(readLocalAgenda());
  }

  // live captions ticker
  setInterval(() => { const c = document.querySelector('.captions'); if (c) { S.capIdx++; c.textContent = CAPTIONS[S.capLang][S.capIdx % 3]; } }, 3500);
  // live clock mode: ?live=1 follows real time
  const params = new URLSearchParams(location.search);
  if (params.get('live') === '1') { const d = new Date(); S.clock = d.getHours() * 60 + d.getMinutes(); setInterval(() => { const n = new Date(); S.clock = n.getHours() * 60 + n.getMinutes(); render(); }, 30000); }
  if (params.get('t')) S.clock = toMin(params.get('t'));
  // deep link from room-sign QR: ?s=b1
  if (params.get('s')) { S.detail = params.get('s'); loadRecState(S.detail); }

  render();

  // Optional realtime layer (live-sync.js lands with a later task):
  // subscribe only when the module is present.
  import('./live-sync.js')
    .then((m) => m.subscribe?.({ slug: S.eventSlug, onChange: () => render() }))
    .catch(() => { /* not present yet */ });
}

boot();
