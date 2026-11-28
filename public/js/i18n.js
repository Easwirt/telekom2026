/* Evvy — shared i18n + fetch helpers for the subpages (register, scan).
   EN/SK/DE, language persisted in localStorage, EN as fallback. */

const LANGS = ['en', 'sk', 'de'];
const KEY = 'evvy:lang';

export function getLang() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && LANGS.includes(saved)) return saved;
  } catch (e) { /* storage unavailable — fall through */ }
  const nav = String(navigator.language || 'en').slice(0, 2).toLowerCase();
  return LANGS.includes(nav) ? nav : 'en';
}

export function setLang(lang) {
  if (!LANGS.includes(lang)) return;
  try { localStorage.setItem(KEY, lang); } catch (e) { /* ignore */ }
  document.documentElement.lang = lang;
}

export function nextLang(lang) {
  return LANGS[(LANGS.indexOf(lang) + 1) % LANGS.length];
}

/* dict: { en: {...}, sk: {...}, de: {...} } — falls back to EN, then the key. */
export function translator(dict, lang) {
  return (key) => dict[lang]?.[key] ?? dict.en[key] ?? key;
}

/* fetch helper: JSON in/out, throws {status, code} on error responses. */
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON (e.g. PNG) */ }
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.error;
    throw err;
  }
  return data;
}
