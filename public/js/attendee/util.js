/* Small shared helpers for the attendee modules (task 14). */

export const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const initials = (name) => String(name ?? '?').replace(/[^A-Za-zÀ-ž]/g, '').slice(0, 2).toUpperCase() || '?';

export const roomName = (cfg, id) => (cfg?.rooms ?? []).find((r) => r.id === id)?.name ?? id ?? '';
