/* Evvy — floor-plan viewer + admin rectangle editor (task 09). ES module,
   no build step. Everyone sees the uploaded floor plan with named rooms
   (tap a room → its name); admins additionally draw rooms by dragging
   rectangles, rename/delete them and save to the event config. */
import { getLang, setLang, nextLang, translator, api } from './i18n.js';
import { getSession } from './auth.js';

const DICT = {
  en: {
    title: 'Map',
    loading: 'Loading…',
    noMap: 'The floor plan is not available yet. Check back soon.',
    tapHint: 'Tap a room to see its name.',
    adminMode: 'Admin mode',
    viewerMode: 'Done',
    uploadImage: 'Upload floor plan',
    uploadHint: 'PNG, JPG or WebP · max 5 MB',
    drawHint: 'Drag on the map to draw a room rectangle.',
    roomNamePrompt: 'Room name:',
    roomNameDefault: 'Room',
    rooms: 'Rooms',
    noRooms: 'No rooms drawn yet.',
    delete: 'Delete',
    save: 'Save rooms',
    saving: 'Saving…',
    saved: 'Rooms saved ✓',
    uploading: 'Uploading…',
    uploaded: 'Floor plan uploaded ✓',
    tooSmall: 'Draw a larger rectangle.',
    saveError: 'Saving failed — check room names and sizes.',
    uploadError: 'Upload failed — use PNG/JPG/WebP up to 5 MB.',
    poweredBy: 'Evvy — the event companion',
  },
  sk: {
    title: 'Mapa',
    loading: 'Načítavam…',
    noMap: 'Pôdorys ešte nie je dostupný. Skúste to neskôr.',
    tapHint: 'Ťuknite na miestnosť a zobrazí sa jej názov.',
    adminMode: 'Režim admina',
    viewerMode: 'Hotovo',
    uploadImage: 'Nahrať pôdorys',
    uploadHint: 'PNG, JPG alebo WebP · max 5 MB',
    drawHint: 'Ťahaním na mape nakreslite obdĺžnik miestnosti.',
    roomNamePrompt: 'Názov miestnosti:',
    roomNameDefault: 'Miestnosť',
    rooms: 'Miestnosti',
    noRooms: 'Zatiaľ nie sú nakreslené žiadne miestnosti.',
    delete: 'Zmazať',
    save: 'Uložiť miestnosti',
    saving: 'Ukladám…',
    saved: 'Miestnosti uložené ✓',
    uploading: 'Nahrávam…',
    uploaded: 'Pôdorys nahraný ✓',
    tooSmall: 'Nakreslite väčší obdĺžnik.',
    saveError: 'Ukladanie zlyhalo — skontrolujte názvy a veľkosti.',
    uploadError: 'Nahrávanie zlyhalo — použite PNG/JPG/WebP do 5 MB.',
    poweredBy: 'Evvy — sprievodca podujatím',
  },
  de: {
    title: 'Karte',
    loading: 'Lädt…',
    noMap: 'Der Grundriss ist noch nicht verfügbar. Schauen Sie später wieder.',
    tapHint: 'Tippen Sie auf einen Raum, um den Namen zu sehen.',
    adminMode: 'Admin-Modus',
    viewerMode: 'Fertig',
    uploadImage: 'Grundriss hochladen',
    uploadHint: 'PNG, JPG oder WebP · max 5 MB',
    drawHint: 'Zum Zeichnen eines Raums auf der Karte ziehen.',
    roomNamePrompt: 'Raumname:',
    roomNameDefault: 'Raum',
    rooms: 'Räume',
    noRooms: 'Noch keine Räume gezeichnet.',
    delete: 'Löschen',
    save: 'Räume speichern',
    saving: 'Speichern…',
    saved: 'Räume gespeichert ✓',
    uploading: 'Wird hochgeladen…',
    uploaded: 'Grundriss hochgeladen ✓',
    tooSmall: 'Größeres Rechteck zeichnen.',
    saveError: 'Speichern fehlgeschlagen — Namen und Größen prüfen.',
    uploadError: 'Upload fehlgeschlagen — PNG/JPG/WebP bis 5 MB verwenden.',
    poweredBy: 'Evvy — der Event-Begleiter',
  },
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const TAP_MAX = 0.02; // drags below this are taps, not rectangles

const state = {
  lang: getLang(),
  me: null,
  slug: new URLSearchParams(location.search).get('e') || '',
  admin: new URLSearchParams(location.search).get('admin') === '1',
  map: { image_url: null, width: null, height: null, rooms: [] },
  drawing: null,   // { x0, y0, x1, y1 } while dragging (normalized)
  tapped: null,    // id of the last tapped room
  busy: false,
  notice: '',
};

const $main = document.getElementById('main');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');

const t = () => translator(DICT, state.lang);
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r6 = (n) => Math.round(n * 1e6) / 1e6;

/* ---------- rendering ---------- */

function roomSvg(room, tapped) {
  const { x, y, w, h } = room;
  return `<g class="maproom ${tapped ? 'tapped' : ''}" data-room="${esc(room.id)}" role="button" aria-label="${esc(room.name)}">
    <rect x="${x * 100}" y="${y * 100}" width="${w * 100}" height="${h * 100}" rx="1.5" vector-effect="non-scaling-stroke"/>
    <text x="${(x + w / 2) * 100}" y="${(y + h / 2) * 100}" font-size="4" text-anchor="middle" dominant-baseline="middle" vector-effect="non-scaling-stroke">${esc(room.name)}</text>
  </g>`;
}

function mapCard() {
  const rooms = state.map.rooms ?? [];
  const img = state.map.image_url;
  const tapped = rooms.find((r) => r.id === state.tapped);
  return `
    <div class="mapwrap ${isAdmin() ? 'draw' : ''}" id="mapwrap" style="${img ? '' : 'aspect-ratio:4/3'}">
      ${img ? `<img src="${esc(img)}" alt="${t().title}" draggable="false">` : ''}
      <svg id="mapsvg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-label="${t().title}">${rooms.map((r) => roomSvg(r, state.tapped === r.id)).join('')}</svg>
    </div>
    ${tapped ? `<div class="card" style="border-color:var(--accent);padding:12px 16px"><strong>${esc(tapped.name)}</strong></div>`
      : rooms.length ? `<p class="muted">${t().tapHint}</p>` : ''}`;
}

function adminControls() {
  return `
    <div class="card">
      <strong>${t().adminMode}</strong>
      <input id="fileInput" class="hidden" type="file" accept="image/png,image/jpeg,image/webp">
      <button class="btn primary block" id="uploadBtn" ${state.busy ? 'disabled' : ''}>${state.busy ? t().uploading : t().uploadImage}</button>
      <span class="small muted">${t().uploadHint}</span>
      ${state.map.image_url ? `<p class="muted">${t().drawHint}</p>` : ''}
    </div>
    <div class="card">
      <strong>${t().rooms}</strong>
      <div class="roomlist">
        ${(state.map.rooms ?? []).map((r) => `
          <div class="roomrow">
            <strong>${esc(r.name)}</strong>
            <span class="small muted">${r.w.toFixed(2)}×${r.h.toFixed(2)}</span>
            <button class="iconbtn" data-del="${esc(r.id)}" aria-label="${t().delete} ${esc(r.name)}">✕</button>
          </div>`).join('') || `<p class="muted">${t().noRooms}</p>`}
      </div>
      <button class="btn primary block" id="saveBtn" ${state.busy ? 'disabled' : ''}>${state.busy ? t().saving : t().save}</button>
    </div>`;
}

function isAdmin() {
  return state.me?.role === 'admin' && state.admin;
}

let noticeTimer;
function flash(msg) {
  state.notice = msg;
  render();
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { state.notice = ''; render(); }, 2600);
}

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = T.title;

  const notice = state.notice ? `<div class="card" id="notice" style="border-color:var(--accent);padding:12px 16px"><p>${esc(state.notice)}</p></div>` : '';
  $main.innerHTML = `
    ${notice}
    ${isAdmin() ? `<button class="btn block" id="modeBtn">${t().viewerMode}</button>` : ''}
    ${mapCard()}
    ${isAdmin() ? adminControls() : ''}
    <p class="muted" style="text-align:center">${T.poweredBy}</p>`;
  wire();
}

