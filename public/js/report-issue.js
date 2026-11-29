/* Evvy — "Report a problem" button (task 22). A small, self-contained module
   that any attendee page can drop in:

     import { mountReportButton } from '/js/report-issue.js';
     mountReportButton(document.getElementById('reportSlot'));
     // or with an explicit event slug:
     mountReportButton(el, { slug: 'tech-forward' });

   The slug is taken from the option object, then ?event=… in the URL, then
   <body data-event="…">. Renders a button + a small overlay form and POSTs
   to /api/events/:slug/issues (any signed-in user, 201 on success).
   EN/SK/DE strings come from /js/i18n/ops.js. */

import { OPS_DICT } from './i18n/ops.js';
import { getLang, translator, api } from './i18n.js';

const KINDS = ['room', 'tech', 'safety', 'other'];

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function mountReportButton(el, { slug: explicitSlug } = {}) {
  if (!el) return null;
  const lang = getLang();
  const t = translator(OPS_DICT, lang);

  const slug =
    explicitSlug ||
    new URLSearchParams(location.search).get('event') ||
    document.body?.dataset?.event ||
    '';

  const wrap = document.createElement('div');
  wrap.className = 'report-issue';
  wrap.innerHTML = `
    <button type="button" class="btn" data-report-open>${esc(t('reportIssue'))}</button>
    <div class="report-issue-panel card" data-report-panel hidden
         style="position:fixed;inset:auto var(--s4) var(--s4) var(--s4);max-width:420px;margin:0 auto;z-index:60">
      <strong>${esc(t('reportTitle'))}</strong>
      <label for="ri-kind">${esc(t('reportKind'))}</label>
      <select id="ri-kind">
        ${KINDS.map((k) => `<option value="${k}">${esc(t(`kind${k[0].toUpperCase()}${k.slice(1)}`))}</option>`).join('')}
      </select>
      <label for="ri-room">${esc(t('reportRoom'))}</label>
      <input id="ri-room" type="text" maxlength="120" autocomplete="off">
      <label for="ri-text">${esc(t('reportText'))}</label>
      <textarea id="ri-text" rows="3" maxlength="2000" required></textarea>
      <div class="row" style="flex-wrap:wrap">
        <button type="button" class="btn primary" data-report-send>${esc(t('reportSend'))}</button>
        <button type="button" class="btn ghost" data-report-close>${esc(t('cancel'))}</button>
      </div>
      <p class="small muted" data-report-msg style="margin:0"></p>
    </div>`;
  el.appendChild(wrap);

  const panel = wrap.querySelector('[data-report-panel]');
  const msg = wrap.querySelector('[data-report-msg]');
  const sendBtn = wrap.querySelector('[data-report-send]');

  wrap.addEventListener('click', async (e) => {
    const open = e.target.closest('[data-report-open]');
    const close = e.target.closest('[data-report-close]');
    if (open) {
      msg.textContent = '';
      panel.hidden = !panel.hidden;
      return;
    }
    if (close) {
      panel.hidden = true;
      return;
    }
    if (e.target.closest('[data-report-send]')) {
      if (!slug) {
        msg.textContent = t('reportError');
        return;
      }
      const kind = wrap.querySelector('#ri-kind')?.value || 'other';
      const room_id = wrap.querySelector('#ri-room')?.value?.trim() || null;
      const text = wrap.querySelector('#ri-text')?.value?.trim() || '';
      if (!text) return;
      sendBtn.disabled = true;
      try {
        await api(`/api/events/${encodeURIComponent(slug)}/issues`, {
          method: 'POST',
          body: { kind, room_id, text },
        });
        msg.textContent = t('reportSent');
        wrap.querySelector('#ri-text').value = '';
        setTimeout(() => { panel.hidden = true; }, 1500);
      } catch (err) {
        msg.textContent = err.status === 401 ? t('signIn') : t('reportError');
      }
      sendBtn.disabled = false;
    }
  });

  return {
    open() { panel.hidden = false; },
    close() { panel.hidden = true; },
  };
}
