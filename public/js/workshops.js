/* Evvy — attendee workshops signup (task 18). ES module, no build step.
   Self-mounts into #workshops on register.html: lists sessions with access
   'optional' or 'invite' (from the event config) with sign-up/cancel
   buttons, capacity meters and waitlist positions. Invite-only sessions
   use a shared invite code from events.config.registration (PoC mock). */
import { getLang, setLang, nextLang, translator, api } from './i18n.js';
import { WORKSHOPS_DICT } from './i18n/workshops.js';

const $mount = document.getElementById('workshops');

const state = {
  lang: getLang(),
  slug: new URLSearchParams(location.search).get('event') || '',
  me: null,
  data: null,
  busy: false,
  inviteCodes: {},
  error: null,
  eligible: false,
};

// translator() returns a function; wrap it so `T.key` property access works.
const t = () => {
  const f = translator(WORKSHOPS_DICT, state.lang);
  return new Proxy({}, { get: (_, k) => f(String(k)) });
};
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- rendering ---------- */

function meter(confirmed, capacity) {
  if (!capacity) return '';
  const pct = Math.min(100, Math.round((confirmed / capacity) * 100));
  const left = Math.max(0, capacity - confirmed);
  const T = t();
  return `
    <span class="meter"><span class="bar"><span style="width:${pct}%"></span></span>
      <strong>${Number(confirmed)}/${capacity}</strong></span>
    ${left ? `<span class="small muted">${left} ${T.spotsLeft}</span>` : ''}`;
}

function sessionCard(s) {
  const T = t();
  const isInvite = s.access === 'invite';
  const my = s.my;
  const full = s.capacity != null && s.confirmed >= s.capacity;

  let action = '';
  if (my?.status === 'confirmed') {
    action = `
      <span class="badge ok">✓ ${T.youAreIn}</span>
      <button class="btn ghost" data-cancel="${esc(s.id)}" ${state.busy ? 'disabled' : ''}>${T.cancel}</button>`;
  } else if (my?.status === 'waitlist') {
    action = `
      <span class="badge warn">${T.onWaitlist}${my.position ? ` · ${T.waitlistPos} ${my.position}` : ''}</span>
      <button class="btn ghost" data-cancel="${esc(s.id)}" ${state.busy ? 'disabled' : ''}>${T.cancel}</button>`;
  } else if (isInvite) {
    action = `
      <div class="field">
        <label for="code-${esc(s.id)}">${T.inviteCodeLabel}</label>
        <input id="code-${esc(s.id)}" type="text" autocomplete="off"
               placeholder="${T.invitePlaceholder}" value="${esc(state.inviteCodes[s.id] ?? '')}">
        <button class="btn primary block" data-signup="${esc(s.id)}" ${state.busy ? 'disabled' : ''}>
          ${full ? T.full : T.signUp}</button>
      </div>
      ${full && my == null ? `<span class="small" style="color:var(--warn)">${T.signedUpFull}</span>` : ''}`;
  } else {
    action = `
      <button class="btn primary block" data-signup="${esc(s.id)}" ${state.busy ? 'disabled' : ''}>
        ${full ? T.full : T.signUp}</button>
      ${full ? `<span class="small" style="color:var(--warn)">${T.signedUpFull}</span>` : ''}`;
  }

  return `
    <div class="card" data-session="${esc(s.id)}">
      <div class="row between">
        <strong>${esc(s.title)}</strong>
        ${isInvite ? `<span class="badge">${T.inviteOnly}</span>` : ''}
      </div>
      <span class="small muted">${esc(s.start)}–${esc(s.end)}${s.room ? ' · ' + esc(s.room) : ''}</span>
      ${meter(s.confirmed, s.capacity)}
      ${action}
    </div>`;
}

