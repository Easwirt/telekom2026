/* Evvy — live transcription capture (task 30). Speaker/staff/admin page:
   captures the room microphone (optionally with the camera) via
   getUserMedia, records continuous webm/opus with MediaRecorder (~5 s
   chunks) and uploads every chunk to
   POST /api/events/:slug/sessions/:id/audio-chunk. The server transcribes
   chunks (OpenAI-compatible STT) and pushes live captions over the caption
   WS; when server STT is unavailable the page falls back to the Web Speech
   API on this device and posts final lines as captions (task 23 route).
   Brief offline periods are bridged with an IndexedDB chunk queue.
   A clear "Recording" indicator is shown while capture is active. */
import { api, ApiError } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { DICT } from './i18n/transcribe.js';

const main = document.getElementById('main');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const T = () => translator(DICT, state.lang);

const CHUNK_MS = 5000; // MediaRecorder timeslice (~5 s chunks, task spec)
const SPEECH_LANG = { en: 'en-US', sk: 'sk-SK', de: 'de-DE' };

const state = {
  lang: getLang(),
  user: null,
  devAvailable: false,
  events: [],
  slug: new URLSearchParams(location.search).get('event') || '',
  sessions: [],
  sessionId: '',
  srcLang: getLang(),
  withVideo: false,
  recordReplay: true,
  // capture runtime
  phase: 'idle', // idle | recording | stopping | done
  stream: null,
  recorder: null,
  mimeType: '',
  audioCtx: null,
  analyser: null,
  meterRaf: 0,
  startedAt: 0,
  elapsedTimer: 0,
  seq: 0,
  handle: '', // local key of the current recording (known before the server recId)
  recId: null, // server recId of the current recording (null until the first chunk is accepted)
  recIds: new Map(), // local handle -> server recId, for every recording still uploading
  finishPending: '', // local handle whose finish call still has to succeed (offline Stop)
  finishSession: '', // session the stopped recording belongs to
  inflight: new Set(), // chunk enqueue promises still running (awaited on Stop)
  capQueue: [], // Web Speech lines waiting for a recId or for the network
  lastCapEnd: 0, // end (ms from start) of the last Web Speech line
  captions: [],
  sttMode: 'unknown', // unknown | server | webspeech | none
  sttConfigured: null, // null = unknown; false = server path labelled "needs STT endpoint"
  recognition: null,
  queueCount: 0,
  status: '',
  loginEmail: '',
};

// Microphone capture needs a secure context (HTTPS or localhost).
const canCapture = () => Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia);

// ---------- IndexedDB chunk queue (brief offline periods) -------------------
const DB_NAME = 'evvy-transcribe';
const STORE = 'chunks';
let dbPromise = null;

function idb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((err) => { dbPromise = null; throw err; });
  }
  return dbPromise;
}

