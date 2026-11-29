/* Evvy organizer dashboard (task 13) — one mobile-friendly place where an
   organizer edits dates/venue, rooms, tracks, speakers and sessions with
   forms (no JSON). Every save goes through /api/admin/events/:slug/… and the
   server broadcasts config_changed over WS; this page listens via
   live-sync.js so open dashboards and attendee screens update live. */

import { api } from './api.js';
import { getSession, devLoginAvailable, devLogin, isEmail } from './auth.js';
import { setLang, storedLang, translator, t as sharedT } from './i18n.js';
import { ORG_I18N } from './i18n/organizer.js';
import { applyAccent } from './accent.js';
import { liveSync } from './live-sync.js';

const LANGS = ['en', 'sk', 'de'];
const state = {
  t: translator(ORG_I18N, storedLang()),
  me: null,
  events: [],
  slug: null,
  tab: 'sessions',
  sessions: [],
  rooms: [],
  speakers: [],
  tracks: [],
  profile: {}, // event sub-object from the public config (venue, accent, …)
  row: null, // event row from the admin list (name, date, status)
  sync: null,
  liveOnline: false,
};

const $root = document.getElementById('org-root');

function tr(key) {
  return state.t(key);
}

function shared(key) {
  return sharedT(storedLang(), key);
}

function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid !== null && kid !== undefined) node.append(kid);
  }
  return node;
}

function toast(message) {
  document.querySelector('.toast')?.remove();
  const node = el('div', { class: 'toast' }, message);
  document.body.append(node);
  setTimeout(() => node.remove(), 2600);
}

async function save(path, method, body) {
  try {
    await api(path, { method, body });
    toast(tr('saved'));
    await refresh();
    renderAll();
    return true;
  } catch (err) {
    toast(err?.status === 400 ? tr('errInvalid') : tr('errGeneric'));
    return false;
  }
}

// ---- data -------------------------------------------------------------------

async function refresh() {
  const slug = state.slug;
  if (!slug) return;
  const [sessions, rooms, speakers, tracks, cfg, events] = await Promise.all([
    api(`/api/admin/events/${slug}/sessions`),
    api(`/api/admin/events/${slug}/rooms`),
    api(`/api/admin/events/${slug}/speakers`),
    api(`/api/admin/events/${slug}/tracks`),
    api(`/api/events/${slug}/config`),
    api('/api/admin/events'),
  ]);
  Object.assign(state, { sessions, rooms, speakers, tracks, events });
  state.profile = cfg?.event ?? {};
  state.row = events.find((e) => e.slug === slug) ?? state.row;
  if (typeof state.profile.accent === 'string' && /^#[0-9a-f]{3,6}$/i.test(state.profile.accent)) {
    applyAccent(state.profile.accent);
  }
}

// Sessions in the same room that overlap in time (organizer-facing warning).
function roomClashes(sessions) {
  const byRoom = new Map();
  for (const s of sessions) {
    if (!s.room) continue;
    if (!byRoom.has(s.room)) byRoom.set(s.room, []);
    byRoom.get(s.room).push(s);
  }
  const out = new Map();
  for (const list of byRoom.values()) {
    list.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.id < b.id ? -1 : 1));
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (b.start >= a.end) break; // sorted: nothing later can overlap a
        if (b.end <= a.start) continue;
        if (!out.has(a.id)) out.set(a.id, []);
        if (!out.has(b.id)) out.set(b.id, []);
        out.get(a.id).push(b);
        out.get(b.id).push(a);
      }
    }
  }
  return out;
}

const roomName = (id) => state.rooms.find((r) => r.id === id)?.name ?? id;
const speakerName = (id) => state.speakers.find((s) => s.id === id)?.name ?? id;

// ---- form helpers -----------------------------------------------------------

function field(labelText, control) {
  return el('label', { class: 'field' }, el('span', {}, labelText), control);
}

function input(attrs) {
  return el('input', attrs);
}