function wire() {
  const admin = isAdmin();

  const modeBtn = document.getElementById('modeBtn');
  if (modeBtn) modeBtn.onclick = () => { state.admin = false; state.drawing = null; render(); };

  const uploadBtn = document.getElementById('uploadBtn');
  const fileInput = document.getElementById('fileInput');
  if (uploadBtn && fileInput) {
    uploadBtn.onclick = () => fileInput.click();
    fileInput.onchange = () => uploadImage(fileInput.files?.[0]).finally(() => { fileInput.value = ''; });
  }

  const saveBtn = document.getElementById('saveBtn');
  if (saveBtn) saveBtn.onclick = () => saveRooms();

  for (const btn of $main.querySelectorAll('[data-del]')) {
    btn.onclick = () => {
      state.map.rooms = state.map.rooms.filter((r) => r.id !== btn.dataset.del);
      render();
    };
  }

  // Viewer tap: highlight the room and show its name. In admin mode taps are
  // handled by the pointer logic below (drag vs. tap is decided on release).
  if (!admin) {
    for (const g of $main.querySelectorAll('[data-room]')) {
      g.addEventListener('click', () => {
        state.tapped = g.dataset.room === state.tapped ? null : g.dataset.room;
        render();
      });
    }
    return;
  }

  // --- admin drawing (pointer events; the DOM stays stable mid-drag) ---
  if (!state.map.image_url) return;
  const svg = document.getElementById('mapsvg');
  const norm = (e) => {
    const b = svg.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)),
      y: Math.min(1, Math.max(0, (e.clientY - b.top) / b.height)),
    };
  };
  const updateBox = () => {
    const rect = svg.querySelector('.drawbox');
    if (!rect || !state.drawing) return;
    const d = state.drawing;
    rect.setAttribute('x', Math.min(d.x0, d.x1) * 100);
    rect.setAttribute('y', Math.min(d.y0, d.y1) * 100);
    rect.setAttribute('width', Math.abs(d.x1 - d.x0) * 100);
    rect.setAttribute('height', Math.abs(d.y1 - d.y0) * 100);
  };

  svg.addEventListener('pointerdown', (e) => {
    if (state.drawing || state.busy) return;
    e.preventDefault();
    svg.setPointerCapture(e.pointerId);
    const p = norm(e);
    state.tapped = null;
    state.drawing = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('class', 'drawbox');
    svg.appendChild(rect);
  });

  svg.addEventListener('pointermove', (e) => {
    if (!state.drawing) return;
    const p = norm(e);
    state.drawing.x1 = p.x;
    state.drawing.y1 = p.y;
    updateBox();
  });

  const finish = (e) => {
    const draw = state.drawing;
    if (!draw) return;
    state.drawing = null;
    svg.querySelector('.drawbox')?.remove();
    const p = e ? norm(e) : { x: draw.x1, y: draw.y1 };
    draw.x1 = p.x;
    draw.y1 = p.y;
    const x = Math.min(draw.x0, draw.x1), y = Math.min(draw.y0, draw.y1);
    const w = Math.abs(draw.x1 - draw.x0), h = Math.abs(draw.y1 - draw.y0);

    if (w < TAP_MAX && h < TAP_MAX) {
      // A tap, not a drag: toggle the highlight of the room under the finger.
      const hit = (state.map.rooms ?? []).find((r) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h);
      state.tapped = hit && hit.id !== state.tapped ? hit.id : null;
      render();
      return;
    }
    if (w < TAP_MAX || h < TAP_MAX) {
      state.notice = t().tooSmall;
      render();
      return;
    }

    const name = window.prompt(t().roomNamePrompt, t().roomNameDefault);
    if (name && name.trim()) {
      state.map.rooms = (state.map.rooms ?? []).concat({
        id: `r${Date.now().toString(36)}`,
        name: name.trim(),
        x: r6(x), y: r6(y), w: r6(w), h: r6(h),
      });
      state.tapped = null;
    }
    render();
  };
  svg.addEventListener('pointerup', finish);
  svg.addEventListener('pointercancel', () => finish(null));
}