async function idbAdd(item) {
  const db = await idb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).add(item);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function idbOldest() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).openCursor();
    req.onsuccess = () => resolve(req.result ? { id: req.result.key, value: req.result.value } : null);
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(id) {
  const db = await idb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function idbCount() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---------- helpers ---------------------------------------------------------

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function fmtElapsed(ms) {
  const total = Math.floor(ms / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function setStatus(text) {
  state.status = text;
  const el = document.getElementById('uploadStatus');
  if (el) el.textContent = text;
}

function pushCaptionLine(text) {
  if (!text) return;
  state.captions.push(text);
  if (state.captions.length > 200) state.captions.splice(0, state.captions.length - 200);
  const box = document.getElementById('capPreview');
  if (box) {
    const wait = box.querySelector('.capwait');
    if (wait) wait.remove();
    const line = document.createElement('div');
    line.className = 'capline';
    line.innerHTML = `<p>${esc(text)}</p>`;
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }
}

function sessionApi(sessionId = state.sessionId) {
  return `/api/events/${encodeURIComponent(state.slug)}/sessions/${encodeURIComponent(sessionId)}`;
}

// ---------- chunk upload ----------------------------------------------------

// recId is the server id of the chunk's recording; null only for seq 0 (the
// opening chunk, which creates the recording).
async function sendChunk(item, recId) {
  const body = new FormData();
  body.append('chunk', item.blob, `chunk-${item.seq}.webm`);
  body.append('seq', String(item.seq));
  body.append('lang', state.srcLang);
  body.append('offsetMs', String(item.offsetMs));
  if (item.hasVideo) body.append('hasVideo', '1');
  if (recId) body.append('recId', recId);
  const res = await fetch(`${sessionApi(item.sessionId)}/audio-chunk`, {
    method: 'POST',
    body,
    credentials: 'same-origin',
  });
  if (!res.ok) {
    let code = '';
    try { code = (await res.json()).error ?? ''; } catch { /* non-JSON */ }
    const err = new ApiError(res.status, code || `HTTP ${res.status}`);
    err.code = code;
    throw err;
  }
  return res.json();
}

// Chunks that IndexedDB could not store (private mode, quota) wait in memory.
const memQueue = [];
// Recordings whose opening chunk was rejected for good: their later chunks
// can never be attached, so they are dropped instead of waiting forever.
const deadHandles = new Set();
let drainChain = Promise.resolve();

async function oldestQueued() {
  if (memQueue.length) return { id: null, value: memQueue[0] };
  return idbOldest();
}

async function removeQueued(entry) {
  if (entry.id === null) memQueue.shift();
  else await idbDelete(entry.id);
}

async function countQueued() {
  let n = memQueue.length;
  try { n += await idbCount(); } catch { /* IndexedDB unavailable */ }
  return n;
}

// Number of queued chunks of one recording (IndexedDB + memory).
async function queuedFor(handle) {
  let n = memQueue.filter((c) => c.handle === handle).length;
  try {
    const db = await idb();
    n += await new Promise((resolve, reject) => {
      let count = 0;
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return resolve(count);
        if (cur.value.handle === handle) count++;
        cur.continue();
      };
      req.onerror = () => reject(req.error);
    });
  } catch { /* IndexedDB unavailable — memory queue only */ }
  return n;
}

// Uploads queued chunks oldest first. Calls never overlap (drainChain), a
// chunk with seq > 0 waits until its recording has a server recId, and only
// a network failure stops the drain — the chunk then stays queued.
function drain() {
  const run = drainChain.then(drainOnce).catch(() => setStatus(T().statusFail));
  drainChain = run;
  return run;
}

async function drainOnce() {
  for (;;) {
    const entry = await oldestQueued();
    if (!entry) break;
    const item = entry.value;
    const recId = state.recIds.get(item.handle) ?? null;
    if (!recId && item.seq > 0) {
      if (deadHandles.has(item.handle)) {
        await removeQueued(entry); // its recording never opened — nothing to attach to
        continue;
      }
      break; // wait for the opening chunk (seq 0) of this recording
    }
    try {
      setStatus(`${T().statusRetrying} (${await countQueued()})`);
      const data = await sendChunk(item, recId);
      await removeQueued(entry);
      acceptChunkResponse(item, data);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) break; // session expired
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
        await removeQueued(entry); // server rejected it permanently — drop
        if (item.seq === 0 && !recId) deadHandles.add(item.handle);
        continue;
      }
      break; // still offline — stop draining, retry on the next trigger
    }
  }
  const pending = await countQueued();
  state.queueCount = pending;
  if (pending === 0 || state.phase === 'recording') {
    setStatus(pending ? `${T().statusQueued} (${pending})` : T().statusUploaded);
  }
}

function acceptChunkResponse(item, data) {
  if (data.recId) {
    state.recIds.set(item.handle, data.recId);
    if (item.handle === state.handle) state.recId = data.recId;
    void flushCaptions(); // Web Speech lines waiting for this recId
  }
  const current = item.handle === state.handle && state.phase === 'recording';
  if (!current) return;
  if (data.transcribed) {
    // Server STT is live and pushed captions — keep the browser fallback off.
    if (state.sttMode === 'unknown') state.sttMode = 'server';
    for (const c of data.captions ?? []) pushCaptionLine(c.text);
  } else if (state.sttMode === 'unknown' || state.sttMode === 'server') {
    // Server STT unavailable → use the Web Speech API on this device.
    state.sttMode = 'unavailable';
    state.sttConfigured = data.stt === 'unavailable'; // false = needs STT endpoint
    startWebSpeech();
    render();
  }
}

