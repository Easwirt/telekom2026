/* Schedule filters (task 14): time block / track / topic / speaker.
   Pure helpers — the chips UI lives in main.js. session.track is an optional
   task-13 field; until an event carries it, the first tag stands in. */

export const BLOCKS = ['morning', 'afternoon', 'evening'];

export function emptyFilters() {
  return { block: '', track: '', topic: '', speaker: '' };
}

export function isFiltering(filters) {
  return Boolean(filters?.block || filters?.track || filters?.topic || filters?.speaker);
}

export function blockOf(session) {
  const h = Number(String(session?.start ?? '0:0').split(':')[0]) || 0;
  if (h < 12) return 'morning';
  if (h < 18) return 'afternoon';
  return 'evening';
}

export function trackOf(session) {
  return session?.track || session?.tags?.[0] || '';
}

export function matches(session, filters) {
  if (!filters) return true;
  if (filters.block && blockOf(session) !== filters.block) return false;
  if (filters.track && trackOf(session) !== filters.track) return false;
  if (filters.topic && !(session.tags ?? []).includes(filters.topic)) return false;
  if (filters.speaker && !(session.speakers ?? []).includes(filters.speaker)) return false;
  return true;
}

/* Distinct filter options across the whole program (stable chip lists). */
export function filterOptions(sessions, cfg) {
  const tracks = [...new Set(sessions.map(trackOf).filter(Boolean))];
  const topics = [...new Set(sessions.flatMap((s) => s.tags ?? []))];
  const speakers = (cfg?.speakers ?? []).filter((p) =>
    sessions.some((s) => (s.speakers ?? []).includes(p.id))
  );
  return { tracks, topics, speakers };
}
