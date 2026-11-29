/* Evvy — staff check-in scanner (task 05, offline sync added in task 17).
   ES module, no build step. Checkpoint select, camera scanning via
   BarcodeDetector when the browser supports it (with a manual code fallback
   everywhere else), and live per-checkpoint counts polled every 5 s.
   Offline (task 17): scans that cannot reach the server are validated
   against a roster downloaded earlier and queued in IndexedDB
   {ticketCode, checkpointId, scannedAt}; the queue is flushed on page load
   and whenever connectivity returns (batch endpoint, idempotent). */
import { getLang, setLang, nextLang, api } from './i18n.js';
import { isOnline, idbQueue, OFFLINE_STRINGS } from './offline.js';
import './pwa.js'; // registers /sw.js so /scan.html itself works offline

const DICT = {
  en: {
    title: 'Scanner',
    event: 'Event',
    checkpoint: 'Checkpoint',
    startCamera: 'Start camera',
    stopCamera: 'Stop camera',
    cameraUnsupported: 'This browser cannot scan QR codes — type or paste the ticket code below.',
    cameraError: 'Camera unavailable. Use the manual code input below.',
    manual: 'Manual ticket code',
    codePlaceholder: 'Ticket code',
    checkIn: 'Check in',
    counts: 'Live counts',
    checkedIn: 'Checked in',
    duplicate: 'Already checked in here',
    unknownTicket: 'Unknown ticket code',
    staffOnly: 'Staff access required. Sign in with a staff or admin account.',
    signIn: 'Go to sign-in',
    loading: 'Loading…',
    errorGeneric: 'Something went wrong. Please try again.',
    scanning: 'Point the camera at a ticket QR…',
    lastResult: 'Last scan',
    poweredBy: 'Evvy — the event companion',
  },
  sk: {
    title: 'Skener',
    event: 'Podujatie',
    checkpoint: 'Checkpoint',
    startCamera: 'Spustiť kameru',
    stopCamera: 'Zastaviť kameru',
    cameraUnsupported: 'Tento prehliadač nevie čítať QR — zadajte kód vstupenky nižšie.',
    cameraError: 'Kamera nie je dostupná. Použite ručné zadanie kódu.',
    manual: 'Ručný kód vstupenky',
    codePlaceholder: 'Kód vstupenky',
    checkIn: 'Check-in',
    counts: 'Počty naživo',
    checkedIn: 'Prihlásený',
    duplicate: 'Tu už bol nahlásený',
    unknownTicket: 'Neznámy kód vstupenky',
    staffOnly: 'Vyžaduje sa prístup personálu. Prihláste sa ako staff alebo admin.',
    signIn: 'Na prihlásenie',
    loading: 'Načítavam…',
    errorGeneric: 'Niečo sa pokazilo. Skúste to znova.',
    scanning: 'Namierte kameru na QR vstupenky…',
    lastResult: 'Posledný sken',
    poweredBy: 'Evvy — sprievodca podujatím',
  },
  de: {
    title: 'Scanner',
    event: 'Veranstaltung',
    checkpoint: 'Checkpoint',
    startCamera: 'Kamera starten',
    stopCamera: 'Kamera stoppen',
    cameraUnsupported: 'Dieser Browser kann keine QR-Codes scannen — Code unten eingeben.',
    cameraError: 'Kamera nicht verfügbar. Nutzen Sie die manuelle Code-Eingabe.',
    manual: 'Manueller Ticket-Code',
    codePlaceholder: 'Ticket-Code',
    checkIn: 'Einchecken',
    counts: 'Live-Zahlen',
    checkedIn: 'Eingecheckt',
    duplicate: 'Hier bereits eingecheckt',
    unknownTicket: 'Unbekannter Ticket-Code',
    staffOnly: 'Staff-Zugang erforderlich. Als Staff oder Admin anmelden.',
    signIn: 'Zur Anmeldung',
    loading: 'Wird geladen…',
    errorGeneric: 'Etwas ist schiefgelaufen. Bitte erneut versuchen.',
    scanning: 'Kamera auf einen Ticket-QR richten…',
    lastResult: 'Letzter Scan',
    poweredBy: 'Evvy — der Event-Begleiter',
  },
};

