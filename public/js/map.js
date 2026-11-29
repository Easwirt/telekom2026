/* Evvy — venue map v2 (task 15): floors, POIs, routing, room QR targets.
   ES module, no build step.
   Attendee mode: floor tabs, search, room/POI sheets with sessions from the
   event config, step-free toggle, route polyline (server-side Dijkstra).
   Organizer mode (admins, ?admin=1): floors CRUD + per-floor image upload,
   room rectangles, corridor nodes/edges, POIs, "preview as attendee".
   "You are here" is mocked: it is the room from the QR/link (?from=…) or the
   first room of the event — no real indoor positioning. */
import { getLang, setLang, nextLang, api } from './i18n.js';
import { MAP_I18N, POI_ICONS } from './i18n/map.js';
import { MAP3D_I18N } from './i18n/map3d.js';
import { getSession } from './auth.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TAP_MAX = 2;   // grid units (0..100): drags below this are taps
const NODE_HIT = 3.5; // grid units: tap radius around a corridor node
const LEGACY_FLOOR = '0';

const state = {
  lang: getLang(),
  me: null,
  slug: new URLSearchParams(location.search).get('e') || '',
  urlFrom: new URLSearchParams(location.search).get('from') || '',
  urlTo: new URLSearchParams(location.search).get('to') || '',
  adminFlag: new URLSearchParams(location.search).get('admin') === '1',
  data: null,       // { floors, rooms, pois, graph } from /map/v2
  cfg: null,        // event config (rooms, sessions, entrance)
  editor: false,    // organizer editing mode (admins only)
  floorId: LEGACY_FLOOR,
  origin: '',       // anchor id used as "you are here"
  dest: '',         // anchor id of the active route target
  route: null,      // route payload from /map/route
  accessible: false,
  search: '',
  sheet: null,      // { type: 'room'|'poi', id } | null
  // editor-only
  tool: 'rooms',    // rooms | corridor | pois
  poiKind: 'toilet',
  stepFreeEdge: true,
  selectedNode: '',
  drawing: null,    // { x0, y0, x1, y1 } while dragging a room (0..100)
  busy: false,
  notice: '',
};

const $main = document.getElementById('main');
const $sheetRoot = document.getElementById('sheetRoot');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');

// t() returns the merged table (current language over EN); every call site
// uses `t().key`. Rebuilt when the language changes (app shell + editor).
let t = () => ({ ...MAP_I18N.en, ...MAP_I18N[state.lang] });
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r2 = (n) => Math.round(n * 100) / 100;

function uuid() {
  return crypto?.randomUUID?.() ??
    'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
}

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

function isAdmin() {
  return state.me?.role === 'admin';
}

function editing() {
  return isAdmin() && state.editor;
}

function floor(id) {
  return state.data?.floors?.find((f) => f.id === id) ?? null;
}

function floorLabel(id) {
  const f = floor(id);
  if (f) return f.name || t().floorName.replace('{n}', f.level);
  return id === LEGACY_FLOOR ? t().floorName.replace('{n}', '0') : id;
}

// Everything routable: rooms (map + config) and POIs, with grid positions.
function anchors() {
  const out = [];
  for (const r of state.data?.rooms ?? []) {
    out.push({ id: r.id, type: 'room', name: r.name, floorId: r.floor_id ?? LEGACY_FLOOR, x: (r.x + r.w / 2) * 100, y: (r.y + r.h / 2) * 100 });
  }
  for (const p of state.data?.pois ?? []) {
    out.push({ id: p.id, type: 'poi', name: p.name, kind: p.kind, floorId: p.floor_id ?? LEGACY_FLOOR, x: p.x, y: p.y });
  }
  return out;
}

function anchor(id) {
  return anchors().find((a) => a.id === id) ?? null;
}

function roomSessions(roomId) {
  return (state.cfg?.sessions ?? [])
    .filter((s) => s.room === roomId)
    .map((s) => ({ ...s, sMin: toMin(s.start), eMin: toMin(s.end) }))
    .filter((s) => s.sMin >= 0 && s.eMin > s.sMin)
    .sort((a, b) => a.sMin - b.sMin);
}

/* ---------- notice ---------- */

let noticeTimer;
function flash(msg) {
  state.notice = msg;
  render();
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { state.notice = ''; render(); }, 3000);
}

/* ---------- svg pieces ---------- */

function roomRect(room, tapped) {
  const { x, y, w, h } = room;
  return `<g class="maproom ${tapped ? 'tapped' : ''}" data-room="${esc(room.id)}" role="button" aria-label="${esc(room.name)}">
    <rect x="${r2(x * 100)}" y="${r2(y * 100)}" width="${r2(w * 100)}" height="${r2(h * 100)}" rx="1.5" vector-effect="non-scaling-stroke"/>
    <text x="${r2((x + w / 2) * 100)}" y="${r2((y + h / 2) * 100)}" font-size="4" text-anchor="middle" dominant-baseline="middle" vector-effect="non-scaling-stroke">${esc(room.name)}</text>
  </g>`;
}