function select(options, value, attrs = {}) {
  const node = el('select', attrs, options.map((o) => el('option', { value: o.value }, o.label)));
  if (value !== undefined && value !== null) node.value = String(value);
  return node;
}

function closeSheet() {
  document.querySelector('.overlay')?.remove();
}

function openSheet(titleText, form) {
  closeSheet();
  const overlay = el('div', {
    class: 'overlay',
    onclick: (ev) => {
      if (ev.target === overlay) overlay.remove();
    },
  });
  overlay.append(el('div', { class: 'sheet' }, el('h2', {}, titleText), form));
  document.body.append(overlay);
}

function formRow(...controls) {
  return el('div', { class: 'row wrap' }, ...controls);
}

function submitRow() {
  return formRow(
    el('button', { class: 'btn primary', type: 'submit' }, tr('save')),
    el('button', { class: 'btn ghost', type: 'button', onclick: closeSheet }, tr('cancel'))
  );
}

// Live clash hint inside session/move forms: flags an overlap in the chosen
// room as the organizer types times.
function listenClash(form) {
  const check = () => {
    const warn = form.querySelector('[data-clash]');
    if (!warn) return;
    const room = form.elements.room?.value || null;
    const start = form.elements.start?.value;
    const end = form.elements.end?.value;
    const skip = form.dataset.editId || null;
    const overlaps = Boolean(room && start && end) && state.sessions.some((s) =>
      s.id !== skip && s.room === room && s.start < end && s.end > start);
    warn.hidden = !overlaps;
  };
  form.addEventListener('input', check);
  form.addEventListener('change', check);
  queueMicrotask(check);
}

function idInput(value, editing) {
  const node = input({
    name: 'id', maxlength: '80', placeholder: 'b3',
    pattern: '[A-Za-z0-9][A-Za-z0-9._:\\-]*', value: value ?? '', required: editing ? null : '',
  });
  if (editing) node.disabled = true;
  return node;
}

// ---- forms ------------------------------------------------------------------

function sessionForm(existing) {
  const editing = Boolean(existing);
  const form = el('form', { class: 'stack', 'data-edit-id': existing?.id ?? '' });
  form.append(
    editing ? el('p', { class: 'muted' }, `#${existing.id}`) : field(tr('fId'), idInput(null, false)),
    field(tr('fTitle'), input({ name: 'title', required: '', maxlength: '200', value: existing?.title ?? '' })),
    formRow(
      field(tr('fStart'), input({ name: 'start', type: 'time', required: '', value: existing?.start ?? '' })),
      field(tr('fEnd'), input({ name: 'end', type: 'time', required: '', value: existing?.end ?? '' }))
    ),
    field(tr('fRoom'), select(
      [{ value: '', label: tr('noRoom') }, ...state.rooms.map((r) => ({ value: r.id, label: r.name }))],
      existing?.room ?? '',
      { name: 'room' }
    )),
    field(tr('fTrack'), select(
      [{ value: '', label: tr('noTrack') }, ...state.tracks.map((t) => ({ value: t.id, label: t.name }))],
      existing?.track ?? '',
      { name: 'track' }
    )),
    field(tr('fCapacity'), input({ name: 'capacity', type: 'number', min: '0', step: '1', value: existing?.capacity ?? '' })),
    field(tr('fAccess'), select(
      [
        { value: 'open', label: tr('accessOpen') },
        { value: 'optional', label: tr('accessOptional') },
        { value: 'invite', label: tr('accessInvite') },
      ],
      existing?.access ?? 'open',
      { name: 'access' }
    )),
    field(tr('fSpeakers'), el('div', { class: 'sugg' },
      state.speakers.map((s) => {
        const box = input({ type: 'checkbox', name: 'speakers', value: s.id });
        box.checked = existing?.speakers?.includes(s.id) ?? false;
        return el('label', { class: 'row', style: 'gap:8px;font-weight:500' }, box, el('span', {}, s.name));
      })
    )),
    field(tr('fTags'), input({ name: 'tags', value: (existing?.tags ?? []).join(', ') })),
    field(tr('fDesc'), el('textarea', { name: 'desc', rows: '3', style: 'min-height:96px' }, existing?.desc ?? '')),
    el('p', { class: 'notice', 'data-clash': '1', hidden: '' }, tr('clashWarn')),
    submitRow()
  );
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const data = new FormData(form);
    const body = {
      title: String(data.get('title') || '').trim(),
      start: String(data.get('start') || ''),
      end: String(data.get('end') || ''),
      room: String(data.get('room') || '') || null,
      track: String(data.get('track') || '') || null,
      capacity: String(data.get('capacity') || '') === '' ? null : Number(data.get('capacity')),
      access: String(data.get('access') || 'open'),
      speakers: data.getAll('speakers'),
      tags: String(data.get('tags') || '').split(',').map((t) => t.trim()).filter(Boolean),
      desc: String(data.get('desc') || '').trim() || null,
    };
    const ok = editing
      ? await save(`/api/admin/events/${state.slug}/sessions/${encodeURIComponent(existing.id)}`, 'PUT', body)
      : await save(`/api/admin/events/${state.slug}/sessions`, 'POST', { id: String(data.get('id') || '').trim(), ...body });
    if (ok) closeSheet();
  };
  listenClash(form);
  return form;
}