// Every chunk is written to IndexedDB first (durable across reloads and
// offline periods), then drained. The returned promise settles once the
// queue has been tried, so Stop can wait for the final chunk.
async function enqueueChunk(blob, offsetMs) {
  const item = {
    seq: state.seq++,
    blob,
    offsetMs,
    sessionId: state.sessionId,
    handle: state.handle,
    hasVideo: state.withVideo,
    at: Date.now(),
  };
  try {
    await idbAdd(item);
  } catch {
    memQueue.push(item);
  }
  return drain();
}

// ---------- Web Speech lines -> captions (with rec_id + timing) -------------

// A line waits in capQueue until it can be stored: with a recording it needs
// the recording's server recId; the post retries while offline.
function queueCaption(line) {
  state.capQueue.push(line);
  return flushCaptions();
}

let capChain = Promise.resolve();

function flushCaptions() {
  const run = capChain.then(flushCaptionsOnce).catch(() => {});
  capChain = run;
  return run;
}

async function flushCaptionsOnce() {
  for (const line of [...state.capQueue]) {
    let url;
    if (line.recording) {
      const recId = state.recIds.get(line.handle);
      if (!recId) continue; // the opening chunk has not returned its recId yet
      url = `${sessionApi(line.sessionId)}/recordings/${recId}/caption`;
    } else {
      url = `/api/events/${encodeURIComponent(state.slug)}/captions`; // live only, no replay
    }
    const body = line.recording
      ? { text: line.text, lang: line.lang, startMs: line.startMs, endMs: line.endMs }
      : { sessionId: line.sessionId, lang: line.lang, text: line.text };
    try {
      await api(url, { method: 'POST', body });
    } catch (err) {
      if (!(err instanceof ApiError)) break; // network: keep the line for later
      // rejected for good (closed recording, bad input, session expired): drop it
    }
    state.capQueue = state.capQueue.filter((l) => l !== line);
  }
}

// ---------- Web Speech fallback (browser STT when server STT is down) -------

function startWebSpeech() {
  if (state.sttMode === 'webspeech' || state.phase !== 'recording') return;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    state.sttMode = 'none';
    setStatus(T().sttWebSpeechUnsupported);
    render(); // surface the hint under the controls
    return;
  }
  state.sttMode = 'webspeech';
  setStatus(T().sttWebSpeech);
  const rec = new SR();
  rec.lang = SPEECH_LANG[state.srcLang] ?? 'en-US';
  rec.continuous = true;
  rec.interimResults = true;
  rec.onresult = (event) => {
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      if (result.isFinal && result[0]?.transcript?.trim()) {
        const text = result[0].transcript.trim().slice(0, 2000);
        pushCaptionLine(text);
        // Timing relative to the recording start: each line starts where the
        // previous one ended, so the replay VTT and the AI post-pass see it.
        const nowMs = Math.max(0, Date.now() - state.startedAt);
        const startMs = Math.min(state.lastCapEnd, nowMs);
        const endMs = Math.max(nowMs, startMs + 1);
        state.lastCapEnd = endMs;
        void queueCaption({
          handle: state.handle,
          recording: state.recordReplay,
          sessionId: state.sessionId,
          lang: state.srcLang,
          text,
          startMs,
          endMs,
        });
      }
    }
  };
  rec.onend = () => {
    // Chrome ends the session periodically — restart while still recording.
    if (state.sttMode === 'webspeech' && state.phase === 'recording') {
      try { rec.start(); } catch { /* already started */ }
    }
  };
  rec.onerror = () => { /* transient — onend restarts */ };
  try { rec.start(); } catch { /* already started */ }
  state.recognition = rec;
  render();
}

function stopWebSpeech() {
  if (state.recognition) {
    state.recognition.onend = null;
    try { state.recognition.stop(); } catch { /* ignore */ }
    state.recognition = null;
  }
}

// ---------- capture ---------------------------------------------------------

function pickMimeType(withVideo) {
  const candidates = withVideo
    ? ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm']
    : ['audio/webm;codecs=opus', 'audio/webm'];
  for (const type of candidates) {
    if (window.MediaRecorder?.isTypeSupported?.(type)) return type;
  }
  return '';
}