function poiMarker(p) {
  const icon = POI_ICONS[p.kind] ?? POI_ICONS.other;
  return `<g class="mappoi" data-poi="${esc(p.id)}" role="button" aria-label="${esc(p.name)}">
    <circle cx="${r2(p.x)}" cy="${r2(p.y)}" r="3.4"/>
    <text x="${r2(p.x)}" y="${r2(p.y + 0.35)}" font-size="3.6" text-anchor="middle" dominant-baseline="middle">${icon}</text>
  </g>`;
}

// Route polyline for the current floor + origin marker.
function routeOverlay() {
  if (!state.route) return '';
  const seg = state.route.points.find((p) => p.floor === state.floorId);
  const pts = seg?.points ?? [];
  let out = '';
  if (pts.length > 1) {
    out += `<polyline class="route" points="${pts.map(([x, y]) => `${r2(x)},${r2(y)}`).join(' ')}"/>`;
  } else if (pts.length === 1) {
    out += `<circle class="routedot" cx="${r2(pts[0][0])}" cy="${r2(pts[0][1])}" r="2"/>`;
  }
  const origin = anchor(state.origin);
  if (origin && origin.floorId === state.floorId) {
    out += `<g class="maphere"><circle cx="${r2(origin.x)}" cy="${r2(origin.y)}" r="2.6"/><text x="${r2(origin.x)}" y="${r2(origin.y - 3.4)}" font-size="3.2" text-anchor="middle">●</text></g>`;
  }
  return out;
}

// Editor overlay: corridor edges + nodes of the current floor.
function editorOverlay() {
  if (!editing()) return '';
  const nodes = (state.data?.graph.nodes ?? []).filter((n) => n.floor === state.floorId);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = (state.data?.graph.edges ?? []).filter((e) => byId.has(e.a) && byId.has(e.b));
  const lines = edges.map((e) => {
    const a = byId.get(e.a);
    const b = byId.get(e.b);
    return `<line class="mapedge ${e.accessible ? '' : 'hard'}" x1="${r2(a.x)}" y1="${r2(a.y)}" x2="${r2(b.x)}" y2="${r2(b.y)}" data-edge-a="${esc(e.a)}" data-edge-b="${esc(e.b)}"/>`;
  }).join('');
  const dots = nodes.map((n) => `
    <g class="mapnode ${state.selectedNode === n.id ? 'on' : ''}" data-node="${esc(n.id)}" role="button" aria-label="node">
      <circle cx="${r2(n.x)}" cy="${r2(n.y)}" r="1.6"/>
      ${n.kind !== 'path' ? `<text x="${r2(n.x)}" y="${r2(n.y - 2.2)}" font-size="3" text-anchor="middle">${n.kind === 'elevator' ? '🛗' : '🪜'}</text>` : ''}
    </g>`).join('');
  return `${lines}${dots}`;
}

function mapCard() {
  const f = floor(state.floorId);
  const rooms = (state.data?.rooms ?? []).filter((r) => (r.floor_id ?? LEGACY_FLOOR) === state.floorId);
  const pois = (state.data?.pois ?? []).filter((p) => (p.floor_id ?? LEGACY_FLOOR) === state.floorId);
  const img = f?.image_url ?? null;
  const svgInner = rooms.map((r) => roomRect(r, state.sheet?.type === 'room' && state.sheet.id === r.id)).join('')
    + pois.map(poiMarker).join('')
    + routeOverlay()
    + editorOverlay()
    + (state.drawing ? '<rect class="drawbox"/>' : '');
  return `
    <div class="mapwrap ${editing() ? 'draw' : ''}" id="mapwrap" style="${img ? '' : 'aspect-ratio:4/3'}">
      ${img ? `<img src="${esc(img)}" alt="${esc(floorLabel(state.floorId))}" draggable="false">` : ''}
      <svg id="mapsvg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-label="${t().title}">${svgInner}</svg>
    </div>`;
}

/* ---------- attendee panels ---------- */

function floorTabs() {
  const floors = state.data?.floors ?? [];
  if (!floors.length) return '';
  return `<div class="sugg" role="tablist">${floors.map((f) => `
    <button class="chip ${f.id === state.floorId ? 'on' : ''}" data-floor="${esc(f.id)}" role="tab" aria-selected="${f.id === state.floorId}">${esc(floorLabel(f.id))}</button>`).join('')}
  </div>`;
}

