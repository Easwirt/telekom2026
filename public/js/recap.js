/* Evvy — event recap (task 24). Phone-first, plain ES module on the Signal
   design. Signed in: tabs — My sessions (inline star rating + review),
   Materials & recordings, Photos (upload + gallery), Survey (fixed 4
   questions) and Share (Web Share API / copy links). Anonymous: the public
   recap (summary, approved photos, recordings, materials) plus a sign-in
   card. Recordings are external https links only (mocked — nothing is
   hosted or transcoded here). */
import { api } from './api.js';
import { getSession, devLoginAvailable, devLogin, requestMagicLink, isEmail } from './auth.js';
import { getLang, setLang, nextLang, translator } from './i18n.js';
import { DICT } from './i18n/recap.js';

const state = {
  lang: getLang(),
  me: null,
  devAvailable: false,
  slug: new URLSearchParams(location.search).get('e') || '',
  events: [],
  tab: 'sessions',
  recap: null, // private recap payload
  pub: null, // public recap payload
  ratings: new Map(), // session_id -> { stars, comment } being edited
  survey: { nps: null, liked: '', improve: '', ret: null },
  busy: false,
  error: '',
  msg: '',
  loginEmail: '',
};

const main = document.getElementById('main');
const langBtn = document.getElementById('langBtn');
const titleEl = document.getElementById('pageTitle');
const adminLink = document.getElementById('adminLink');

const T = () => translator(DICT, state.lang);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

langBtn.textContent = state.lang.toUpperCase();
langBtn.addEventListener('click', () => {
  state.lang = nextLang(state.lang);
  setLang(state.lang);
  langBtn.textContent = state.lang.toUpperCase();
  render();
});

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function copyLink(url) {
  const TT = T();
  const done = () => toast(TT.copied);
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(url).then(done, () => fallbackCopy(url, done));
  } else {
    fallbackCopy(url, done);
  }
}

function fallbackCopy(url, done) {
  const ta = document.createElement('textarea');
  ta.value = url;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); } catch { /* ignore */ }
  ta.remove();
}

function shareUrl() {
  return `${location.origin}/recap.html?e=${encodeURIComponent(state.slug)}`;
}

// Keeps typed-but-unsaved text across re-renders (star/tab clicks rebuild DOM).
function harvestNotes() {
  for (const el of main.querySelectorAll('[data-note]')) {
    const edit = state.ratings.get(el.dataset.note) ?? { stars: 0, comment: '' };
    edit.comment = el.value;
    state.ratings.set(el.dataset.note, edit);
  }
}

function harvestSurveyForm() {
  const liked = main.querySelector('[name=liked]')?.value;
  const improve = main.querySelector('[name=improve]')?.value;
  if (liked !== undefined) state.survey.liked = liked;
  if (improve !== undefined) state.survey.improve = improve;
}

async function shareVia(url, title) {
  const TT = T();
  if (navigator.share) {
    try { await navigator.share({ title, url }); return; } catch { /* cancelled — fall back */ }
  }
  copyLink(url);
}

// ---------- data ----------

async function load() {
  const TT = T();
  state.loading = true;
  render();
  try {
    state.me = await getSession();
    adminLink.hidden = !(state.me && (state.me.role === 'admin' || state.me.role === 'staff'));
    state.devAvailable = await devLoginAvailable();
    state.events = await api('/api/events');
    if (!state.slug && state.events.length) state.slug = state.events[0].slug;
    if (!state.slug) { render(); return; }
    // public part always loads; private only when signed in
    const jobs = [api(`/api/events/${encodeURIComponent(state.slug)}/recap/public`)];
    if (state.me) jobs.push(api(`/api/events/${encodeURIComponent(state.slug)}/recap`));
    const [pub, recap] = await Promise.all(jobs);
    state.pub = pub;
    state.recap = recap ?? null;
    state.error = '';
  } catch (err) {
    state.error = err.status === 404 ? TT.notFound : TT.errorGeneric;
  }
  // seed the editable rating + survey state from the server payload
  state.ratings = new Map(
    (state.recap?.ratings ?? []).map((r) => [r.session_id, { stars: r.stars, comment: r.comment ?? '' }])
  );
  const a = state.recap?.survey?.answers;
  state.survey = a
    ? { nps: a.nps, liked: a.liked ?? '', improve: a.improve ?? '', ret: a.return === true }
    : { nps: null, liked: '', improve: '', ret: null };
  if (state.recap && !state.recap.sessions.length) state.tab = state.tab === 'sessions' ? 'photos' : state.tab;
  state.loading = false;
  render();
}

