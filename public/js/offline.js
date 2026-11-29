/* Evvy offline core (task 17). Tiny module any page can import:
   - isOnline()                     → navigator.onLine, never throws
   - offlineT(lang)(key)            → EN/SK/DE strings from ./i18n/offline.js
   - document events 'evvy:online'  → fired when connectivity returns
                     'evvy:offline' → fired when connectivity drops
   - idbQueue(name)                 → IndexedDB queue {add, all, remove, count}
   Importing this module has one side effect: it wires the banner + events
   (same pattern as pwa.js). The banner is an evvy.css .toast pinned until
   the connection returns. */
import { OFFLINE_STRINGS } from './i18n/offline.js';
import { getLang } from './i18n.js';

// Re-exported so pages need only one import from this module.
export { OFFLINE_STRINGS };

const DB_NAME = 'evvy-offline';

export function isOnline() {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

export function offlineT(lang) {
  return (key, vars) => {
    let s = OFFLINE_STRINGS[lang]?.[key] ?? OFFLINE_STRINGS.en[key] ?? key;
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
    return s;
  };
}

export function translate(key, vars) {
  return offlineT(getLang())(key, vars);
}

/* ---------- banner + document events (auto-wired on import) ---------- */

let bannerEl = null;

function showBanner() {
  if (!bannerEl) {
    bannerEl = document.createElement('div');
    bannerEl.className = 'toast';
    bannerEl.setAttribute('role', 'status');
    bannerEl.dataset.evvyOfflineBanner = '';
    document.body.appendChild(bannerEl);
  }
  bannerEl.textContent = translate('offlineBanner');
  bannerEl.hidden = false;
}

function hideBanner() {
  if (bannerEl) bannerEl.hidden = true;
}

function applyState(online) {
  document.dispatchEvent(new CustomEvent(online ? 'evvy:online' : 'evvy:offline'));
  if (online) hideBanner();
  else showBanner();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('online', () => applyState(true));
  window.addEventListener('offline', () => applyState(false));
  // Late import (module loaded after the events fired) still shows the
  // correct initial state without re-firing the events.
  if (!isOnline() && document.body) showBanner();
  document.addEventListener('DOMContentLoaded', () => {
    if (!isOnline()) showBanner();
  });
}

/* ---------- IndexedDB queue helper ---------- */

// Each queue gets its own database (one store, fixed version) — no shared-DB
// version bumps, so concurrent queues can never block each other's upgrades.
// Every operation is raced against a timeout and settles on abort/error:
// a stuck transaction must never leave a caller (the scan flush) hanging.
const OP_TIMEOUT = 4000;

function openQueueDb(dbName) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('kv')) {
        req.result.createObjectStore('kv', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onblocked = () => reject(new Error('idb blocked'));
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
  ]);
}

export function idbQueue(name) {
  const dbName = `${DB_NAME}:${name}`;
  const STORE = 'kv';

  async function withStore(mode, run) {
    const db = await openQueueDb(dbName);
    try {
      return await new Promise((resolve, reject) => {
        let request;
        const tx = db.transaction(STORE, mode);
        tx.onabort = () => reject(tx.error ?? new Error('idb aborted'));
        tx.oncomplete = () => resolve(request?.result);
        try {
          request = run(tx.objectStore(STORE));
        } catch (e) {
          reject(e);
        }
      });
    } finally {
      db.close();
    }
  }

  const guard = (p, label) => withTimeout(p, OP_TIMEOUT, label);

  return {
    async add(item) {
      return guard(
        withStore('readwrite', (store) => store.add(item)),
        'idb add'
      );
    },
    async all() {
      return guard(
        withStore('readonly', (store) => store.getAll()),
        'idb all'
      );
    },
    async count() {
      return (await this.all()).length;
    },
    async remove(id) {
      return guard(
        withStore('readwrite', (store) => store.delete(id)),
        'idb remove'
      );
    },
  };
}