function searchResults() {
  const q = state.search.trim().toLowerCase();
  if (!q) return '';
  const hits = anchors().filter((a) => {
    const kindLabel = a.type === 'poi' ? (MAP_I18N[state.lang]?.[a.kind] ?? a.kind) : '';
    return a.name.toLowerCase().includes(q) || kindLabel.toLowerCase().includes(q);
  }).slice(0, 12);
  if (!hits.length) return `<p class="muted">${t().noResults}</p>`;
  return `<div class="stack">${hits.map((a) => `
    <button class="item" data-open="${esc(a.id)}" data-otype="${a.type}">
      <strong>${a.type === 'poi' ? `${POI_ICONS[a.kind] ?? ''} ` : ''}${esc(a.name)}</strong>
      <span class="muted">${esc(floorLabel(a.floorId))}${a.type === 'poi' ? ` · ${t().poi}` : ` · ${t().rooms}`}</span>
    </button>`).join('')}</div>`;
}

function stepText(step) {
  if (step.type === 'walk') {
    return `${esc(t().walk)} · ${Math.round(step.metres)} m`;
  }
  // stepStairs / stepElevator / stepLevel — dedicated keys so the POI kind
  // labels ("Stairs", "Elevator") never shadow the direction phrasing.
  const key = `step${step.type[0].toUpperCase()}${step.type.slice(1)}`;
  const label = t()[key] ?? t().walk;
  return `${esc(label)} ${esc(t().to)} ${esc(step.level ? floorLabelById(step) : step.floor)}`;
}

function floorLabelById(step) {
  const f = floor(step.floor);
  return f ? (f.name || t().floorName.replace('{n}', f.level)) : (step.level ?? step.floor);
}

function routeCard() {
  if (!state.route) return '';
  const from = anchor(state.route.from);
  const to = anchor(state.route.to);
  return `
    <div class="card hero" id="routeCard">
      <div class="row between wrap">
        <strong>${esc(t().routeFromTo.replace('{from}', from?.name ?? state.route.from).replace('{to}', to?.name ?? state.route.to))}</strong>
        <span class="tag acc">${esc(t().totalMetres.replace('{n}', state.route.total))}</span>
      </div>
      <div class="row wrap">
        <button class="chip ${state.accessible ? 'on' : ''}" id="accToggle" aria-pressed="${state.accessible}">♿ ${esc(t().stepFree)}</button>
        <button class="chip" id="clearRoute">${esc(t().clearRoute)}</button>
      </div>
      <div class="stack">
        <span class="eyebrow">${t().steps}</span>
        ${(state.route.steps ?? []).map((s, i) => `<div class="row"><span class="num muted">${i + 1}.</span><span class="small">${stepText(s)}</span></div>`).join('') || `<p class="muted">${t().youAreHere}</p>`}
      </div>
    </div>`;
}

function attendeePanels() {
  const origin = anchor(state.origin);
  return `
    <div class="card flat">
      <input type="search" id="searchInput" placeholder="${esc(t().search)}" value="${esc(state.search)}" aria-label="${esc(t().search)}">
      ${state.search ? searchResults() : ''}
    </div>
    ${floorTabs()}
    ${mapCard()}
    <div class="card flat">
      <div class="row between wrap">
        <span class="row"><span class="dot" aria-hidden="true"></span><strong>${t().youAreHere}:</strong>&nbsp;${esc(origin?.name ?? '—')}</span>
        <span class="tag">${esc(floorLabel(origin?.floorId ?? LEGACY_FLOOR))}</span>
      </div>
      <span class="small muted">${esc(t().youAreHereDemo.replace('{name}', origin?.name ?? '—'))}</span>
    </div>
    ${routeCard()}
    ${!state.route ? `<p class="muted">${t().tapHint}</p>` : ''}
    <a class="btn block" id="view3dBtn" href="/map3d.html?e=${encodeURIComponent(state.slug)}">🧊 ${esc(MAP3D_I18N[state.lang]?.view3d ?? MAP3D_I18N.en.view3d)}</a>
    ${isAdmin() ? `<button class="btn block" id="editBtn">✏️ ${t().adminMode}</button>` : ''}`;
}

/* ---------- editor panels ---------- */

function floorAdminCard() {
  const f = floor(state.floorId);
  const real = Boolean(f && f.id !== LEGACY_FLOOR);
  return `
    <div class="card">
      <strong>${esc(floorLabel(state.floorId))}</strong>
      <input id="floorFileInput" class="hidden" type="file" accept="image/png,image/jpeg,image/webp">
      <div class="row wrap">
        ${real ? `<button class="btn" id="floorUploadBtn">🖼️ ${t().uploadImage}</button>` : ''}
        ${real ? `
          <button class="btn" id="floorRenameBtn">✏️ ${t().save}</button>
          <button class="btn danger" id="floorDeleteBtn">🗑️ ${t().deleteFloor}</button>` : ''}
      </div>
      ${real ? `<span class="small muted">${t().uploadHint}</span>` : ''}
    </div>`;
}