async function startCapture() {
  const TT = T();
  if (!canCapture()) { // plain http or no mic API: say why, do not fail silently
    setStatus(TT.needsHttps);
    toast(TT.needsHttps);
    render();
    return;
  }
  if (!['idle', 'done'].includes(state.phase) || !state.sessionId || state.finishPending) return;
  state.phase = 'recording';
  state.handle = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  state.recId = null;
  state.seq = 0;
  state.lastCapEnd = 0;
  state.captions = [];
  state.sttMode = 'unknown';
  setStatus(TT.starting);
  render();
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: state.withVideo ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    });
  } catch {
    state.phase = 'idle';
    setStatus(TT.errorGeneric);
    toast(TT.errorGeneric);
    render();
    return;
  }

  // Level meter: RMS of the mic signal, animated on the shared .meter bar.
  try {
    state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = state.audioCtx.createMediaStreamSource(state.stream);
    state.analyser = state.audioCtx.createAnalyser();
    state.analyser.fftSize = 1024;
    src.connect(state.analyser);
  } catch { /* meter is cosmetic — never blocks capture */ }

  state.mimeType = pickMimeType(state.withVideo);
  state.recorder = new MediaRecorder(state.stream, state.mimeType ? { mimeType: state.mimeType } : undefined);
  // Also fires for the final chunk after stop() — Stop waits for it.
  state.recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) {
      const offset = Date.now() - state.startedAt;
      const p = enqueueChunk(e.data, Math.max(0, offset - CHUNK_MS));
      state.inflight.add(p);
      p.finally(() => state.inflight.delete(p));
    }
  };
  state.recorder.start(CHUNK_MS);
  state.startedAt = Date.now();
  state.elapsedTimer = setInterval(() => {
    const el = document.getElementById('elapsed');
    if (el) el.textContent = fmtElapsed(Date.now() - state.startedAt);
  }, 500);
  drawLevel();
  setStatus(T().statusIdle);
  render();
}

async function stopCapture() {
  const TT = T();
  if (state.phase !== 'recording') return state.recId;
  state.phase = 'stopping';
  setStatus(TT.stopping);
  render();
  stopWebSpeech();
  const recorder = state.recorder;
  if (recorder && recorder.state !== 'inactive') {
    await new Promise((resolve) => {
      recorder.onstop = resolve;
      try { recorder.stop(); } catch { resolve(); }
    });
  }
  if (state.meterRaf) cancelAnimationFrame(state.meterRaf);
  if (state.elapsedTimer) clearInterval(state.elapsedTimer);
  state.recorder = null;
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  state.audioCtx?.close().catch(() => {});
  state.audioCtx = null;

  // Every chunk captured so far — including the one stop() produced — is in
  // the queue before the recording may be finished.
  await Promise.all([...state.inflight]);
  state.finishSession = state.sessionId;
  state.finishPending = state.recordReplay ? state.handle : '';
  state.phase = 'done';
  render();
  return completeRecording();
}

// Drains the queued chunks and captions of the stopped recording, then calls
// finish. Offline, the finish stays pending: the 'online' event calls this again.
let completing = false;
async function completeRecording() {
  const TT = T();
  const handle = state.finishPending;
  if (!handle || completing) return null;
  completing = true;
  try {
    setStatus(TT.stopping);
    await drain();
    await flushCaptions();
    const recId = state.recIds.get(handle) ?? null;
    const left = await queuedFor(handle);
    if (!recId && left === 0) {
      // The opening chunk never reached the server: its lines cannot be attached.
      state.capQueue = state.capQueue.filter((l) => l.handle !== handle);
    }
    if (left > 0 || state.capQueue.some((l) => l.handle === handle)) {
      setStatus(`${TT.statusQueued} (${left})`);
      render();
      return null; // still offline — retried on 'online'
    }
    state.finishPending = '';
    if (!recId) {
      setStatus(TT.errorGeneric);
      render();
      return null;
    }
    try {
      const data = await api(`${sessionApi(state.finishSession)}/recordings/${recId}/finish`, { method: 'POST', body: {} });
      if (handle === state.handle) state.recId = data.recId ?? recId;
      setStatus(TT.doneReady);
      render();
      return recId;
    } catch (err) {
      if (err instanceof ApiError) {
        setStatus(TT.errorGeneric);
      } else {
        state.finishPending = handle; // network: finish again when back online
        setStatus(TT.finishWaiting);
      }
      render();
      return null;
    }
  } finally {
    completing = false;
  }
}

function drawLevel() {
  const fill = document.getElementById('levelfill');
  if (state.analyser && fill) {
    const data = new Uint8Array(state.analyser.fftSize);
    state.analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / data.length);
    fill.style.width = `${Math.min(100, Math.round(rms * 220))}%`;
  }
  if (state.phase === 'recording') state.meterRaf = requestAnimationFrame(drawLevel);
}