function moveForm(existing) {
  const form = el('form', { class: 'stack', 'data-edit-id': existing.id });
  form.append(
    el('p', { class: 'muted' }, tr('moveHint')),
    field(tr('fRoom'), select(
      [{ value: '', label: tr('noRoom') }, ...state.rooms.map((r) => ({ value: r.id, label: r.name }))],
      existing.room ?? '',
      { name: 'room' }
    )),
    formRow(
      field(tr('fStart'), input({ name: 'start', type: 'time', required: '', value: existing.start })),
      field(tr('fEnd'), input({ name: 'end', type: 'time', required: '', value: existing.end }))
    ),
    el('p', { class: 'notice', 'data-clash': '1', hidden: '' }, tr('clashWarn')),
    submitRow()
  );
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const data = new FormData(form);
    const ok = await save(`/api/admin/events/${state.slug}/sessions/${encodeURIComponent(existing.id)}`, 'PUT', {
      room: String(data.get('room') || '') || null,
      start: String(data.get('start') || ''),
      end: String(data.get('end') || ''),
    });
    if (ok) closeSheet();
  };
  listenClash(form);
  return form;
}

function roomForm(existing) {
  const editing = Boolean(existing);
  const form = el('form', { class: 'stack' });
  form.append(
    editing ? el('p', { class: 'muted' }, `#${existing.id}`) : field(tr('fId'), idInput(null, false)),
    field(tr('fName'), input({ name: 'name', required: '', maxlength: '200', value: existing?.name ?? '' })),
    formRow(
      field(tr('fBuilding'), input({ name: 'building', maxlength: '120', value: existing?.building ?? '' })),
      field(tr('fFloor'), input({ name: 'floor', maxlength: '120', value: existing?.floor ?? '' }))
    ),
    field(tr('fCapacity'), input({ name: 'capacity', type: 'number', min: '0', step: '1', value: existing?.capacity ?? 0 })),
    formRow(
      field(tr('fX'), input({ name: 'x', type: 'number', step: 'any', value: existing?.x ?? 0 })),
      field(tr('fY'), input({ name: 'y', type: 'number', step: 'any', value: existing?.y ?? 0 })),
      field(tr('fW'), input({ name: 'w', type: 'number', step: 'any', value: existing?.w ?? 0 })),
      field(tr('fH'), input({ name: 'h', type: 'number', step: 'any', value: existing?.h ?? 0 }))
    ),
    submitRow()
  );
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const data = new FormData(form);
    const num = (key) => (String(data.get(key) || '') === '' ? null : Number(data.get(key)));
    const body = {
      name: String(data.get('name') || '').trim(),
      building: String(data.get('building') || '').trim() || null,
      floor: String(data.get('floor') || '').trim() || null,
      capacity: num('capacity'),
      x: num('x'), y: num('y'), w: num('w'), h: num('h'),
    };
    const ok = editing
      ? await save(`/api/admin/events/${state.slug}/rooms/${encodeURIComponent(existing.id)}`, 'PUT', body)
      : await save(`/api/admin/events/${state.slug}/rooms`, 'POST', { id: String(data.get('id') || '').trim(), ...body });
    if (ok) closeSheet();
  };
  return form;
}