function toolPanels() {
  const rooms = (state.data?.rooms ?? []).filter((r) => (r.floor_id ?? LEGACY_FLOOR) === state.floorId);
  const nodes = (state.data?.graph.nodes ?? []).filter((n) => n.floor === state.floorId);
  const pois = (state.data?.pois ?? []).filter((p) => (p.floor_id ?? LEGACY_FLOOR) === state.floorId);
  const kindOptions = ['toilet', 'restaurant', 'exit', 'elevator', 'stairs', 'info', 'other']
    .map((k) => `<option value="${k}" ${state.poiKind === k ? 'selected' : ''}>${POI_ICONS[k]} ${esc(MAP_I18N[state.lang]?.[k] ?? k)}</option>`)
    .join('');

  let panel = '';
  if (state.tool === 'rooms') {
    panel = `
      <p class="muted">${t().drawRoomHint}</p>
      <div class="roomlist">${rooms.map((r) => `
        <div class="roomrow"><strong>${esc(r.name)}</strong><span class="small muted">${esc(floorLabel(r.floor_id ?? LEGACY_FLOOR))}</span>
        <button class="iconbtn" data-del-room="${esc(r.id)}" aria-label="${t().delete} ${esc(r.name)}">✕</button></div>`).join('') || `<p class="muted">${t().noResults}</p>`}
      </div>
      <button class="btn block" id="importRoomsBtn">⤵️ ${t().importRooms}</button>
      <button class="btn primary block" id="saveRoomsBtn" ${state.busy ? 'disabled' : ''}>${state.busy ? t().saving : t().save}</button>`;
  } else if (state.tool === 'corridor') {
    panel = `
      <p class="muted">${state.selectedNode ? t().corridorSelected : t().corridorHint}</p>
      <label class="row"><input type="checkbox" id="stepFreeEdge" ${state.stepFreeEdge ? 'checked' : ''}> ${t().stepFreeEdge}</label>
      <div class="roomlist">${nodes.map((n) => `
        <div class="roomrow"><strong>${n.kind === 'elevator' ? '🛗' : n.kind === 'stairs' ? '🪜' : '•'} ${r2(n.x)}, ${r2(n.y)}</strong>
        <button class="iconbtn" data-del-node="${esc(n.id)}" aria-label="${t().delete}">✕</button></div>`).join('') || `<p class="muted">${t().noNodes}</p>`}
      </div>
      <button class="btn primary block" id="saveGraphBtn" ${state.busy ? 'disabled' : ''}>${state.busy ? t().saving : t().save}</button>`;
  } else {
    panel = `
      <div class="field">
        <label for="poiKindSelect">${t().poiKind}</label>
        <select id="poiKindSelect">${kindOptions}</select>
      </div>
      <p class="muted">${t().placePoiHint}</p>
      <div class="roomlist">${pois.map((p) => `
        <div class="roomrow"><strong>${POI_ICONS[p.kind] ?? ''} ${esc(p.name)}</strong><span class="small muted">${esc(MAP_I18N[state.lang]?.[p.kind] ?? p.kind)}</span>
        <button class="iconbtn" data-del-poi="${esc(p.id)}" aria-label="${t().delete} ${esc(p.name)}">✕</button></div>`).join('') || `<p class="muted">${t().noResults}</p>`}
      </div>
      <button class="btn primary block" id="savePoisBtn" ${state.busy ? 'disabled' : ''}>${state.busy ? t().saving : t().save}</button>`;
  }
  return `<div class="card stack">${panel}</div>`;
}

function editorPanels() {
  const floors = state.data?.floors ?? [];
  return `
    <div class="sugg">
      ${floors.map((f) => `<button class="chip ${f.id === state.floorId ? 'on' : ''}" data-floor="${esc(f.id)}">${esc(floorLabel(f.id))}</button>`).join('')}
      <button class="chip" id="addFloorBtn">＋ ${t().addFloor}</button>
    </div>
    ${floorAdminCard()}
    <div class="sugg" role="tablist">
      ${['rooms', 'corridor', 'pois'].map((tool) => `
        <button class="chip ${state.tool === tool ? 'on' : ''}" data-tool="${tool}">${esc(t()[`tool${tool[0].toUpperCase()}${tool.slice(1)}`] ?? tool)}</button>`).join('')}
    </div>
    ${toolPanels()}
    ${mapCard()}
    <a class="btn block" id="preview3dBtn" href="/map3d.html?e=${encodeURIComponent(state.slug)}&edit=1">🧊 ${esc(MAP3D_I18N[state.lang]?.preview3d ?? MAP3D_I18N.en.preview3d)}</a>
    <button class="btn block" id="previewBtn">👁️ ${t().preview}</button>`;
}

/* ---------- render ---------- */

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = T.title;

  if (!state.data) {
    $main.innerHTML = `<p class="muted">${state.notice || T.loading}</p>`;
    return;
  }

  const notice = state.notice ? `<div class="card" id="notice" style="border-color:var(--accent);padding:12px 16px"><p>${esc(state.notice)}</p></div>` : '';
  $main.innerHTML = `
    ${notice}
    ${editing() ? editorPanels() : attendeePanels()}
    <p class="muted" style="text-align:center">${T.poweredBy}</p>`;
  wire();
  wireSheet();
}

