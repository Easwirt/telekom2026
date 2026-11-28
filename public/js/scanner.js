/* Evvy — staff check-in scanner (task 05). ES module, no build step.
   Checkpoint select, camera scanning via BarcodeDetector when the browser
   supports it (with a manual code fallback everywhere else), and live
   per-checkpoint counts polled every 5 s. Staff/admin only. */
import { getLang, setLang, nextLang, translator, api } from './i18n.js';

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
  result: null,       // { ok, duplicate?, message }
  busy: false,
  error: null,
};

const $main = document.getElementById('main');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');

const t = () => translator(DICT, state.lang);
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- rendering ---------- */

function render() {
  const T = t();
  document.documentElement.lang = state.lang;
  $langBtn.textContent = state.lang.toUpperCase();
  $title.textContent = T.title;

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
    const counts = state.summary
      .map((c) => `
        <div class="row between" style="min-height:44px">
          <span>${esc(c.name)}${c.kind === 'entrance' ? ' <span class="tag">entrance</span>' : ''}</span>
          <strong class="big" data-count="${esc(c.id)}">${Number(c.count)}</strong>
        </div>`)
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
      </form>
      ${state.result ? `
      <div class="card ${state.result.ok ? (state.result.duplicate ? '' : 'hero') : ''}"
           style="${state.result.ok ? '' : 'border-color:var(--bad)'}">
        <span class="small muted">${T.lastResult}</span>
        <strong>${state.result.ok ? (state.result.duplicate ? '⚠ ' + T.duplicate : '✓ ' + T.checkedIn) : '✕ ' + esc(state.result.message || T.errorGeneric)}</strong>
      </div>` : ''}
      <div class="card">
        <strong>${T.counts}</strong>
        ${counts || `<p class="muted">${T.loading}</p>`}
      </div>`;
  }
  $main.innerHTML = `${body}<p class="muted" style="text-align:center">${T.poweredBy}</p>`;
}

function renderCountsOnly() {
  // Refresh the count figures without rebuilding the DOM (keeps camera/input state).
  const T = t();
  const card = $main.querySelector('.card:last-of-type');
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

/* ---------- data ---------- */

async function loadWhoAmI() {
  try {
    state.me = (await api('/api/auth/me')).user;
  } catch (e) {
    state.me = null;
    state.error = 'unauthorized';
  }
}

async function loadEvents() {
  if (state.error) return;
  state.events = await api('/api/events');
  if (!state.slug && state.events.length) state.slug = state.events[0].slug;
  if (!state.events.some((e) => e.slug === state.slug) && state.events.length) state.slug = state.events[0].slug;
}

async function loadCheckpoints() {
  if (state.error || !state.slug) return;
  state.checkpoints = await api(`/api/events/${encodeURIComponent(state.slug)}/checkpoints`);
  if (!state.checkpoints.some((c) => c.id === state.checkpointId)) {
    state.checkpointId = state.checkpoints[0]?.id ?? '';
  }
}

async function loadSummary() {
  if (state.error || !state.slug) return;
  state.summary = await api(`/api/events/${encodeURIComponent(state.slug)}/checkins/summary`);
}

/* ---------- check-in ---------- */

async function checkIn(code, { fromCamera = false } = {}) {
  const T = t();
  const ticketCode = String(code || '').trim();
  if (!ticketCode || !state.checkpointId || state.busy) return;
  state.busy = true;
  if (!fromCamera) render();
  try {
    const res = await api(`/api/events/${encodeURIComponent(state.slug)}/checkins`, {
      method: 'POST',
      body: { ticket_code: ticketCode, checkpoint_id: state.checkpointId },
    });
    state.result = res.duplicate
      ? { ok: true, duplicate: true, message: T.duplicate }
      : { ok: true, message: T.checkedIn };
    await loadSummary();
    if (fromCamera) renderCountsOnly(); else render();
  } catch (err) {
    state.result = {
      ok: false,
      message: err.code === 'unknown_ticket' ? T.unknownTicket : T.errorGeneric,
    };
    if (fromCamera) renderCountsOnly(); else render();
  }
  state.busy = false;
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
    render();
    (async () => {
      try {
        await loadCheckpoints();
        await loadSummary();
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

/* ---------- boot + 5 s live counts ---------- */

(async function init() {
  try { state.slug = state.slug || localStorage.getItem('evvy:lastEvent') || ''; } catch (e) { /* ignore */ }
  render();
  await loadWhoAmI();
  try {
    await loadEvents();
    await loadCheckpoints();
    await loadSummary();
  } catch (err) {
    state.error = err.code || err.message;
  }
  render();

  setInterval(async () => {
    if (state.error) return;
    try {
      await loadSummary();
      renderCountsOnly();
    } catch (e) { /* keep last known counts on transient failures */ }
  }, 5000);
})();

window.addEventListener('pagehide', stopCameraStream);