// ---------- render ----------------------------------------------------------

function loginCard() {
  const TT = T();
  return `<section class="card login">
    <h2>${esc(TT.trTitle)}</h2>
    <p class="muted">${esc(TT.signInNeeded)}</p>
    <form id="loginform" class="login-form">
      <input type="email" name="email" placeholder="${esc(TT.emailLabel)}" autocomplete="email" inputmode="email" required value="${esc(state.loginEmail)}">
      <button class="btn primary block" type="submit">${esc(TT.sendLink)}</button>
    </form>
    <div id="loginmsg" class="small" role="status" style="min-height:18px"></div>
    ${state.devAvailable ? `<button id="devbtn" class="btn block">🛠 ${esc(TT.devLogin)}</button>` : ''}
    <a class="btn block" href="/hub.html">${esc(TT.backHub)}</a>
  </section>`;
}

function controlsHtml() {
  const TT = T();
  const rec = state.phase === 'recording';
  const sessions = state.sessions
    .map((s) => `<option value="${esc(s.id)}" ${s.id === state.sessionId ? 'selected' : ''}>${esc(s.title)} (${esc(s.start)}–${esc(s.end)})</option>`)
    .join('');
  const langs = ['en', 'sk', 'de']
    .map((l) => `<option value="${l}" ${l === state.srcLang ? 'selected' : ''}>${l.toUpperCase()}</option>`)
    .join('');
  return `
    <div class="recstrip ${rec ? 'on' : ''}" id="recstrip" role="status">
      <span class="recdot" aria-hidden="true"></span>
      <span class="recbadge">${esc(TT.recBadge)}</span>
      <span class="recdot-text">${esc(TT.recNotice)}</span>
    </div>
    <section class="card">
      <label class="field"><span class="small muted">${esc(TT.pickEvent)}</span>
        <select id="eventpick">${state.events.map((e) => `<option value="${esc(e.slug)}" ${e.slug === state.slug ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select>
      </label>
      <label class="field"><span class="small muted">${esc(TT.pickSession)}</span>
        <select id="sessionpick" ${rec ? 'disabled' : ''}>${sessions}</select>
      </label>
      <label class="field"><span class="small muted">${esc(TT.sourceLang)}</span>
        <select id="langpick" ${rec ? 'disabled' : ''}>${langs}</select>
      </label>
      <div class="sugg" role="group" aria-label="${esc(TT.recordReplay)}">
        <button class="chip ${state.recordReplay ? 'on' : ''}" data-toggle="recordReplay" aria-pressed="${state.recordReplay}" ${rec ? 'disabled' : ''}>⏺ ${esc(TT.recordReplay)}</button>
        <button class="chip ${state.withVideo ? 'on' : ''}" data-toggle="withVideo" aria-pressed="${state.withVideo}" ${rec ? 'disabled' : ''}>🎥 ${state.withVideo ? esc(TT.camOn) : esc(TT.camOff)}</button>
      </div>
      <div class="row between">
        <span class="small muted num" id="elapsed">${rec || state.phase === 'stopping' ? fmtElapsed(Date.now() - state.startedAt) : '00:00'}</span>
        <span class="small muted" id="uploadStatus" role="status">${esc(state.status || TT.statusIdle)}</span>
      </div>
      <label class="field"><span class="small muted">${esc(TT.levelLabel)}</span>
        <span class="bar"><span id="levelfill" style="width:0%"></span></span>
      </label>
      ${canCapture() ? '' : `<p class="small warn-text" role="alert">${esc(TT.needsHttps)}</p>`}
      <div class="row">
        ${rec || state.phase === 'stopping'
          ? `<button class="btn danger block" id="stopbtn" ${state.phase === 'stopping' ? 'disabled' : ''}>■ ${esc(TT.stop)}</button>`
          : `<button class="btn primary block" id="startbtn" ${canCapture() ? '' : 'disabled'}>● ${esc(TT.start)}</button>`}
      </div>
      ${state.sttMode === 'none' ? `<p class="small warn-text">${esc(TT.sttWebSpeechUnsupported)}</p>` : ''}
      ${state.sttMode === 'webspeech' ? `<p class="small muted">${esc(TT.sttWebSpeech)}</p>` : ''}
      ${state.sttMode === 'server' ? `<p class="small muted">${esc(TT.sttServer)}</p>` : ''}
      ${state.sttConfigured === false ? `<p class="small muted">${esc(TT.sttNeedsEndpoint)}</p>` : ''}
      ${state.phase === 'done' && state.recId && !state.finishPending ? `<a class="btn primary block" href="/replay.html?e=${encodeURIComponent(state.slug)}&s=${encodeURIComponent(state.finishSession || state.sessionId)}">${esc(TT.openReplay)} ↗</a>` : ''}
    </section>
    <section class="stack">
      <h3 class="eyebrow">${esc(TT.captionsPreview)}</h3>
      <div class="captions capview" id="capPreview" aria-live="polite">
        ${state.captions.length
          ? state.captions.map((c) => `<div class="capline"><p>${esc(c)}</p></div>`).join('')
          : `<p class="capwait">${esc(TT.noCaptions)}</p>`}
      </div>
    </section>`;
}

function render() {
  const TT = T();
  document.title = `Evvy — ${TT.trTitle}`;
  document.getElementById('pageTitle').textContent = TT.trTitle;
  if (!state.user || !['admin', 'staff', 'speaker'].includes(state.user.role)) {
    main.innerHTML = loginCard();
    wireLogin();
    return;
  }
  main.innerHTML = controlsHtml();
  wireControls();
}

function wireLogin() {
  const TT = T();
  const form = document.getElementById('loginform');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const msg = document.getElementById('loginmsg');
    if (!isEmail(form.email.value)) { msg.textContent = TT.errorGeneric; return; }
    state.loginEmail = form.email.value.trim();
    try {
      await api('/api/auth/request', { method: 'POST', body: { email: state.loginEmail } });
      msg.textContent = TT.linkSent;
    } catch {
      msg.textContent = TT.errorGeneric;
    }
  };
  document.getElementById('devbtn')?.addEventListener('click', async () => {
    try {
      await devLogin(isEmail(state.loginEmail) ? state.loginEmail : 'staff@example.com', 'staff');
      location.reload();
    } catch {
      document.getElementById('loginmsg').textContent = TT.errorGeneric;
    }
  });
}

function wireControls() {
  document.getElementById('eventpick')?.addEventListener('change', async (e) => {
    if (!['idle', 'done'].includes(state.phase)) return;
    state.slug = e.target.value;
    await loadSessions();
    render();
  });
  document.getElementById('sessionpick')?.addEventListener('change', (e) => {
    state.sessionId = e.target.value;
  });
  document.getElementById('langpick')?.addEventListener('change', (e) => {
    state.srcLang = e.target.value;
  });
  for (const btn of main.querySelectorAll('[data-toggle]')) {
    btn.addEventListener('click', () => {
      if (!['idle', 'done'].includes(state.phase)) return;
      state[btn.dataset.toggle] = !state[btn.dataset.toggle];
      render();
    });
  }
  document.getElementById('startbtn')?.addEventListener('click', startCapture);
  document.getElementById('stopbtn')?.addEventListener('click', () => stopCapture().catch(() => {}));
}

// ---------- boot ------------------------------------------------------------

async function loadSessions() {
  const config = await api(`/api/events/${encodeURIComponent(state.slug)}/config`);
  state.sessions = config.sessions ?? [];
  if (!state.sessions.some((s) => s.id === state.sessionId)) {
    state.sessionId = state.sessions[0]?.id ?? '';
  }
}

async function boot() {
  const langBtn = document.getElementById('langBtn');
  langBtn.textContent = state.lang.toUpperCase();
  langBtn.onclick = () => {
    setLang(nextLang(state.lang));
    location.reload();
  };

  try { state.user = await getSession(); } catch { state.user = null; }
  state.devAvailable = await devLoginAvailable();
  try { state.events = await api('/api/events'); } catch { state.events = []; }
  if (!state.slug) state.slug = state.events[0]?.slug ?? '';
  if (state.user && ['admin', 'staff', 'speaker'].includes(state.user.role) && state.slug) {
    try { await loadSessions(); } catch { state.sessions = []; }
  }
  render();

  // Back online: upload what is queued and finish a recording that waited.
  window.addEventListener('online', () => {
    void (state.finishPending ? completeRecording() : drain());
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.phase === 'recording' || state.finishPending) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

boot();