function render() {
  if (!$mount) return;
  const T = t();
  document.documentElement.lang = state.lang;

  if (!state.me || !state.eligible) {
    $mount.hidden = true;
    $mount.innerHTML = '';
    return;
  }

  const sessions = (state.data?.sessions ?? []).filter((s) => s.access === 'optional' || s.access === 'invite');
  const needName = state.data?.registration?.requireName === true && !String(state.me.name ?? '').trim();

  $mount.hidden = false;
  $mount.innerHTML = `
    <h3 style="margin-top:16px">${T.title}</h3>
    <div class="card">
      <span class="muted small">${T.hint}</span>
      ${needName ? `<p class="small" style="color:var(--warn)">${T.needName}</p>` : ''}
      ${sessions.length ? sessions.map(sessionCard).join('') : `<p class="muted">${T.noSessions}</p>`}
      <p class="small muted">${T.mockNote}</p>
    </div>`;
}

/* ---------- data ---------- */

async function resolveSlug() {
  if (state.slug) return;
  try { state.slug = localStorage.getItem('evvy:lastEvent') || ''; } catch { /* ignore */ }
  if (!state.slug) {
    try {
      const events = await api('/api/events');
      state.slug = events[0]?.slug ?? '';
    } catch { /* ignore */ }
  }
}

async function load() {
  if (!$mount || !state.me || !state.slug) return;
  try {
    state.data = await api(`/api/events/${encodeURIComponent(state.slug)}/my-signups`);
    state.eligible = (state.data.sessions ?? []).some((s) => s.access === 'optional' || s.access === 'invite');
    state.error = null;
  } catch (err) {
    if (err.status === 401) {
      state.me = null;
      state.eligible = false;
    }
  }
  render();
}

async function signUp(sessionId) {
  const T = t();
  state.busy = true;
  render();
  try {
    await api(`/api/events/${encodeURIComponent(state.slug)}/sessions/${encodeURIComponent(sessionId)}/signup`, {
      method: 'POST',
      body: { inviteCode: state.inviteCodes[sessionId] ?? '' },
    });
    state.error = null;
  } catch (err) {
    if (err.code === 'invite_required') {
      const input = $mount.querySelector(`#code-${CSS.escape(sessionId)}`);
      if (input) {
        input.style.borderColor = 'var(--bad)';
        input.focus();
      }
    } else if (err.code === 'name_required') {
      state.error = T.needName;
    } else {
      state.error = T.errorGeneric;
    }
  }
  state.busy = false;
  await load();
}

async function cancelSignup(sessionId) {
  state.busy = true;
  render();
  try {
    await api(`/api/events/${encodeURIComponent(state.slug)}/sessions/${encodeURIComponent(sessionId)}/signup`, {
      method: 'DELETE',
    });
    state.error = null;
  } catch {
    state.error = t().errorGeneric;
  }
  state.busy = false;
  await load();
}

/* ---------- events ---------- */

document.addEventListener('click', (e) => {
  if (e.target.closest('#langBtn')) {
    // checkin.js advances the language; re-render here once it has (task order).
    setTimeout(() => { state.lang = getLang(); render(); }, 0);
    return;
  }
  const up = e.target.closest('[data-signup]');
  if (up) {
    const card = up.closest('[data-session]');
    const input = card?.querySelector('input[type="text"]');
    if (input) state.inviteCodes[up.dataset.signup] = input.value.trim();
    signUp(up.dataset.signup);
    return;
  }
  const cancel = e.target.closest('[data-cancel]');
  if (cancel) cancelSignup(cancel.dataset.cancel);
});

document.addEventListener('input', (e) => {
  if (e.target?.id?.startsWith('code-')) {
    const card = e.target.closest('[data-session]');
    if (card) state.inviteCodes[card.dataset.session] = e.target.value;
  }
});

(async function init() {
  if (!$mount) return;
  try { state.me = (await api('/api/auth/me')).user ?? null; } catch { state.me = null; }
  if (!state.me) { render(); return; }
  await resolveSlug();
  await load();
})();