const state = {
  lang: getLang(),
  me: null,
  events: [],
  slug: new URLSearchParams(location.search).get('event') || '',
  checkpoints: [],
  checkpointId: '',
  summary: [],
  stream: null,
  detector: null,
  scanning: false,
  lastCode: '',
  lastCodeAt: 0,
  result: null,       // { ok, duplicate?, offline?, message }
  busy: false,
  error: null,
  queue: null,        // idbQueue('scan-queue') — null when IndexedDB is missing
  queueCount: 0,
  roster: [],         // cached [{ticket_code,name}] for offline validation
  flushing: false,
};

const $main = document.getElementById('main');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');

// Page strings with offline-feature strings on top; property access (T.key).
const t = () => {
  const lang = OFFLINE_STRINGS[state.lang] ? state.lang : 'en';
  return {
    ...DICT.en,
    ...DICT[lang],
    ...OFFLINE_STRINGS.en,
    ...OFFLINE_STRINGS[lang],
  };
};
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function isStaff() {
  return !!state.me && ['staff', 'admin'].includes(state.me.role);
}

function readCache(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

function writeCache(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
}

/* ---------- rendering ---------- */

function resultCardHtml(T) {
  const r = state.result;
  if (!r) return '';
  const cls = r.ok ? (r.duplicate ? '' : 'hero') : '';
  const style = r.ok ? '' : 'border-color:var(--bad)';
  const label = `${T.lastResult}${r.offline ? ' · offline' : ''}`;
  const text = r.ok
    ? (r.duplicate ? '⚠ ' + T.duplicate : '✓ ' + esc(r.message || T.checkedIn))
    : '✕ ' + esc(r.message || T.errorGeneric);
  return `<div class="card ${cls}" id="resultCard" style="${style}">
    <span class="small muted">${label}</span>
    <strong>${text}</strong>
  </div>`;
}

function countsCardHtml(T) {
  const counts = state.summary
    .map((c) => `
      <div class="row between" style="min-height:44px">
        <span>${esc(c.name)}${c.kind === 'entrance' ? ' <span class="tag">entrance</span>' : ''}</span>
        <strong class="big" data-count="${esc(c.id)}">${Number(c.count)}</strong>
      </div>`)
    .join('');
  return `<div class="card" id="countsCard">
    <strong>${T.counts}</strong>
    ${counts || `<p class="muted">${T.loading}</p>`}
  </div>`;
}

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = T.title;
  updateQueueChip();

  let body = '';
  if (state.error === 'forbidden' || state.error === 'unauthorized') {
    body = `
      <div class="card" style="border-color:var(--warn)">
        <p>${T.staffOnly}</p>
        <a class="btn primary block" href="/register.html" style="text-align:center;text-decoration:none">${T.signIn}</a>
      </div>`;
  } else if (state.error) {
    body = `<div class="card" style="border-color:var(--bad)"><p>${esc(state.error)}</p></div>`;
  } else {
    const eventOptions = state.events
      .map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`)
      .join('');
    const cpOptions = state.checkpoints
      .map((c) => `<option value="${esc(c.id)}" ${c.id === state.checkpointId ? 'selected' : ''}>${esc(c.name)}</option>`)
      .join('');

    body = `
      <div class="card">
        <label for="eventSel">${T.event}</label>
        <select id="eventSel">${eventOptions || '<option>—</option>'}</select>
        <label for="cpSel">${T.checkpoint}</label>
        <select id="cpSel" ${state.checkpoints.length ? '' : 'disabled'}>${cpOptions || `<option>${T.loading}</option>`}</select>
      </div>
      <div class="card">
        <video id="cam" playsinline muted
               style="width:100%;border-radius:12px;background:var(--soft);aspect-ratio:4/3;object-fit:cover;${state.scanning ? '' : 'display:none'}"></video>
        ${state.scanning
          ? `<button class="btn block" id="camBtn">■ ${T.stopCamera}</button><p class="muted">${T.scanning}</p>`
          : `<button class="btn primary block" id="camBtn">▶ ${T.startCamera}</button>`}
        ${state.cameraNote ? `<p class="small" style="color:var(--warn)">${state.cameraNote}</p>` : ''}
      </div>
      <form class="card" id="manualForm">
        <label for="code">${T.manual}</label>
        <input id="code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="${T.codePlaceholder}">
        <button class="btn primary block" type="submit" ${state.checkpointId ? '' : 'disabled'}>${T.checkIn}</button>
        ${isStaff() ? `<p class="small muted" style="margin-top:8px">${T.rosterNote}</p>` : ''}
      </form>
      ${resultCardHtml(T)}
      ${countsCardHtml(T)}`;
  }
  $main.innerHTML = `${body}<p class="muted" style="text-align:center">${T.poweredBy}</p>`;
}

function renderCountsOnly() {
  // Refresh the count figures without rebuilding the DOM (keeps camera/input state).
  const T = t();
  const card = document.getElementById('countsCard');
  if (!card) return;
  const rows = state.summary
    .map((c) => `
      <div class="row between" style="min-height:44px">
        <span>${esc(c.name)}${c.kind === 'entrance' ? ' <span class="tag">entrance</span>' : ''}</span>
        <strong class="big" data-count="${esc(c.id)}">${Number(c.count)}</strong>
      </div>`)
    .join('');
  card.innerHTML = `<strong>${T.counts}</strong>${rows || `<p class="muted">${T.loading}</p>`}`;
}

function renderResultOnly() {
  // Swap the result card in place (keeps camera/input state on camera scans).
  const T = t();
  const el = document.getElementById('resultCard');
  const html = resultCardHtml(T);
  if (el && html) el.outerHTML = html;
  else if (el) el.remove();
  else if (html) {
    const counts = document.getElementById('countsCard');
    if (counts) counts.insertAdjacentHTML('beforebegin', html);
  }
}

/* ---------- offline queue (task 17) ---------- */

function makeQueue() {
  try {
    if ('indexedDB' in window) return idbQueue('scan-queue');
  } catch (e) { /* ignore */ }
  console.warn('[evvy] IndexedDB unavailable — offline scans will not be queued');
  return null;
}

function updateQueueChip() {
  const chip = document.getElementById('queueChip');
  if (!chip) return;
  const T = t();
  if (state.queueCount > 0) {
    chip.hidden = false;
    chip.textContent = `${T.queued} (${state.queueCount})`;
  } else {
    chip.hidden = true;
    chip.textContent = '';
  }
}

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// Optimistic offline check-in: validate against the cached roster, always
// queue the scan so the batch sync can give the final verdict.
async function queueScan(ticketCode) {
  const T = t();
  const inRoster = state.roster.some((r) => r.ticket_code === ticketCode);
  if (state.queue) {
    try {
      await state.queue.add({
        ticketCode,
        checkpointId: state.checkpointId,
        scannedAt: new Date().toISOString(),
      });
      state.queueCount = await state.queue.count();
    } catch (e) {
      console.warn('[evvy] could not queue scan:', e?.message);
    }
  }
  updateQueueChip();
  state.result = inRoster
    ? { ok: true, offline: true, message: T.checkedInOffline }
    : { ok: false, offline: true, message: T.unknownOffline };
}

// Flush queued scans to the batch endpoint (page load or evvy:online).
// Idempotent server-side; items the server cannot place are dropped from the
// queue and reported as skipped.
async function flushQueue() {
  if (!state.queue || state.flushing || !isOnline() || !state.slug) return;
  state.flushing = true;
  const T = t();
  try {
    const items = await state.queue.all();
    if (items.length) {
      const res = await api(`/api/events/${encodeURIComponent(state.slug)}/checkins/batch`, {
        method: 'POST',
        body: {
          items: items.map((i) => ({
            ticketCode: i.ticketCode,
            checkpointId: i.checkpointId,
            scannedAt: i.scannedAt,
          })),
        },
      });
      const statuses = res.results ?? [];
      let skipped = 0;
      for (let i = 0; i < items.length; i++) {
        const st = statuses[i]?.status ?? 'unknown_ticket';
        if (st !== 'ok' && st !== 'duplicate') skipped += 1;
        try { await state.queue.remove(items[i].id); } catch (e) { /* retry next sync */ }
      }
      state.queueCount = await state.queue.count();
      updateQueueChip();
      toast(skipped ? `${T.syncDone}: ${items.length - skipped} · ${skipped} ${T.unknownTicket}` : `${T.syncDone}: ${items.length}`);
      await loadSummary();
      renderCountsOnly();
    }
  } catch (e) {
    console.warn('[evvy] flush failed:', e?.message ?? e);
    /* still offline or sync failed — keep the queue */
  }
  state.flushing = false;
}

// Roster snapshot for offline validation (PoC trust model, staff only) —
// downloaded when online, cached per event in localStorage.
async function refreshRoster() {
  if (!state.slug || !isStaff()) return;
  if (isOnline()) {
    try {
      state.roster = await api(`/api/events/${encodeURIComponent(state.slug)}/checkins/roster`);
      writeCache(`evvy:roster:${state.slug}`, state.roster);
      return;
    } catch (e) { /* fall back to the cached copy */ }
  }
  state.roster = readCache(`evvy:roster:${state.slug}`, []);
}

/* ---------- data ---------- */

async function loadWhoAmI() {
  try {
    state.me = (await api('/api/auth/me')).user;
    state.error = null;
    if (state.me) writeCache('evvy:scanWho', { role: state.me.role });
  } catch (e) {
    // Offline with a previously signed-in staff device: keep going (PoC).
    const who = readCache('evvy:scanWho', null);
    if (!isOnline() && who && ['staff', 'admin'].includes(who.role)) {
      state.me = { role: who.role, offline: true };
      state.error = null;
      return;
    }
    state.me = null;
    state.error = 'unauthorized';
  }
}

async function loadEvents() {
  if (state.error) return;
  try {
    state.events = await api('/api/events');
    if (!state.slug && state.events.length) state.slug = state.events[0].slug;
    if (!state.events.some((e) => e.slug === state.slug) && state.events.length) state.slug = state.events[0].slug;
    if (state.slug) writeCache('evvy:lastEvent', state.slug);
  } catch (e) {
    if (!isOnline() && state.slug) {
      // Degraded offline list: the cached event still scans.
      state.events = [{ slug: state.slug, name: state.slug }];
      return;
    }
    throw e;
  }
}

async function loadCheckpoints() {
  if (state.error || !state.slug) return;
  try {
    state.checkpoints = await api(`/api/events/${encodeURIComponent(state.slug)}/checkpoints`);
    writeCache(`evvy:cp:${state.slug}`, state.checkpoints);
  } catch (e) {
    state.checkpoints = readCache(`evvy:cp:${state.slug}`, []);
    if (!state.checkpoints.length) throw e;
  }
  if (!state.checkpoints.some((c) => c.id === state.checkpointId)) {
    state.checkpointId = state.checkpoints[0]?.id ?? '';
  }
}

async function loadSummary() {
  if (state.error || !state.slug || !isOnline()) return;
  try {
    state.summary = await api(`/api/events/${encodeURIComponent(state.slug)}/checkins/summary`);
  } catch (e) { /* keep last known counts on transient/offline failures */ }
}

/* ---------- check-in ---------- */

async function checkIn(code, { fromCamera = false } = {}) {
  const T = t();
  const ticketCode = String(code || '').trim();
  if (!ticketCode || !state.checkpointId || state.busy) return;
  state.busy = true;
  if (!fromCamera) render();
  if (!isOnline()) {
    await queueScan(ticketCode);
  } else {
    try {
      const res = await api(`/api/events/${encodeURIComponent(state.slug)}/checkins`, {
        method: 'POST',
        body: { ticket_code: ticketCode, checkpoint_id: state.checkpointId },
      });
      state.result = res.duplicate
        ? { ok: true, duplicate: true, message: T.duplicate }
        : { ok: true, message: T.checkedIn };
      await loadSummary();
    } catch (err) {
      if (err.status === undefined) {
        // The request never reached the server (dropped mid-flight) — treat
        // it like an offline scan and queue it.
        await queueScan(ticketCode);
      } else {
        state.result = {
          ok: false,
          message: err.code === 'unknown_ticket' ? T.unknownTicket : T.errorGeneric,
        };
      }
    }
  }
  state.busy = false;
  if (fromCamera) { renderCountsOnly(); renderResultOnly(); } else { render(); }
}

/* ---------- camera ---------- */

async function startCamera() {
  const T = t();
  const video = document.getElementById('cam');
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: false,
    });
    video.srcObject = state.stream;
    await video.play().catch(() => {});
  } catch (err) {
    stopCameraStream();
    state.scanning = false;
    state.cameraNote = T.cameraError;
    render();
    return;
  }

  if (!('BarcodeDetector' in window)) {
    state.cameraNote = T.cameraUnsupported;
    render();
    return;
  }
  state.cameraNote = null;
  try {
    state.detector = new window.BarcodeDetector({ formats: ['qr_code'] });
  } catch (err) {
    state.cameraNote = T.cameraUnsupported;
    render();
    return;
  }

  const tick = async () => {
    if (!state.scanning || !state.detector || !video.srcObject) return;
    try {
      const codes = await state.detector.detect(video);
      const raw = codes[0]?.rawValue;
      if (raw) {
        const now = Date.now();
        if (raw !== state.lastCode || now - state.lastCodeAt > 3000) {
          state.lastCode = raw;
          state.lastCodeAt = now;
          checkIn(raw, { fromCamera: true });
        }
      }
    } catch (e) { /* transient frame errors — keep scanning */ }
  };
  state.scanTimer = setInterval(tick, 350);
}

function stopCameraStream() {
  if (state.scanTimer) { clearInterval(state.scanTimer); state.scanTimer = null; }
  if (state.stream) {
    for (const track of state.stream.getTracks()) track.stop();
    state.stream = null;
  }
  state.detector = null;
}

/* ---------- events ---------- */

document.addEventListener('click', (e) => {
  if (e.target.closest('#langBtn')) {
    state.lang = nextLang(state.lang);
    setLang(state.lang);
    render();
  }
  if (e.target.closest('#camBtn')) {
    if (state.scanning) {
      stopCameraStream();
      state.scanning = false;
      render();
    } else {
      state.scanning = true;
      render();
      startCamera();
    }
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'eventSel') {
    state.slug = e.target.value;
    state.checkpoints = [];
    state.checkpointId = '';
    state.summary = [];
    state.roster = [];
    render();
    (async () => {
      try {
        await loadCheckpoints();
        await loadSummary();
        await refreshRoster();
      } catch (err) { /* next poll retries */ }
      render();
    })();
  }
  if (e.target.id === 'cpSel') {
    state.checkpointId = e.target.value;
  }
});

document.addEventListener('submit', (e) => {
  if (e.target.id === 'manualForm') {
    e.preventDefault();
    const input = e.target.querySelector('#code');
    checkIn(input?.value);
    if (input) input.value = '';
  }
});

// Connectivity flips (offline.js fires these on document).
document.addEventListener('evvy:online', () => {
  updateQueueChip();
  flushQueue().then(refreshRoster);
});
document.addEventListener('evvy:offline', () => {
  updateQueueChip();
});

/* ---------- boot + 5 s live counts ---------- */

(async function init() {
  // lastEvent is written via writeCache (JSON) — parse it the same way.
  try { state.slug = state.slug || readCache('evvy:lastEvent', '') || ''; } catch (e) { /* ignore */ }
  state.queue = makeQueue();
  if (state.queue) {
    try { state.queueCount = await state.queue.count(); } catch (e) { /* ignore */ }
  }
  render();
  await loadWhoAmI();
  await refreshRoster();
  try {
    await loadEvents();
    await loadCheckpoints();
    await loadSummary();
  } catch (err) {
    state.error = err.code || err.message;
  }
  render();
  flushQueue(); // replay scans queued in a previous offline session

  setInterval(async () => {
    if (state.error || !isOnline()) return;
    await loadSummary();
    renderCountsOnly();
  }, 5000);
})();

window.addEventListener('pagehide', stopCameraStream);