// ---------- shared pieces ----------

function headHtml() {
  const TT = T();
  const ev = state.pub?.event ?? state.recap?.event;
  titleEl.textContent = ev ? `${TT.title} · ${ev.name}` : TT.title;
  if (state.events.length > 1) {
    return `<div class="sugg" role="tablist" aria-label="Event">
      ${state.events.map((e) => `<button class="chip ${e.slug === state.slug ? 'on' : ''}" data-event="${esc(e.slug)}">${esc(e.name)}</button>`).join('')}
    </div>`;
  }
  return '';
}

function statsHtml() {
  const TT = T();
  const s = state.pub?.stats;
  if (!s) return '';
  return `<div class="tiles">
    <div class="tile"><span class="label">${esc(TT.statsSessions)}</span><span class="value num">${s.sessions}</span></div>
    <div class="tile"><span class="label">${esc(TT.statsSpeakers)}</span><span class="value num">${s.speakers}</span></div>
    <div class="tile"><span class="label">${esc(TT.statsRatings)}</span><span class="value num">${s.ratings}</span></div>
    <div class="tile"><span class="label">${esc(TT.statsAvg)}</span><span class="value num">${s.avg_rating ? s.avg_rating.toFixed(1) : '—'}</span></div>
  </div>`;
}

function materialRow(m) {
  const TT = T();
  const icon = { slides: '📊', doc: '📄', link: '🔗' }[m.kind] ?? '🔗';
  const label = m.kind === 'link' ? TT.open : TT.download;
  return `<div class="mrow">
    <span class="ic" aria-hidden="true">${icon}</span>
    <span class="grow"><strong>${esc(m.title)}</strong><small>${esc(m.session_title ?? TT.title)}</small></span>
    <a class="btn small-btn" href="${esc(m.url ?? '#')}" ${m.kind === 'link' ? 'target="_blank" rel="noopener"' : 'download'}>${esc(label)}</a>
  </div>`;
}

function recordingRow(r) {
  const TT = T();
  return `<div class="mrow">
    <span class="ic" aria-hidden="true">▶️</span>
    <span class="grow"><strong>${esc(r.title)}</strong><small>${esc(r.session_title ?? TT.allSessions)}</small></span>
    <a class="btn small-btn" href="${esc(r.url.startsWith('/') && r.session_id ? `/replay.html?e=${encodeURIComponent(state.slug)}&s=${encodeURIComponent(r.session_id)}` : r.url)}" ${r.url.startsWith('/') && r.session_id ? '' : 'target="_blank" rel="noopener"'}>${esc(TT.watch)}</a>
  </div>`;
}

function photoGrid(photos, { withStatus = false } = {}) {
  const TT = T();
  if (!photos.length) return `<p class="small muted">${esc(TT.noPhotos)}</p>`;
  return `<div class="photogrid">
    ${photos.map((p) => `<figure>
      <img src="${esc(p.url)}" alt="${esc(p.caption ?? '')}" loading="lazy">
      <figcaption>${esc(p.caption ?? '')}${withStatus ? ` · <span class="tag ${p.status === 'approved' ? 'ok' : p.status === 'hidden' ? 'bad' : 'warn'}">${esc(TT[p.status] ?? p.status)}</span>` : ''}</figcaption>
    </figure>`).join('')}
  </div>`;
}