function speakerForm(existing) {
  const editing = Boolean(existing);
  const form = el('form', { class: 'stack' });
  form.append(
    editing ? el('p', { class: 'muted' }, `#${existing.id}`) : field(tr('fId'), idInput(null, false)),
    field(tr('fName'), input({ name: 'name', required: '', maxlength: '200', value: existing?.name ?? '' })),
    field(tr('fRole'), input({ name: 'role', maxlength: '200', value: existing?.role ?? '' })),
    field(tr('fBio'), el('textarea', { name: 'bio', rows: '2', style: 'min-height:72px' }, existing?.bio ?? '')),
    formRow(
      field(tr('fLang'), select(LANGS.map((l) => ({ value: l, label: l.toUpperCase() })), existing?.lang ?? 'en', { name: 'lang' })),
      field(tr('fPhoto'), input({ name: 'photo_url', type: 'url', placeholder: 'https://…', value: existing?.photo_url ?? '' }))
    ),
    field(tr('fLinks'), el('textarea', { name: 'links', rows: '2', style: 'min-height:72px', placeholder: 'LinkedIn | https://…' },
      (existing?.links ?? []).map((l) => [l.label, l.url].filter(Boolean).join(' | ')).join('\n'))),
    submitRow()
  );
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const data = new FormData(form);
    const links = String(data.get('links') || '').split('\n').map((line) => line.trim()).filter(Boolean)
      .map((line) => {
        const [label, url] = line.split('|').map((part) => part.trim());
        return url ? { label, url } : { label: '', url: label };
      })
      .filter((l) => l.url);
    const body = {
      name: String(data.get('name') || '').trim(),
      role: String(data.get('role') || '').trim() || null,
      bio: String(data.get('bio') || '').trim() || null,
      lang: String(data.get('lang') || 'en'),
      photo_url: String(data.get('photo_url') || '').trim() || null,
      links,
    };
    const ok = editing
      ? await save(`/api/admin/events/${state.slug}/speakers/${encodeURIComponent(existing.id)}`, 'PUT', body)
      : await save(`/api/admin/events/${state.slug}/speakers`, 'POST', { id: String(data.get('id') || '').trim(), ...body });
    if (ok) closeSheet();
  };
  return form;
}

function trackForm(existing) {
  const editing = Boolean(existing);
  const form = el('form', { class: 'stack' });
  form.append(
    editing ? el('p', { class: 'muted' }, `#${existing.id}`) : field(tr('fId'), idInput(null, false)),
    field(tr('fName'), input({ name: 'name', required: '', maxlength: '120', value: existing?.name ?? '' })),
    field(tr('fColor'), input({ name: 'color', type: 'color', value: existing?.color ?? '#e20074' })),
    submitRow()
  );
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const data = new FormData(form);
    const body = {
      name: String(data.get('name') || '').trim(),
      color: String(data.get('color') || '').toLowerCase(),
    };
    const ok = editing
      ? await save(`/api/admin/events/${state.slug}/tracks/${encodeURIComponent(existing.id)}`, 'PUT', body)
      : await save(`/api/admin/events/${state.slug}/tracks`, 'POST', { id: String(data.get('id') || '').trim(), ...body });
    if (ok) closeSheet();
  };
  return form;
}