/* ---------- actions ---------- */

async function uploadImage(file) {
  if (!file || state.busy) return;
  state.busy = true;
  state.notice = t().uploading;
  render();
  try {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(`/api/events/${encodeURIComponent(state.slug)}/map/image`, {
      method: 'POST',
      body: fd,
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
    state.map = { ...state.map, image_url: data.image_url, width: data.width, height: data.height };
    state.notice = t().uploaded;
  } catch {
    state.notice = t().uploadError;
  } finally {
    state.busy = false;
  }
  flash(state.notice);
  state.notice = '';
}

async function saveRooms() {
  if (state.busy) return;
  state.busy = true;
  state.notice = t().saving;
  render();
  try {
    const data = await api(`/api/events/${encodeURIComponent(state.slug)}/map/rooms`, {
      method: 'PUT',
      body: state.map.rooms,
    });
    state.map.rooms = data.rooms ?? state.map.rooms;
    flash(t().saved);
  } catch {
    state.notice = t().saveError;
    render();
  } finally {
    state.busy = false;
  }
}

/* ---------- data ---------- */

async function loadEvents() {
  const events = await api('/api/events');
  if (!Array.isArray(events) || events.length === 0) return false;
  if (!state.slug) state.slug = events[0].slug;
  return true;
}

async function loadMap() {
  state.map = await api(`/api/events/${encodeURIComponent(state.slug)}/map`);
}

/* ---------- boot ---------- */

async function boot() {
  state.me = await getSession().catch(() => null);
  render(); // initial paint — empty map while data loads

  try {
    const ok = await loadEvents();
    if (!ok) { state.notice = t().noMap; render(); return; }
    await loadMap();
  } catch (err) {
    state.notice = err?.status === 404 ? t().noMap : t().loading;
  }
  render();
}

$langBtn.onclick = () => { state.lang = nextLang(state.lang); setLang(state.lang); render(); };

boot();