function signInCard() {
  const TT = T();
  return `<section class="card hero">
    <h2>${esc(TT.title)}</h2>
    <p class="muted">${esc(TT.signInNeeded)}</p>
    <form id="loginform" class="stack">
      <label class="field"><span class="small muted">${esc(TT.emailLabel)}</span>
        <input id="loginemail" type="email" inputmode="email" autocomplete="email" required style="min-height:44px" value="${esc(state.loginEmail)}">
      </label>
      <button class="btn primary block" type="submit">${esc(TT.sendLink)}</button>
      ${state.devAvailable ? `<button class="btn block" type="button" id="devlogin">${esc(TT.devLogin)}</button>` : ''}
    </form>
    ${state.msg ? `<p class="small" id="loginmsg">${esc(state.msg)}</p>` : ''}
  </section>`;
}

// ---------- tabs (signed in) ----------

function tabsHtml() {
  const TT = T();
  const tabs = [
    ['sessions', TT.tabSessions],
    ['materials', TT.tabMaterials],
    ['photos', TT.tabPhotos],
    ['survey', TT.tabSurvey],
    ['share', TT.tabShare],
  ];
  return `<div class="tabrow" role="tablist">
    ${tabs.map(([id, label]) => `<button role="tab" aria-selected="${state.tab === id}" class="chip ${state.tab === id ? 'on' : ''}" data-tab="${id}">${esc(label)}</button>`).join('')}
  </div>`;
}

function sessionsTabHtml() {
  const TT = T();
  const sessions = state.recap?.sessions ?? [];
  if (!sessions.length) {
    return `<div class="empty"><span class="empty-icon" aria-hidden="true">🗓️</span><p>${esc(TT.noSessions)}</p></div>`;
  }
  return `<div class="stack">
    ${sessions.map((s) => {
      const edit = state.ratings.get(s.id) ?? { stars: s.my_rating?.stars ?? 0, comment: s.my_rating?.comment ?? '' };
      const stars = [1, 2, 3, 4, 5].map((n) => `<button type="button" class="${edit.stars >= n ? 'on' : ''}" data-star="${esc(s.id)}:${n}" aria-label="${n}★" aria-pressed="${edit.stars >= n}">${edit.stars >= n ? '★' : '☆'}</button>`).join('');
      return `<article class="item ${s.attended ? 'saved' : ''}">
        <div class="row between wrap">
          <strong>${esc(s.title)}</strong>
          ${s.attended ? `<span class="tag acc">${esc(TT.attended)}</span>` : `<span class="tag">${esc(TT.bookmarked)}</span>`}
        </div>
        <p class="small muted">${esc(s.start)}–${esc(s.end)}${s.room_name ? ` · ${esc(TT.room)} ${esc(s.room_name)}` : ''}</p>
        <p class="eyebrow">${esc(TT.rateThis)}</p>
        <div class="stars" data-rate="${esc(s.id)}">${stars}</div>
        <label class="field"><span class="small muted">${esc(TT.yourReview)}</span>
          <textarea class="note" rows="2" data-note="${esc(s.id)}" placeholder="${esc(TT.reviewPlaceholder)}">${esc(edit.comment)}</textarea>
        </label>
        <button class="btn small-btn" type="button" data-save="${esc(s.id)}" style="align-self:flex-start">${esc(TT.save)}</button>
      </article>`;
    }).join('')}
  </div>`;
}

function materialsTabHtml() {
  const TT = T();
  const materials = state.recap?.materials ?? [];
  const recordings = state.recap?.recordings ?? [];
  if (!materials.length && !recordings.length) {
    return `<div class="empty"><span class="empty-icon" aria-hidden="true">📦</span><p>${esc(TT.noMaterials)}</p></div>`;
  }
  return `<div class="stack">
    ${recordings.length ? `<h2 class="eyebrow">${esc(TT.recordings)}</h2>` : ''}
    ${recordings.map(recordingRow).join('')}
    ${recordings.length ? `<p class="small muted">${esc(TT.recordingNote)}</p>` : ''}
    ${materials.length ? `<h2 class="eyebrow">${esc(TT.title)}</h2>` : ''}
    ${materials.map(materialRow).join('')}
  </div>`;
}