/* ---------- sheet (room / poi details) ---------- */

function sheetHtml() {
  if (!state.sheet) return '';
  const a = anchor(state.sheet.id);
  if (!a) return '';
  const isRoom = a.type === 'room';
  const sessions = isRoom ? roomSessions(a.id) : [];
  const now = nowMin();
  const nextId = sessions.find((s) => s.sMin > now)?.id;
  return `
    <div class="overlay" id="sheetOverlay">
      <div class="sheet" role="dialog" aria-label="${esc(a.name)}">
        <div class="row between wrap">
          <h2 style="margin:0">${isRoom ? '' : `${POI_ICONS[a.kind] ?? ''} `}${esc(a.name)}</h2>
          <span class="tag">${esc(floorLabel(a.floorId))}${!isRoom ? ` · ${accessibleBadge(a)}` : ''}</span>
        </div>
        ${isRoom ? `
          <span class="eyebrow">${t().sessionsHere}</span>
          ${sessions.length ? sessions.map((s) => `
            <div class="item ${s.sMin <= now && now < s.eMin ? 'now' : ''}">
              <span class="row between wrap">
                <strong>${esc(s.title)}</strong>
                ${s.sMin <= now && now < s.eMin ? `<span class="tag acc">${t().nowOn}</span>` : s.id === nextId ? `<span class="tag">${t().nextUp}</span>` : ''}
              </span>
              <span class="muted num">${esc(s.start)}–${esc(s.end)}</span>
            </div>`).join('') : `<p class="muted">${t().noSessions}</p>`}
        ` : ''}
        <div class="row wrap">
          <button class="btn primary" id="sheetRouteBtn" style="flex:1">🧭 ${t().routeHere}</button>
          ${isRoom ? `<button class="btn" id="sheetHereBtn" style="flex:1">📍 ${t().setHere}</button>` : ''}
        </div>
        <button class="btn ghost block" id="sheetCloseBtn">${t().back}</button>
      </div>
    </div>`;
}

function accessibleBadge(a) {
  return a.accessible === false ? t().notAccessible : t().accessible;
}

function renderSheet() {
  $sheetRoot.innerHTML = sheetHtml();
}

function openSheet(type, id) {
  state.sheet = { type, id };
  renderSheet();
  wireSheet();
}

function closeSheet() {
  state.sheet = null;
  $sheetRoot.innerHTML = '';
}

function wireSheet() {
  const overlay = document.getElementById('sheetOverlay');
  if (!overlay) return;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeSheet(); });
  document.getElementById('sheetCloseBtn')?.addEventListener('click', closeSheet);
  document.getElementById('sheetRouteBtn')?.addEventListener('click', async () => {
    const target = state.sheet?.id;
    closeSheet();
    await computeRoute(target);
  });
  document.getElementById('sheetHereBtn')?.addEventListener('click', () => {
    state.origin = state.sheet.id;
    state.route = null;
    state.dest = '';
    closeSheet();
    render();
  });
}

/* ---------- route actions ---------- */

async function computeRoute(destId) {
  if (!destId || !state.origin) return;
  if (destId === state.origin) { flash(t().youAreHere); return; }
  state.busy = true;
  render();
  try {
    const q = new URLSearchParams({ from: state.origin, to: destId, accessible: state.accessible ? '1' : '0' });
    state.route = await api(`/api/events/${encodeURIComponent(state.slug)}/map/route?${q}`);
    state.dest = destId;
  } catch (err) {
    state.route = null;
    state.dest = '';
    flash(err?.status === 404 ? t().noRoute : t().noRouteShort);
  } finally {
    state.busy = false;
  }
  render();
}

async function toggleAccessible() {
  state.accessible = !state.accessible;
  if (state.dest) await computeRoute(state.dest);
  else render();
}

/* ---------- editor actions ---------- */

async function saveRooms() {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    const body = (state.data.rooms ?? []).map((r) => ({
      id: r.id, name: r.name, x: r.x, y: r.y, w: r.w, h: r.h,
      ...(r.floor_id && r.floor_id !== LEGACY_FLOOR ? { floor_id: r.floor_id } : {}),
    }));
    await api(`/api/events/${encodeURIComponent(state.slug)}/map/rooms`, { method: 'PUT', body });
    flash(t().saved);
  } catch {
    flash(t().saveError);
  } finally {
    state.busy = false;
    render();
  }
}

