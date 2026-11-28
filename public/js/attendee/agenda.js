/* Personal agenda (task 14): Plan A/B + a private note per session.
   Guests keep everything in localStorage; signed-in users get server rows
   (GET/PUT/DELETE /api/events/:slug/agenda). A guest copy is merged into the
   account once on login (POST …/merge — guest items win) and then cleared,
   so a shared device never leaks items into the next account. */

import { api } from '../api.js';

const KEY = 'evvy:agenda';

export function emptyAgenda() {
  return {};
}

function cleanItem(item) {
  return { plan: item?.plan === 'B' ? 'B' : 'A', note: typeof item?.note === 'string' ? item.note : '' };
}

export function readLocalAgenda() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const out = {};
      for (const [id, item] of Object.entries(raw)) {
        if (id) out[id] = cleanItem(item);
      }
      return out;
    }
  } catch {
    /* private mode / corrupt value */
  }
  return {};
}

export function writeLocalAgenda(map) {
  try {
    localStorage.setItem(KEY, JSON.stringify(map ?? {}));
  } catch {
    /* private mode */
  }
}

export function clearLocalAgenda() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export function toMap(items) {
  const map = {};
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.session_id) map[item.session_id] = cleanItem(item);
  }
  return map;
}

export async function loadServerAgenda(slug) {
  return toMap(await api(`/api/events/${encodeURIComponent(slug)}/agenda`));
}

export async function putAgendaItem(slug, sessionId, { plan = 'A', note = '' } = {}) {
  const item = await api(`/api/events/${encodeURIComponent(slug)}/agenda/${encodeURIComponent(sessionId)}`, {
    method: 'PUT',
    body: { plan, note },
  });
  return cleanItem(item);
}

export async function deleteAgendaItem(slug, sessionId) {
  await api(`/api/events/${encodeURIComponent(slug)}/agenda/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

/* Guest -> account merge. Only call while signed in. Returns the merged map
   and clears the local guest copy. */
export async function mergeGuestAgenda(slug) {
  const local = readLocalAgenda();
  const items = Object.entries(local).map(([session_id, item]) => ({ session_id, plan: item.plan, note: item.note }));
  const merged = items.length
    ? toMap(await api(`/api/events/${encodeURIComponent(slug)}/agenda/merge`, { method: 'POST', body: { items } }))
    : await loadServerAgenda(slug);
  clearLocalAgenda();
  return merged;
}