function photosTabHtml() {
  const TT = T();
  const mine = state.recap?.photos ?? [];
  const gallery = state.pub?.photos ?? [];
  return `<div class="stack">
    <section class="card">
      <h2>${esc(TT.uploadPhoto)}</h2>
      <p class="small muted">${esc(TT.uploadHint)}</p>
      <form id="photoupload" class="stack">
        <label class="field"><span class="small muted">${esc(TT.captionLabel)}</span>
          <input name="caption" type="text" maxlength="300" placeholder="${esc(TT.captionPlaceholder)}" style="min-height:44px">
        </label>
        <label class="field"><span class="small muted">${esc(TT.chooseFile)}</span>
          <input name="file" type="file" accept="image/jpeg,image/png,image/webp" required>
        </label>
        <button class="btn primary block" type="submit" ${state.busy ? 'disabled' : ''}>${esc(state.busy ? TT.uploading : TT.uploadPhoto)}</button>
      </form>
    </section>
    ${mine.length ? `<section class="stack"><h2 class="eyebrow">${esc(TT.myPhotos)}</h2>${photoGrid(mine, { withStatus: true })}</section>` : ''}
    <section class="stack"><h2 class="eyebrow">${esc(TT.gallery)}</h2>${photoGrid(gallery)}</section>
  </div>`;
}

function surveyTabHtml() {
  const TT = T();
  const s = state.survey;
  const nps = Array.from({ length: 11 }, (_, i) => i);
  return `<section class="card">
    <h2>${esc(TT.surveyTitle)}</h2>
    <p class="small muted">${esc(TT.surveyIntro)}</p>
    <form id="surveyform" class="stack">
      <span class="frow-label">${esc(TT.qNps)}</span>
      <div class="npsrow" role="group" aria-label="${esc(TT.qNps)}">
        ${nps.map((n) => `<button type="button" class="chip ${s.nps === n ? 'on' : ''}" data-nps="${n}" aria-pressed="${s.nps === n}">${n}</button>`).join('')}
      </div>
      <label class="field"><span class="frow-label">${esc(TT.qLiked)}</span>
        <textarea name="liked" rows="2" placeholder="${esc(TT.qLikedPlaceholder)}">${esc(s.liked)}</textarea>
      </label>
      <label class="field"><span class="frow-label">${esc(TT.qImprove)}</span>
        <textarea name="improve" rows="2" placeholder="${esc(TT.qImprovePlaceholder)}">${esc(s.improve)}</textarea>
      </label>
      <span class="frow-label">${esc(TT.qReturn)}</span>
      <div class="sugg" role="group" aria-label="${esc(TT.qReturn)}">
        <button type="button" class="chip ${s.ret === true ? 'on' : ''}" data-ret="yes" aria-pressed="${s.ret === true}">${esc(TT.yes)}</button>
        <button type="button" class="chip ${s.ret === false ? 'on' : ''}" data-ret="no" aria-pressed="${s.ret === false}">${esc(TT.no)}</button>
      </div>
      <button class="btn primary block" type="submit" ${s.nps === null ? 'disabled' : ''}>${esc(TT.submitSurvey)}</button>
      ${state.recap?.survey ? `<p class="small muted">${esc(TT.surveySavedNote)}</p>` : ''}
    </form>
  </section>`;
}

