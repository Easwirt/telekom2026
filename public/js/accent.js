/* Evvy shared accent helper (task 12): applies an event's brand colour by
   setting --accent and picking a readable --onAccent (white or ink) for it,
   so any configured colour keeps primary buttons / LIVE tags at WCAG AA.
   Shared by main.js (app) and bigscreen.html (projector view). */

export function applyAccent(hex) {
  const root = document.documentElement.style;
  root.setProperty('--accent', hex);
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return;
  const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const n = parseInt(m[1], 16);
  const L = 0.2126 * lin(n >> 16 & 255) + 0.7152 * lin(n >> 8 & 255) + 0.0722 * lin(n & 255);
  root.setProperty('--onAccent', (1.05 / (L + 0.05)) >= 4.5 ? '#FFFFFF' : '#14141B');
}