function settingsForm() {
  const p = state.profile;
  const form = el('form', { class: 'stack' });
  const langs = Array.isArray(p.languages) && p.languages.length ? p.languages : ['en'];
  form.append(
    field(tr('fEventName'), input({ name: 'name', required: '', maxlength: '200', value: state.row?.name ?? p.name ?? '' })),
    field(tr('fDate'), input({ name: 'date', type: 'date', value: (state.row?.date || p.date || '').slice(0, 10) })),
    field(tr('fVenue'), input({ name: 'venue', maxlength: '200', value: p.venue ?? '' })),
    field(tr('fTimezone'), input({ name: 'timezone', list: 'tz-list', placeholder: 'Europe/Bratislava', value: p.timezone ?? '' })),
    el('datalist', { id: 'tz-list' },
      ['UTC', 'Europe/Bratislava', 'Europe/Vienna', 'Europe/Berlin', 'Europe/Prague', 'Europe/London'].map((tz) => el('option', { value: tz }))),
    field(tr('fLanguages'), el('div', { class: 'sugg' },
      LANGS.map((l) => {
        const box = input({ type: 'checkbox', name: 'languages', value: l });
        box.checked = langs.includes(l);
        return el('label', { class: 'row', style: 'gap:8px;font-weight:500' }, box, el('span', {}, l.toUpperCase()));
      }))),
    field(tr('fAccent'), input({ name: 'accent', type: 'color', value: /^#[0-9a-fA-F]{6}$/.test(p.accent ?? '') ? p.accent : '#e20074' })),
    submitRow()
  );
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const data = new FormData(form);
    const body = {
      name: String(data.get('name') || '').trim(),
      date: String(data.get('date') || ''),
      venue: String(data.get('venue') || '').trim(),
      timezone: String(data.get('timezone') || '').trim(),
      languages: data.getAll('languages'),
      accent: String(data.get('accent') || '').toLowerCase(),
    };
    const ok = await save(`/api/admin/events/${state.slug}/settings`, 'PUT', body);
    if (ok) closeSheet();
  };
  return form;
}

// ---- rendering --------------------------------------------------------------

function deleteButton(kind, id) {
  const node = el('button', { class: 'btn danger', type: 'button' }, tr('delete'));
  let armed = false;
  let timer = null;
  node.onclick = async () => {
    if (!armed) {
      armed = true;
      node.textContent = tr('deleteSure');
      timer = setTimeout(() => {
        armed = false;
        node.textContent = tr('delete');
      }, 2600);
      return;
    }
    clearTimeout(timer);
    try {
      await api(`/api/admin/events/${state.slug}/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast(tr('deleted'));
      await refresh();
      renderAll();
    } catch {
      toast(tr('errGeneric'));
    }
  };
  return node;
}

function trackChip(id) {
  const track = state.tracks.find((t) => t.id === id);
  if (!track) return null;
  return el('span', { class: 'tag row', style: 'gap:6px' },
    el('span', { style: `width:10px;height:10px;border-radius:5px;flex:0 0 10px;background:${track.color || 'var(--line2)'}` }),
    track.name);
}

function accessBadge(access) {
  if (!access || access === 'open') return null;
  return el('span', { class: access === 'invite' ? 'tag warn' : 'tag' }, tr(access === 'invite' ? 'accessInvite' : 'accessOptional'));
}

function sessionsTab() {
  const clashes = roomClashes(state.sessions);
  const wrap = el('div', { class: 'stack' });
  wrap.append(el('div', { class: 'row between wrap' },
    el('p', { class: 'muted' }, clashes.size ? `${clashes.size} × ${tr('clash')}` : tr('noClash')),
    el('button', { class: 'btn primary', type: 'button', onclick: () => openSheet(tr('addSession'), sessionForm(null)) }, tr('addSession'))
  ));
  if (!state.sessions.length) {
    wrap.append(el('p', { class: 'empty' }, tr('noneYet')));
    return wrap;
  }
  for (const s of state.sessions) {
    const clash = clashes.get(s.id);
    wrap.append(el('div', { class: `item${clash ? ' conflict' : ''}` },
      el('div', { class: 'row between wrap' },
        el('strong', {}, s.title || s.id),
        el('span', { class: 'row', style: 'gap:6px' },
          s.track ? trackChip(s.track) : null,
          accessBadge(s.access),
          s.capacity != null ? el('span', { class: 'tag', title: tr('fCapacity') }, String(s.capacity)) : null
        )
      ),
      el('div', { class: 'muted' },
        `${s.start}–${s.end} · ${s.room ? roomName(s.room) : tr('noRoom')}` +
        (s.speakers?.length ? ` · ${s.speakers.map(speakerName).join(', ')}` : '')
      ),
      clash ? el('div', { class: 'tag warn', style: 'align-self:flex-start' },
        `${tr('clashWith')} ${clash.map((c) => c.title || c.id).join(', ')}`) : null,
      el('div', { class: 'row wrap', style: 'gap:8px' },
        el('button', { class: 'btn', type: 'button', onclick: () => openSheet(`${tr('edit')} — ${s.title || s.id}`, sessionForm(s)) }, tr('edit')),
        el('button', { class: 'btn', type: 'button', onclick: () => openSheet(tr('moveSession'), moveForm(s)) }, tr('move')),
        deleteButton('sessions', s.id)
      )
    ));
  }
  return wrap;
}

function simpleListTab(kind, rows, renderItem, addLabel, formBuilder) {
  const wrap = el('div', { class: 'stack' });
  wrap.append(el('div', { class: 'row between wrap' },
    el('span', {}),
    el('button', { class: 'btn primary', type: 'button', onclick: () => openSheet(addLabel, formBuilder(null)) }, addLabel)
  ));
  if (!rows.length) {
    wrap.append(el('p', { class: 'empty' }, tr('noneYet')));
    return wrap;
  }
  for (const row of rows) {
    wrap.append(el('div', { class: 'item' },
      el('div', { class: 'row between wrap' },
        renderItem(row),
        el('span', { class: 'row', style: 'gap:8px' },
          el('button', { class: 'btn', type: 'button', onclick: () => openSheet(`${tr('edit')} — ${row.name || row.id}`, formBuilder(row)) }, tr('edit')),
          deleteButton(kind, row.id)
        )
      )
    ));
  }
  return wrap;
}

function roomsTab() {
  return simpleListTab('rooms', state.rooms, (r) => el('div', { class: 'stack', style: 'gap:2px' },
    el('strong', {}, r.name || r.id),
    el('span', { class: 'muted' }, [r.building, r.floor, r.capacity ? String(r.capacity) : null].filter(Boolean).join(' · ') || r.id)
  ), tr('addRoom'), roomForm);
}

function speakersTab() {
  return simpleListTab('speakers', state.speakers, (s) => el('div', { class: 'stack', style: 'gap:2px' },
    el('strong', {}, s.name || s.id),
    el('span', { class: 'muted' }, [s.role, s.lang?.toUpperCase(), s.links?.length ? `${s.links.length} URL` : null].filter(Boolean).join(' · ') || s.id)
  ), tr('addSpeaker'), speakerForm);
}

function tracksTab() {
  return simpleListTab('tracks', state.tracks, (t) => el('div', { class: 'row', style: 'gap:10px' },
    el('span', { style: `width:16px;height:16px;border-radius:8px;flex:0 0 16px;background:${t.color || 'var(--line2)'}` }),
    el('strong', {}, t.name || t.id)
  ), tr('addTrack'), trackForm);
}

function settingsTab() {
  const wrap = el('div', { class: 'stack' });
  wrap.append(el('button', { class: 'btn primary', type: 'button', onclick: () => openSheet(tr('tabSettings'), settingsForm()) }, tr('edit')));
  for (const [label, value] of [
    [tr('fEventName'), state.row?.name],
    [tr('fDate'), state.row?.date],
    [tr('fVenue'), state.profile.venue],
    [tr('fTimezone'), state.profile.timezone],
    [tr('fLanguages'), (state.profile.languages ?? []).join(', ')],
    [tr('fAccent'), state.profile.accent],
  ]) {
    wrap.append(el('div', { class: 'row between', style: 'border-bottom:1px solid var(--line);padding:10px 2px' },
      el('span', { class: 'muted' }, label),
      el('strong', {}, value ? String(value) : '—')
    ));
  }
  return wrap;
}

const TABS = [
  ['sessions', sessionsTab],
  ['rooms', roomsTab],
  ['speakers', speakersTab],
  ['tracks', tracksTab],
  ['settings', settingsTab],
];

function renderAll() {
  const head = document.getElementById('org-head');
  if (head) renderHeader(head);
  const tabs = document.getElementById('org-tabs');
  if (tabs) renderTabs(tabs);
}

function renderHeader(container) {
  container.replaceChildren();
  const row = state.row;
  if (!row) return;

  const eventSelect = select(
    state.events.map((e) => ({ value: e.slug, label: e.name || e.slug })),
    state.slug,
    { 'aria-label': tr('pickEvent'), style: 'max-width:220px' }
  );
  eventSelect.onchange = () => {
    const url = new URL(location.href);
    url.searchParams.set('event', eventSelect.value);
    location.href = url.toString();
  };

  const langRow = el('div', { class: 'row', style: 'gap:6px' },
    LANGS.map((l) => el('button', {
      class: `chip${l === storedLang() ? ' on' : ''}`,
      type: 'button',
      onclick: () => {
        setLang(l);
        location.reload();
      },
    }, l.toUpperCase())));

  const publishBtn = el('button', {
    class: 'btn',
    type: 'button',
    onclick: async () => {
      try {
        await api(`/api/admin/events/${state.slug}/publish`, { method: 'POST', body: { published: row.status !== 'published' } });
        await refresh();
        renderAll();
      } catch {
        toast(tr('errGeneric'));
      }
    },
  }, row.status === 'published' ? tr('unpublishNow') : tr('publishNow'));

  const livePill = el('span', { class: `status${state.liveOnline ? '' : ' off'}`, id: 'live-pill', title: tr('liveHint') },
    el('span', { class: 'dot' }), state.liveOnline ? tr('liveOn') : tr('liveOff'));

  container.append(
    el('div', { class: 'card' },
      el('div', { class: 'row wrap', style: 'gap:10px' },
        el('span', { class: 'eyebrow' }, tr('pickEvent')), eventSelect, langRow,
        el('span', { class: row.status === 'published' ? 'badge ok' : 'badge', style: 'margin-left:auto' },
          row.status === 'published' ? tr('publishedState') : tr('draftState'))
      ),
      el('h2', {}, row.name || state.slug),
      el('p', { class: 'muted' }, tr('orgHint')),
      el('div', { class: 'row wrap', style: 'gap:8px' }, publishBtn, livePill)
    ),
    el('div', { class: 'card flat' },
      el('p', { class: 'eyebrow' }, tr('quickLinks')),
      el('div', { class: 'hubgrid' },
        el('a', { class: 'hublink', href: `/stats.html?event=${encodeURIComponent(state.slug)}` }, tr('openStats')),
        el('a', { class: 'hublink', href: '/scan.html' }, tr('openScan')),
        el('a', { class: 'hublink', href: `/map.html?e=${encodeURIComponent(state.slug)}&admin=1` }, tr('openMap'))
      )
    ),
    el('div', { class: 'tiles' },
      ...[['statSessions', state.sessions.length], ['statRooms', state.rooms.length],
        ['statSpeakers', state.speakers.length], ['statTracks', state.tracks.length]]
        .map(([key, value]) => el('div', { class: 'tile' }, el('span', { class: 'label' }, tr(key)), el('span', { class: 'value' }, String(value))))
    )
  );
}

function renderTabs(container) {
  container.replaceChildren();
  container.append(
    el('div', { class: 'row wrap', style: 'gap:8px', role: 'tablist' },
      TABS.map(([key]) => el('button', {
        class: `chip${state.tab === key ? ' on' : ''}`,
        type: 'button',
        role: 'tab',
        'aria-selected': state.tab === key ? 'true' : 'false',
        onclick: () => {
          state.tab = key;
          renderTabs(container);
        },
      }, tr(`tab${key[0].toUpperCase()}${key.slice(1)}`)))),
    el('div', { class: 'stack', id: 'tab-body' },
      TABS.find(([key]) => key === state.tab)?.[1]?.() ?? el('p', { class: 'muted' }, '—'))
  );
}

// ---- gates ------------------------------------------------------------------

function renderLogin() {
  const form = el('form', { class: 'login-form' },
    field(shared('email'), input({ type: 'email', name: 'email', autocomplete: 'email', inputmode: 'email', required: '' })),
    el('button', { class: 'btn primary block', type: 'submit' }, shared('signIn')),
    el('div', { class: 'small', role: 'status', style: 'min-height:18px' })
  );
  const msg = form.querySelector('[role="status"]');
  const devBtn = el('button', { class: 'btn block', type: 'button', hidden: '' }, shared('devLogin'));
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const email = form.email.value;
    if (!isEmail(email)) {
      msg.textContent = shared('loginError');
      return;
    }
    try {
      await api('/api/auth/request', { method: 'POST', body: { email: email.trim() } });
      msg.textContent = shared('checkEmail');
    } catch {
      msg.textContent = shared('loginError');
    }
  };
  devBtn.onclick = async () => {
    const email = isEmail(form.email.value) ? form.email.value.trim() : 'admin@example.com';
    try {
      await devLogin(email);
      location.reload();
    } catch {
      msg.textContent = shared('loginError');
    }
  };

  $root.replaceChildren(
    el('div', { class: 'card login', style: 'margin-top:24px' },
      el('h2', { style: 'margin:0' }, tr('orgTitle')),
      el('p', { class: 'muted' }, shared('adminOnly')),
      form,
      devBtn,
      el('a', { class: 'btn block', href: '/' }, shared('openApp'))
    )
  );
  devLoginAvailable().then((ok) => {
    if (ok) devBtn.hidden = false;
  });
}

function renderDenied() {
  $root.replaceChildren(
    el('div', { class: 'card', style: 'margin-top:24px' },
      el('h2', { style: 'margin:0' }, tr('orgTitle')),
      el('p', { class: 'muted' }, shared('adminOnly')),
      el('p', { class: 'small' }, `${shared('signedInAs')}: ${state.me?.name || state.me?.email || ''} (${state.me?.role || ''})`),
      el('a', { class: 'btn block', href: '/' }, shared('openApp'))
    )
  );
}

function renderNoEvents() {
  $root.replaceChildren(
    el('div', { class: 'card', style: 'margin-top:24px' },
      el('h2', { style: 'margin:0' }, tr('orgTitle')),
      el('p', { class: 'muted' }, tr('noneYet')),
      el('a', { class: 'btn primary', href: '/admin.html' }, shared('createEvent'))
    )
  );
}

// ---- boot -------------------------------------------------------------------

async function init() {
  document.documentElement.lang = storedLang();

  let user = null;
  try {
    user = await getSession();
  } catch {
    user = null; // treated as logged out
  }
  state.me = user;

  if (!user) {
    renderLogin();
    return;
  }
  if (user.role !== 'admin') {
    renderDenied();
    return;
  }

  try {
    state.events = await api('/api/admin/events');
  } catch {
    state.events = [];
  }
  const wanted = new URLSearchParams(location.search).get('event');
  state.slug = state.events.find((e) => e.slug === wanted)?.slug ?? state.events[0]?.slug;
  if (!state.slug) {
    renderNoEvents();
    return;
  }

  await refresh();
  const head = el('div', { class: 'stack', id: 'org-head' });
  const tabs = el('div', { class: 'stack', id: 'org-tabs' });
  $root.replaceChildren(head, tabs);
  renderAll();

  state.sync = liveSync(state.slug, async () => {
    await refresh();
    if (!document.querySelector('.overlay')) renderAll();
  }, {
    onStatus: (online) => {
      state.liveOnline = online;
      const pill = document.getElementById('live-pill');
      if (pill) {
        pill.classList.toggle('off', !online);
        pill.lastChild.textContent = online ? tr('liveOn') : tr('liveOff');
      }
    },
  });
}

init();
