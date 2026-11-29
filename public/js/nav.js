/* Evvy nav strip (task 27): one shared "where am I" bar for the few pages
   that ship no header link back to the hub (bigscreen.html). Every other
   page already has one and must NOT import this module — the strip would
   duplicate the header link. Adds itself to the DOM as a slim, keyboard-
   reachable bar directly under the page header. Labels follow the chosen
   language (EN/SK/DE, see i18n/nav.js). */
import { translator, getLang } from './i18n.js';
import { NAV_I18N } from './i18n/nav.js';

const T = translator(NAV_I18N, getLang()); // T('key') and T.key both work

const onHub = location.pathname.endsWith('/hub.html');
const strip = document.createElement('nav');
strip.className = 'navstrip';
strip.setAttribute('aria-label', 'Evvy navigation');
strip.innerHTML =
  `<a href="/">${T('navApp')}</a>` +
  `<a href="/hub.html"${onHub ? ' aria-current="page"' : ''}>${T('navHub')}</a>` +
  `<a href="/privacy.html">${T('navPrivacy')}</a>`;

const anchor =
  document.querySelector('header') ??
  document.querySelector('main') ??
  document.body;
anchor.after(strip);
