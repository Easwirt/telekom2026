/* Materials slot (task 14): calls the optional task-20 endpoint
   GET /api/events/:slug/materials?session=<id>. Anything other than a 200
   with usable entries (today: 404) means "no materials" — the caller hides
   the slot entirely. */

import { api } from '../api.js';

export async function loadMaterials(slug, sessionId) {
  try {
    const data = await api(
      `/api/events/${encodeURIComponent(slug)}/materials?session=${encodeURIComponent(sessionId)}`
    );
    const items = Array.isArray(data) ? data : Array.isArray(data?.materials) ? data.materials : [];
    return items.filter((m) => m && (m.url || m.href));
  } catch {
    return null; // endpoint absent or broken — hide the slot
  }
}