function shareTabHtml() {
  const TT = T();
  const sessions = state.recap?.sessions ?? [];
  const url = shareUrl();
  return `<div class="stack">
    <section class="card">
      <h2>${esc(TT.shareEvent)}</h2>
      <p class="small muted">${esc(TT.shareHint)}</p>
      <div class="row wrap">
        <button class="btn primary" type="button" id="shareevent">${esc(TT.shareEvent)}</button>
        <button class="btn" type="button" id="copyevent">${esc(TT.copyLink)}</button>
      </div>
      <p class="small muted" style="overflow-wrap:anywhere">${esc(url)}</p>
    </section>
    ${sessions.length ? `<section class="stack">
      <h2 class="eyebrow">${esc(TT.shareSession)}</h2>
      ${sessions.map((s) => `<div class="mrow">
        <span class="grow"><strong>${esc(s.title)}</strong><small>${esc(s.start)}–${esc(s.end)}</small></span>
        <button class="btn small-btn" type="button" data-copysession="${esc(s.share_url)}">${esc(TT.copyLink)}</button>
      </div>`).join('')}
    </section>` : ''}
  </div>`;
}

function publicBlocksHtml() {
  const TT = T();
  const pub = state.pub;
  if (!pub) return '';
  const materials = pub.materials ?? [];
  const recordings = pub.recordings ?? [];
  return `<section class="stack">
    <h2 class="eyebrow">${esc(TT.publicTitle)}</h2>
    <p class="small muted">${esc(TT.publicIntro)}</p>
    ${statsHtml()}
    <section class="stack"><h2 class="eyebrow">${esc(TT.gallery)}</h2>${photoGrid(pub.photos ?? [])}</section>
    ${recordings.length ? `<section class="stack"><h2 class="eyebrow">${esc(TT.recordings)}</h2>${recordings.map(recordingRow).join('')}<p class="small muted">${esc(TT.recordingNote)}</p></section>` : ''}
    ${materials.length ? `<section class="stack"><h2 class="eyebrow">${esc(TT.title)}</h2>${materials.map(materialRow).join('')}</section>` : ''}
  </section>`;
}

// ---------- render ----------

function render() {
  const TT = T();
  const ev = state.pub?.event ?? state.recap?.event;
  titleEl.textContent = ev ? `${TT.title} · ${ev.name}` : TT.title;

  if (state.error) {
    main.innerHTML = `${headHtml()}<div class="card bad"><p>${esc(state.error)}</p></div><a class="btn block" href="/hub.html">${esc(TT.backHub)}</a>`;
    return;
  }
  if (!state.slug) {
    main.innerHTML = `<div class="empty"><span class="empty-icon" aria-hidden="true">🎬</span><p>${esc(TT.notFound)}</p></div>`;
    return;
  }
  if (state.loading) {
    main.innerHTML = `<p class="muted">${esc(TT.loading)}</p>`;
    return;
  }

  const parts = [headHtml()];
  if (state.me) {
    parts.push(tabsHtml());
    if (state.tab === 'sessions') parts.push(sessionsTabHtml());
    else if (state.tab === 'materials') parts.push(materialsTabHtml());
    else if (state.tab === 'photos') parts.push(photosTabHtml());
    else if (state.tab === 'survey') parts.push(surveyTabHtml());
    else parts.push(shareTabHtml());
    // keep the public gallery reachable below too
    parts.push(`<hr class="sep">`);
    parts.push(publicBlocksHtml());
  } else {
    parts.push(signInCard());
    parts.push(publicBlocksHtml());
  }
  main.innerHTML = parts.join('');
}

// ---------- events ----------

