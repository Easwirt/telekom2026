/* Evvy — room page (task 15): the target of room QR codes.
   room.html?e=<slug>&r=<roomId> shows the room name, its floor, what is on
   now / next in this room (from the event config) and "you are here → route
   to…" links into the map. Mocked (as the task file says): "you are here" is
   simply the room whose QR code was opened — there is no real indoor
   positioning. */
import { getLang, setLang, nextLang, api } from './i18n.js';
import { MAP_I18N } from './i18n/map.js';

const state = {
  lang: getLang(),
  slug: new URLSearchParams(location.search).get('e') || '',
  roomId: new URLSearchParams(location.search).get('r') || '',
  cfg: null,
  data: null, // map v2 (floors + rooms for the floor label)
  notice: '',
};

const $main = document.getElementById('main');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');

// String table lookup: current language merged over EN, so `t().key` is
// always a string (EN fallback) and `.replace('{n}', …)` templates work.
const t = () => ({ ...MAP_I18N.en, ...MAP_I18N[state.lang] });
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toMin(hhmm) {
  const [h, m] = String(hhmm ?? '').split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return -1;
  return h * 60 + m;
}

function nowMin() {
  const q = new URLSearchParams(location.search).get('t');
  if (q && /^\d{1,2}:\d{2}$/.test(q)) return toMin(q);
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

/* ---------- lookups ---------- */

function v2Room(id) {
  return state.data?.rooms?.find((r) => r.id === id) ?? null;
}

function cfgRoom(id) {
  return (state.cfg?.rooms ?? []).find((r) => r.id === id) ?? null;
}

function floorLabel(floorId) {
  const f = state.data?.floors?.find((x) => x.id === floorId);
  if (f) return f.name || t().floorName.replace('{n}', f.level);
  return floorId === '0' ? t().floorName.replace('{n}', '0') : floorId;
}

// Room floor from map v2; falls back to the config room's floor text.
function roomFloorLabel(id) {
  const v2 = v2Room(id);
  if (v2) return floorLabel(v2.floor_id ?? '0');
  const cfg = cfgRoom(id);
  return cfg?.floor ?? null;
}

function roomSessions(roomId) {
  return (state.cfg?.sessions ?? [])
    .filter((s) => s.room === roomId)
    .map((s) => ({ ...s, sMin: toMin(s.start), eMin: toMin(s.end) }))
    .filter((s) => s.sMin >= 0 && s.eMin > s.sMin)
    .sort((a, b) => a.sMin - b.sMin);
}

/* ---------- rendering ---------- */

function sessionItem(s, now, badge) {
  const live = s.sMin <= now && now < s.eMin;
  const pct = live ? Math.min(100, Math.max(0, ((now - s.sMin) / (s.eMin - s.sMin)) * 100)) : 0;
  return `
    <div class="item ${live ? 'now' : ''}">
      <span class="row between wrap">
        <strong>${esc(s.title)}</strong>
        ${live ? `<span class="tag acc">${t().nowOn}</span>` : badge ? `<span class="tag">${esc(badge)}</span>` : ''}
      </span>
      <span class="muted num">${esc(s.start)}–${esc(s.end)}${live ? ` · ${t().endsIn.replace('{n}', `${s.eMin - now} min`)}` : ''}</span>
      ${live ? `<span class="bar"><span style="width:${pct.toFixed(0)}%"></span></span>` : ''}
    </div>`;
}

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = `${T.roomTitle}${state.roomId ? ` · ${state.roomId}` : ''}`;

  if (!state.cfg) {
    $main.innerHTML = `<p class="muted">${state.notice || T.loading}</p>`;
    return;
  }

  const room = v2Room(state.roomId) ?? cfgRoom(state.roomId);
  const now = nowMin();
  const sessions = roomSessions(state.roomId);
  const live = sessions.find((s) => s.sMin <= now && now < s.eMin) ?? null;
  const next = sessions.find((s) => s.sMin > now) ?? null;
  const others = (state.cfg.rooms ?? []).filter((r) => r.id !== state.roomId);

  $main.innerHTML = `
    <div class="card hero">
      <span class="eyebrow">${T.roomTitle}${roomFloorLabel(state.roomId) ? ` · ${T.roomFloor}: ${esc(roomFloorLabel(state.roomId))}` : ''}</span>
      <h2 style="margin:0">${esc(room?.name ?? state.roomId)}</h2>
      <span class="small muted">${esc(T.demoPosition)}</span>
    </div>

    <span class="eyebrow">${T.whatNow}</span>
    ${live ? sessionItem(live, now) : `<div class="notice">${T.nothingNow}</div>`}

    <span class="eyebrow">${T.whatNext}</span>
    ${next ? sessionItem(next, now, T.nextUp) : `<div class="notice">${T.nothingNext}</div>`}

    ${sessions.length > 2 ? `
      <span class="eyebrow">${T.sessionsHere}</span>
      ${sessions.filter((s) => s !== live && s !== next).map((s) => sessionItem(s, now)).join('')}` : ''}

    <span class="eyebrow">${T.routeFromHere}</span>
    ${others.length ? `<div class="grid2">${others.map((r) => `
      <a class="btn" href="/map.html?e=${encodeURIComponent(state.slug)}&from=${encodeURIComponent(state.roomId)}&to=${encodeURIComponent(r.id)}">🧭 ${esc(r.name)}</a>`).join('')}
    </div>` : ''}

    <a class="btn block" href="/map.html?e=${encodeURIComponent(state.slug)}&from=${encodeURIComponent(state.roomId)}">🗺️ ${T.openMap}</a>
    <p class="muted" style="text-align:center">${T.poweredBy}</p>`;
}

/* ---------- boot ---------- */

async function boot() {
  render();
  if (!state.slug) {
    state.notice = t().noMap;
    render();
    return;
  }
  try {
    state.cfg = await api(`/api/events/${encodeURIComponent(state.slug)}/config`);
    state.data = await api(`/api/events/${encodeURIComponent(state.slug)}/map/v2`).catch(() => null);
  } catch {
    state.notice = t().noMap;
  }
  render();
}

$langBtn.onclick = () => { state.lang = nextLang(state.lang); setLang(state.lang); render(); };

boot();
