/* Evvy hub (task 27): role-aware launcher. hub.html ships every entry as
   static markup (so it also works without JS and stays greppable); this
   module fetches the session role and hides the entries that role cannot
   open, then localises all labels from /js/i18n/hub.js via the shared
   callable-proxy translator (T('key') and T.key both work). */
import { translator, getLang, setLang } from './i18n.js';
import { HUB_I18N } from './i18n/hub.js';

let T = translator(HUB_I18N, getLang()); // callable proxy: T('key') === T.key
// Rebound on every language switch (localise()) so the UI follows the choice.

const ROLE_LABEL = { admin: 'roleAdmin', staff: 'roleStaff', speaker: 'roleSpeaker', attendee: 'roleAttendee' };

// The session role applyRole() last saw — localise() re-applies visibility
// after a language switch so nothing flips back to the default view.
let currentRole = 'guest';

// Which roles may open an entry. No data-roles attribute = everyone (guests too).
function mayOpen(el, role) {
  const roles = (el.dataset.roles ?? '').split(/\s+/).filter(Boolean);
  return roles.length === 0 || roles.includes(role);
}

function localise() {
  T = translator(HUB_I18N, getLang()); // fresh binding for the new language
  document.documentElement.lang = getLang();
  for (const el of document.querySelectorAll('[data-i18n]')) {
    const value = T(el.dataset.i18n);
    // aria-label variant keeps icon-only controls accessible
    if (el.dataset.i18nAria !== undefined) el.setAttribute('aria-label', value);
    else el.textContent = value;
  }
  for (const el of document.querySelectorAll('[data-i18n-aria]')) {
    el.setAttribute('aria-label', T(el.dataset.i18nAria));
  }
  for (const el of document.querySelectorAll('[data-setlang]')) {
    el.classList.toggle('on', el.dataset.setlang === getLang());
    el.setAttribute('aria-pressed', String(el.dataset.setlang === getLang()));
    el.onclick = () => {
      setLang(el.dataset.setlang);
      localise();
    };
  }
  applyRole(currentRole); // labels changed — re-run visibility with the same role
}

function applyRole(role) {
  currentRole = role;
  const who = document.getElementById('hubWho');
  if (who) {
    who.textContent = role === 'guest'
      ? T('roleGuest')
      : `${T('signedInAs')} ${role ? T(ROLE_LABEL[role] ?? role) : ''}`;
  }
  let hiddenSections = 0;
  for (const section of document.querySelectorAll('[data-hub-section]')) {
    let visible = 0;
    // Every entry counts: links WITHOUT data-roles are open to everyone
    // (guest included) — that is the whole Attendee grid.
    for (const el of section.querySelectorAll('a.hublink')) {
      const show = mayOpen(el, role);
      el.hidden = !show;
      if (show) visible++;
    }
    // Hide the section together with its heading (the <h2> directly before
    // the grid), so no role sees bare headings over empty grids.
    const heading = section.previousElementSibling;
    const hide = visible === 0;
    section.hidden = hide;
    if (heading?.tagName === 'H2') heading.hidden = hide;
    if (hide) hiddenSections++;
  }
  // A guest sees the attendee area and "Open app" — no empty headings.
  return hiddenSections;
}

async function main() {
  localise();
  let role = 'guest';
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    if (res.ok) {
      const data = await res.json();
      role = data?.user?.role ?? 'guest';
    }
  } catch (e) {
    /* offline or signed out — stay with the guest view */
  }
  applyRole(role);
}

main();