main.addEventListener('click', async (e) => {
  const TT = T();
  const tabBtn = e.target.closest('[data-tab]');
  if (tabBtn) {
    harvestNotes();
    harvestSurveyForm();
    state.tab = tabBtn.dataset.tab;
    render();
    return;
  }
  const eventBtn = e.target.closest('[data-event]');
  if (eventBtn) {
    state.slug = eventBtn.dataset.event;
    history.replaceState(null, '', `/recap.html?e=${encodeURIComponent(state.slug)}`);
    state.pub = null;
    state.recap = null;
    await load();
    return;
  }
  const starBtn = e.target.closest('[data-star]');
  if (starBtn) {
    const [sid, n] = starBtn.dataset.star.split(':');
    harvestNotes();
    const edit = state.ratings.get(sid) ?? { stars: 0, comment: '' };
    edit.stars = Number(n);
    state.ratings.set(sid, edit);
    render();
    return;
  }
  const saveBtn = e.target.closest('[data-save]');
  if (saveBtn) {
    const sid = saveBtn.dataset.save;
    const edit = state.ratings.get(sid) ?? { stars: 0, comment: '' };
    if (!edit.stars) { toast(TT.rateFirst); return; }
    const noteEl = main.querySelector(`[data-note="${CSS.escape(sid)}"]`);
    edit.comment = noteEl ? noteEl.value : edit.comment;
    try {
      await api(`/api/events/${encodeURIComponent(state.slug)}/ratings/${encodeURIComponent(sid)}`, {
        method: 'PUT',
        body: { stars: edit.stars, comment: edit.comment },
      });
      toast(TT.saved);
      await load();
    } catch {
      toast(TT.errorGeneric);
    }
    return;
  }
  const npsBtn = e.target.closest('[data-nps]');
  if (npsBtn) {
    harvestSurveyForm();
    state.survey.nps = Number(npsBtn.dataset.nps);
    render();
    return;
  }
  const retBtn = e.target.closest('[data-ret]');
  if (retBtn) {
    harvestSurveyForm();
    state.survey.ret = retBtn.dataset.ret === 'yes';
    render();
    return;
  }
  const copySessionBtn = e.target.closest('[data-copysession]');
  if (copySessionBtn) {
    copyLink(`${location.origin}${copySessionBtn.dataset.copysession}`);
    return;
  }
  if (e.target.closest('#copyevent')) { copyLink(shareUrl()); return; }
  if (e.target.closest('#shareevent')) { await shareVia(shareUrl(), state.pub?.event?.name ?? 'Evvy'); return; }
  if (e.target.closest('#devlogin')) {
    try {
      const email = main.querySelector('#loginemail')?.value.trim();
      await devLogin(isEmail(email) ? email : 'att@example.com');
      await load();
    } catch {
      toast(TT.errorGeneric);
    }
    return;
  }
});

main.addEventListener('submit', async (e) => {
  const TT = T();
  if (e.target.id === 'loginform') {
    e.preventDefault();
    const email = main.querySelector('#loginemail')?.value.trim() ?? '';
    if (!isEmail(email)) return;
    state.loginEmail = email;
    try {
      await requestMagicLink(email);
      state.msg = TT.linkSent;
    } catch {
      state.msg = TT.errorGeneric;
    }
    render();
    return;
  }
  if (e.target.id === 'surveyform') {
    e.preventDefault();
    const liked = main.querySelector('[name=liked]')?.value ?? '';
    const improve = main.querySelector('[name=improve]')?.value ?? '';
    try {
      await api(`/api/events/${encodeURIComponent(state.slug)}/survey`, {
        method: 'POST',
        body: { answers: { nps: state.survey.nps, liked, improve, return: state.survey.ret === true } },
      });
      toast(TT.surveySaved);
      await load();
    } catch {
      toast(TT.errorGeneric);
    }
    return;
  }
  if (e.target.id === 'photoupload') {
    e.preventDefault();
    const formEl = e.target;
    const file = formEl.file?.files?.[0];
    if (!file || state.busy) return;
    const body = new FormData();
    body.append('file', file);
    body.append('caption', formEl.caption?.value ?? '');
    state.busy = true;
    render();
    try {
      const res = await fetch(`/api/events/${encodeURIComponent(state.slug)}/photos`, {
        method: 'POST',
        body,
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error('upload failed');
      toast(TT.uploadDone);
      state.busy = false;
      await load();
    } catch {
      state.busy = false;
      toast(TT.uploadFail);
      render();
    }
  }
});

load();
