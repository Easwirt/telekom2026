/* Evvy — session replay (task 30). Attendee page: video/audio player with a
   captions <track> from transcript.vtt (translated VTTs come from
   ?lang=sk|de via the shared caption translation cache), a clickable
   transcript that follows playback and seeks on tap, transcript search,
   chapters, AI summary + key quotes, and a transcript download. Public page;
   draft events stay protected by the events router guard. */
import { api, ApiError } from './api.js';
import { getLang, setLang, nextLang, translator, normalizeLang } from './i18n.js';
import { DICT } from './i18n/transcribe.js';

const main = document.getElementById('main');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const T = () => translator(DICT, state.lang);

const params = new URLSearchParams(location.search);
const state = {
  lang: normalizeLang(getLang()),
  slug: params.get('e') || '',
  sessionId: params.get('s') || '',
  data: null, // replay payload
  error: '',
  query: '',
  follow: true,
};

// ---------- helpers ---------------------------------------------------------

function fmtClock(ms) {
  const total = Math.max(0, Math.floor((ms ?? 0) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function media() {
  return document.getElementById('player');
}

function seekTo(ms) {
  const el = media();
  if (!el) return;
  try {
    el.currentTime = Math.max(0, ms / 1000);
    el.play().catch(() => { /* autoplay policy — user tapped anyway */ });
  } catch { /* not ready yet */ }
}

function highlightActive(ms) {
  const lines = main.querySelectorAll('[data-start]');
  let current = null;
  for (const line of lines) {
    const start = Number(line.dataset.start);
    const end = Number(line.dataset.end ?? start + 3000);
    const on = ms >= start && ms < end;
    line.classList.toggle('on', on);
    if (on) current = line;
  }
  if (current && state.follow && !isHiddenBySearch(current)) {
    current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

function isHiddenBySearch(el) {
  return el instanceof HTMLElement && el.style.display === 'none';
}

function vttUrl(lang) {
  const base = state.data?.rec?.vtt;
  if (!base) return '';
  return lang === 'en' ? base : `${base}?lang=${encodeURIComponent(lang)}`;
}

// ---------- render ----------------------------------------------------------

function playerHtml() {
  const TT = T();
  const rec = state.data.rec;
  const mediaTag = rec.has_video ? 'video' : 'audio';
  return `
    <section class="card player-card">
      <div class="row between wrap">
        <strong>${esc(state.data.session?.title ?? TT.replayTitle)}</strong>
        ${rec.demo ? `<span class="tag">${esc(TT.demoTag)}</span>` : ''}
      </div>
      <${mediaTag} id="player" class="player" controls preload="metadata" playsinline src="${esc(rec.url)}">
        <track kind="captions" id="captrack" label="${esc(TT.captionsLang)}" srclang="${esc(state.lang)}" src="${esc(vttUrl(state.lang))}" default>
      </${mediaTag}>
      <div class="sugg" role="group" aria-label="${esc(TT.captionsLang)}">
        ${['en', 'sk', 'de'].map((l) => `<button class="chip ${l === state.lang ? 'on' : ''}" data-vttlang="${l}">${l.toUpperCase()}</button>`).join('')}
      </div>
      <p class="small muted">${esc(TT.playbackNote)}</p>
    </section>`;
}

function transcriptHtml() {
  const TT = T();
  const q = state.query.trim().toLowerCase();
  const lines = state.data.transcript ?? [];
  const visible = lines.filter((l) => !q || l.text.toLowerCase().includes(q));
  return `
    <section class="stack">
      <div class="row between">
        <h3 class="eyebrow">${esc(TT.transcript)}</h3>
        <label class="small muted follow"><input type="checkbox" id="followbox" ${state.follow ? 'checked' : ''}> ${state.lang === 'sk' ? 'nasledovať' : state.lang === 'de' ? 'mitfahren' : 'follow'}</label>
      </div>
      <input type="search" id="searchbox" class="searchbox" placeholder="${esc(TT.searchPlaceholder)}" value="${esc(state.query)}" autocomplete="off">
      ${lines.length === 0
        ? `<p class="small muted">${esc(TT.replayMissing)}</p>`
        : visible.length === 0
          ? `<p class="small muted">${esc(TT.noMatch)}</p>`
          : `<div class="translist" id="translist">
              ${visible.map((l) => `
                <button class="transline" data-start="${l.start_ms ?? 0}" data-end="${l.end_ms ?? (l.start_ms ?? 0) + 3000}" data-text="${esc(l.text.toLowerCase())}">
                  <time class="num">${esc(fmtClock(l.start_ms))}</time>
                  <span>${esc(l.text)}</span>
                </button>`).join('')}
            </div>`}
      <a class="btn small-btn" href="${esc(state.data.rec.txt)}" download>⬇ ${esc(TT.downloadTranscript)}</a>
    </section>`;
}

function aiHtml() {
  const TT = T();
  const ai = state.data.ai;
  if (!ai || (!ai.summary && !ai.chapters && !ai.quotes)) return '';
  const chapters = Array.isArray(ai.chapters) ? ai.chapters : [];
  const summary = Array.isArray(ai.summary) ? ai.summary : [];
  const quotes = Array.isArray(ai.quotes) ? ai.quotes : [];
  return `
    ${chapters.length ? `<section class="stack">
      <h3 class="eyebrow">${esc(TT.chapters)}</h3>
      <div class="chapterlist">
        ${chapters.map((c) => `<button class="chapter" data-seek="${Number(c.t_ms) || 0}">
          <time class="num">${esc(fmtClock(Number(c.t_ms) || 0))}</time><span>${esc(c.title)}</span>
        </button>`).join('')}
      </div>
    </section>` : ''}
    ${summary.length ? `<section class="card">
      <h3 class="eyebrow">${esc(TT.aiSummary)}</h3>
      <ul class="summary">
        ${summary.map((s) => `<li>${esc(s)}</li>`).join('')}
      </ul>
      ${quotes.length ? `<div class="stack">
        <h3 class="eyebrow">${esc(TT.aiQuotes)}</h3>
        ${quotes.map((q) => `<p class="quote">„${esc(q)}“</p>`).join('')}
      </div>` : ''}
      <p class="small muted">${esc(TT.aiNote)}</p>
    </section>` : ''}`;
}

function render() {
  const TT = T();
  document.title = `Evvy — ${TT.replayTitle}`;
  document.getElementById('pageTitle').textContent = TT.replayTitle;

  if (state.error) {
    main.innerHTML = `<div class="card bad"><p>${esc(state.error)}</p></div><a class="btn block" href="/hub.html">${esc(TT.backHub)}</a>`;
    return;
  }
  if (!state.data) {
    main.innerHTML = `<p class="muted">${esc(TT.loading)}</p>`;
    return;
  }
  main.innerHTML = `
    ${playerHtml()}
    ${transcriptHtml()}
    ${aiHtml()}
  `;
  wirePlayer();
  wireControls();
  highlightActive((media()?.currentTime ?? 0) * 1000);
}

// ---------- events ----------------------------------------------------------

function wirePlayer() {
  const el = media();
  if (!el) return;
  el.addEventListener('timeupdate', () => highlightActive(el.currentTime * 1000));
}

function wireControls() {
  main.querySelectorAll('[data-vttlang]').forEach((chip) => {
    chip.onclick = () => {
      state.lang = chip.dataset.vttlang;
      setLang(state.lang);
      const track = document.getElementById('captrack');
      if (track) track.src = vttUrl(state.lang);
      // translate the clickable transcript too (server caches per language)
      load().then(render).catch(() => render());
    };
  });
  const search = document.getElementById('searchbox');
  if (search) {
    search.oninput = () => {
      state.query = search.value;
      const q = state.query.trim().toLowerCase();
      const list = document.getElementById('translist');
      if (!list) return;
      let visible = 0;
      for (const line of list.querySelectorAll('.transline')) {
        const hit = !q || (line.dataset.text ?? '').includes(q);
        line.style.display = hit ? '' : 'none';
        if (hit) visible++;
      }
      render(); // refresh the no-match line + keep focus below
      const box = document.getElementById('searchbox');
      if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
      void visible;
    };
  }
  const follow = document.getElementById('followbox');
  if (follow) follow.onchange = () => { state.follow = follow.checked; };
  main.querySelectorAll('.transline').forEach((line) => {
    line.onclick = () => seekTo(Number(line.dataset.start));
  });
  main.querySelectorAll('.chapter').forEach((ch) => {
    ch.onclick = () => seekTo(Number(ch.dataset.seek));
  });
}

// ---------- data ------------------------------------------------------------

async function load() {
  if (!state.slug || !state.sessionId) {
    state.error = T().replayMissing;
    return;
  }
  try {
    const recState = await api(`/api/events/${encodeURIComponent(state.slug)}/sessions/${encodeURIComponent(state.sessionId)}/recording-state`);
    if (!recState.replay) {
      state.error = T().replayMissing;
      return;
    }
    state.data = await api(`/api/events/${encodeURIComponent(state.slug)}/recordings/${recState.replay.recId}/replay?lang=${state.lang}`);
    if (state.data.rec?.status !== 'ready') state.error = T().replayMissing;
  } catch (err) {
    state.error = err instanceof ApiError && err.status === 404 ? T().replayMissing : T().errorGeneric;
  }
}

async function boot() {
  const langBtn = document.getElementById('langBtn');
  langBtn.textContent = state.lang.toUpperCase();
  langBtn.onclick = () => {
    setLang(nextLang(state.lang));
    location.reload();
  };
  await load();
  render();
}

boot();