async function saveGraph() {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    await api(`/api/events/${encodeURIComponent(state.slug)}/map/graph`, {
      method: 'PUT',
      body: {
        nodes: (state.data.graph.nodes ?? []).map((n) => ({ id: n.id, floor: n.floor, x: n.x, y: n.y, kind: n.kind })),
        edges: (state.data.graph.edges ?? []).map((e) => ({ a: e.a, b: e.b, accessible: e.accessible !== false })),
      },
    });
    flash(t().saved);
  } catch {
    flash(t().saveError);
  } finally {
    state.busy = false;
    render();
  }
}

async function savePois() {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    await api(`/api/events/${encodeURIComponent(state.slug)}/map/pois`, {
      method: 'PUT',
      body: (state.data.pois ?? []).map((p) => ({
        id: p.id, floor_id: p.floor_id ?? LEGACY_FLOOR, kind: p.kind, name: p.name, x: p.x, y: p.y, accessible: p.accessible !== false,
      })),
    });
    flash(t().saved);
  } catch {
    flash(t().saveError);
  } finally {
    state.busy = false;
    render();
  }
}

async function uploadFloorImage(file) {
  if (!file || state.busy) return;
  state.busy = true;
  render();
  try {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(`/api/events/${encodeURIComponent(state.slug)}/map/floors/${encodeURIComponent(state.floorId)}/image`, {
      method: 'POST', body: fd, credentials: 'same-origin',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await reloadData();
    flash(t().saved);
  } catch {
    flash(t().uploadError);
  } finally {
    state.busy = false;
    render();
  }
}

async function addFloor() {
  const name = window.prompt(t().floorNamePrompt, '');
  if (!name || !name.trim()) return;
  const level = window.prompt(t().floorLevelPrompt, String(state.data?.floors?.length ?? 0)) || '0';
  state.busy = true;
  try {
    const data = await api(`/api/events/${encodeURIComponent(state.slug)}/map/floors`, {
      method: 'POST', body: { name: name.trim(), level: level.trim().slice(0, 40) },
    });
    await reloadData();
    state.floorId = data.floor.id;
    flash(t().saved);
  } catch {
    flash(t().saveError);
  } finally {
    state.busy = false;
    render();
  }
}

async function renameFloor() {
  const f = floor(state.floorId);
  if (!f) return;
  const name = window.prompt(t().floorNamePrompt, f.name ?? '');
  if (!name || !name.trim()) return;
  try {
    await api(`/api/events/${encodeURIComponent(state.slug)}/map/floors/${encodeURIComponent(f.id)}`, {
      method: 'PUT', body: { name: name.trim() },
    });
    await reloadData();
    flash(t().saved);
  } catch {
    flash(t().saveError);
  }
  render();
}

async function deleteFloor() {
  const f = floor(state.floorId);
  if (!f || f.id === LEGACY_FLOOR) return;
  if (!window.confirm(t().deleteFloorConfirm)) return;
  try {
    await api(`/api/events/${encodeURIComponent(state.slug)}/map/floors/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
    await reloadData();
    state.floorId = state.data.floors[0]?.id ?? LEGACY_FLOOR;
    flash(t().saved);
  } catch {
    flash(t().saveError);
  }
  render();
}

function importConfigRooms() {
  const cfgRooms = state.cfg?.rooms ?? [];
  if (!cfgRooms.length) return;
  // The v2 payload unions config rooms (source: 'config') for out-of-the-box
  // search/routing. Importing replaces those placeholders with real map rooms
  // pinned to the current floor; rooms already drawn on the map are kept.
  const mapRooms = (state.data.rooms ?? []).filter((r) => r.source !== 'config');
  const mapIds = new Set(mapRooms.map((r) => r.id));
  const added = cfgRooms
    .filter((r) => !mapIds.has(r.id))
    .map((r) => ({
      id: r.id,
      name: r.name ?? r.id,
      floor_id: state.floorId,
      x: r2((r.x ?? 0) / 100), y: r2((r.y ?? 0) / 100),
      w: r2((r.w ?? 0) / 100), h: r2((r.h ?? 0) / 100),
    }));
  state.data.rooms = mapRooms.concat(added);
  flash(t().imported);
  render();
}

/* ---------- svg interactions ---------- */

function svgPoint(e) {
  const svg = document.getElementById('mapsvg');
  const b = svg.getBoundingClientRect();
  return {
    x: Math.min(100, Math.max(0, ((e.clientX - b.left) / b.width) * 100)),
    y: Math.min(100, Math.max(0, ((e.clientY - b.top) / b.height) * 100)),
  };
}

function nodeAt(p) {
  return (state.data?.graph.nodes ?? [])
    .filter((n) => n.floor === state.floorId)
    .find((n) => Math.hypot(n.x - p.x, n.y - p.y) <= NODE_HIT) ?? null;
}

function wireMapAttendee(svg) {
  svg.addEventListener('click', (e) => {
    const roomEl = e.target.closest('[data-room]');
    if (roomEl) { openSheet('room', roomEl.dataset.room); return; }
    const poiEl = e.target.closest('[data-poi]');
    if (poiEl) { openSheet('poi', poiEl.dataset.poi); return; }
  });
}

function wireMapEditor(svg) {
  const updateBox = () => {
    const rect = svg.querySelector('.drawbox');
    if (!rect || !state.drawing) return;
    const d = state.drawing;
    rect.setAttribute('x', Math.min(d.x0, d.x1));
    rect.setAttribute('y', Math.min(d.y0, d.y1));
    rect.setAttribute('width', Math.abs(d.x1 - d.x0));
    rect.setAttribute('height', Math.abs(d.y1 - d.y0));
  };

  svg.addEventListener('pointerdown', (e) => {
    if (state.busy || state.tool !== 'rooms' || state.drawing) return;
    e.preventDefault();
    svg.setPointerCapture(e.pointerId);
    const p = svgPoint(e);
    state.drawing = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('class', 'drawbox');
    svg.appendChild(rect);
  });

  svg.addEventListener('pointermove', (e) => {
    if (!state.drawing) return;
    const p = svgPoint(e);
    state.drawing.x1 = p.x;
    state.drawing.y1 = p.y;
    updateBox();
  });

  const finish = (e) => {
    const draw = state.drawing;
    if (!draw) return;
    state.drawing = null;
    svg.querySelector('.drawbox')?.remove();
    const p = e ? svgPoint(e) : { x: draw.x1, y: draw.y1 };
    draw.x1 = p.x;
    draw.y1 = p.y;
    const x = Math.min(draw.x0, draw.x1), y = Math.min(draw.y0, draw.y1);
    const w = Math.abs(draw.x1 - draw.x0), h = Math.abs(draw.y1 - draw.y0);
    if (w < TAP_MAX && h < TAP_MAX) return; // taps handled by click handler
    if (w < TAP_MAX || h < TAP_MAX) { flash(t().drawRoomHint); return; }
    const name = window.prompt(t().roomNamePrompt, t().roomNameDefault);
    if (name && name.trim()) {
      state.data.rooms = (state.data.rooms ?? []).concat({
        id: `r${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`,
        name: name.trim(),
        floor_id: state.floorId,
        x: r2(x / 100), y: r2(y / 100), w: r2(w / 100), h: r2(h / 100),
      });
    }
    render();
  };
  svg.addEventListener('pointerup', finish);
  svg.addEventListener('pointercancel', () => { state.drawing = null; svg.querySelector('.drawbox')?.remove(); });

  svg.addEventListener('click', (e) => {
    const p = svgPoint(e);
    if (state.tool === 'corridor') {
      const node = nodeAt(p);
      const nodeEl = e.target.closest('[data-node]');
      const hit = nodeEl ? (state.data.graph.nodes ?? []).find((n) => n.id === nodeEl.dataset.node) : node;
      if (hit) {
        if (!state.selectedNode) {
          state.selectedNode = hit.id;
        } else if (state.selectedNode === hit.id) {
          state.selectedNode = '';
        } else {
          const a = state.selectedNode, b = hit.id;
          const [x, y] = a < b ? [a, b] : [b, a];
          const exists = (state.data.graph.edges ?? []).some((ed) => ed.a === x && ed.b === y);
          if (!exists && a !== b) {
            state.data.graph.edges = (state.data.graph.edges ?? []).concat({ a: x, b: y, accessible: state.stepFreeEdge });
          }
          state.selectedNode = '';
        }
        render();
        return;
      }
      state.data.graph.nodes = (state.data.graph.nodes ?? []).concat({
        id: uuid(), floor: state.floorId, x: r2(p.x), y: r2(p.y), kind: 'path',
      });
      render();
      return;
    }
    if (state.tool === 'pois') {
      if (e.target.closest('[data-poi]')) return;
      const kind = state.poiKind;
      const defName = MAP_I18N[state.lang]?.[kind] ?? kind;
      const name = window.prompt(t().poiNamePrompt, defName);
      if (name && name.trim()) {
        state.data.pois = (state.data.pois ?? []).concat({
          id: uuid(), floor_id: state.floorId, kind, name: name.trim(), x: r2(p.x), y: r2(p.y), accessible: true,
        });
      }
      render();
    }
  });
}

/* ---------- wiring ---------- */

function wire() {
  const svg = document.getElementById('mapsvg');
  if (svg) (editing() ? wireMapEditor : wireMapAttendee)(svg);

  for (const btn of $main.querySelectorAll('[data-floor]')) {
    btn.onclick = () => {
      state.floorId = btn.dataset.floor;
      state.selectedNode = '';
      render();
    };
  }

  const search = document.getElementById('searchInput');
  if (search) {
    search.oninput = () => { state.search = search.value; render();
      const again = document.getElementById('searchInput');
      again.focus();
      again.setSelectionRange(again.value.length, again.value.length);
    };
  }

  for (const btn of $main.querySelectorAll('[data-open]')) {
    btn.onclick = () => {
      const id = btn.dataset.open;
      state.floorId = anchor(id)?.floorId ?? state.floorId;
      state.search = '';
      openSheet(btn.dataset.otype, id);
      render();
    };
  }

  const editBtn = document.getElementById('editBtn');
  if (editBtn) editBtn.onclick = () => { state.editor = true; render(); };
  const previewBtn = document.getElementById('previewBtn');
  if (previewBtn) previewBtn.onclick = () => { state.editor = false; state.selectedNode = ''; render(); };

  const accToggle = document.getElementById('accToggle');
  if (accToggle) accToggle.onclick = () => toggleAccessible();
  const clearRoute = document.getElementById('clearRoute');
  if (clearRoute) clearRoute.onclick = () => { state.route = null; state.dest = ''; render(); };

  if (editing()) {
    const addFloorBtn = document.getElementById('addFloorBtn');
    if (addFloorBtn) addFloorBtn.onclick = () => addFloor();

    const uploadBtn = document.getElementById('floorUploadBtn');
    const fileInput = document.getElementById('floorFileInput');
    if (uploadBtn && fileInput) {
      uploadBtn.onclick = () => fileInput.click();
      fileInput.onchange = () => uploadFloorImage(fileInput.files?.[0]).finally(() => { fileInput.value = ''; });
    }
    document.getElementById('floorRenameBtn')?.addEventListener('click', renameFloor);
    document.getElementById('floorDeleteBtn')?.addEventListener('click', deleteFloor);

    for (const btn of $main.querySelectorAll('[data-tool]')) {
      btn.onclick = () => { state.tool = btn.dataset.tool; state.selectedNode = ''; render(); };
    }

    const kindSelect = document.getElementById('poiKindSelect');
    if (kindSelect) kindSelect.onchange = () => { state.poiKind = kindSelect.value; };
    const stepFree = document.getElementById('stepFreeEdge');
    if (stepFree) stepFree.onchange = () => { state.stepFreeEdge = stepFree.checked; };

    document.getElementById('saveRoomsBtn')?.addEventListener('click', saveRooms);
    document.getElementById('saveGraphBtn')?.addEventListener('click', saveGraph);
    document.getElementById('savePoisBtn')?.addEventListener('click', savePois);
    document.getElementById('importRoomsBtn')?.addEventListener('click', importConfigRooms);

    for (const btn of $main.querySelectorAll('[data-del-room]')) {
      btn.onclick = () => {
        state.data.rooms = state.data.rooms.filter((r) => r.id !== btn.dataset.delRoom);
        render();
      };
    }
    for (const btn of $main.querySelectorAll('[data-del-node]')) {
      btn.onclick = () => {
        const id = btn.dataset.delNode;
        state.data.graph.nodes = state.data.graph.nodes.filter((n) => n.id !== id);
        state.data.graph.edges = state.data.graph.edges.filter((e) => e.a !== id && e.b !== id);
        if (state.selectedNode === id) state.selectedNode = '';
        render();
      };
    }
    for (const btn of $main.querySelectorAll('[data-del-poi]')) {
      btn.onclick = () => {
        state.data.pois = state.data.pois.filter((p) => p.id !== btn.dataset.delPoi);
        render();
      };
    }
  }
}

/* ---------- data ---------- */

async function loadEvents() {
  const events = await api('/api/events');
  if (!Array.isArray(events) || events.length === 0) return false;
  if (!state.slug) state.slug = events[0].slug;
  return true;
}

async function reloadData() {
  state.data = await api(`/api/events/${encodeURIComponent(state.slug)}/map/v2`);
  if (!floor(state.floorId)) state.floorId = state.data.floors[0]?.id ?? LEGACY_FLOOR;
}

/* ---------- boot ---------- */

async function boot() {
  state.me = await getSession().catch(() => null);
  state.editor = isAdmin() && state.adminFlag;
  render();

  try {
    const ok = await loadEvents();
    if (!ok) { state.notice = t().noMap; render(); return; }
    state.cfg = await api(`/api/events/${encodeURIComponent(state.slug)}/config`);
    await reloadData();
  } catch (err) {
    state.notice = err?.status === 404 ? t().noMap : t().loading;
    render();
    return;
  }

  // "You are here" comes from the QR/link (?from=…), else the first room.
  state.origin = state.urlFrom && anchor(state.urlFrom) ? state.urlFrom
    : (state.data.rooms?.[0]?.id ?? state.cfg?.rooms?.[0]?.id ?? '');
  render();

  if (state.urlTo && anchor(state.urlTo)) {
    await computeRoute(state.urlTo);
  }
}

$langBtn.onclick = () => { state.lang = nextLang(state.lang); setLang(state.lang); t = () => ({ ...MAP_I18N.en, ...MAP_I18N[state.lang] }); render(); };

boot();
