// QR codes (task 19), mounted with one line each in app.js:
//   createQrRouter      -> /api/events   (public; draft events are already
//                         404-guarded for anonymous callers by events.js)
//   createAdminQrRouter -> /api/admin/events (admin only)
//
//   GET /api/events/:slug/qr.png?target=event|room&room=<id>
//       event -> APP_BASE_URL + /?e=<slug>
//       room  -> APP_BASE_URL + /room.html?e=<slug>&r=<id>   (room must exist)
//   GET /api/admin/events/:slug/qr-sheet.html
//       printable sheet: event QR + one QR per room (inline data URLs).
import { Router } from 'express';
import QRCode from 'qrcode';
import { requireRole } from '../auth.js';

const QR_OPTIONS = { type: 'png', width: 512, margin: 2, errorCorrectionLevel: 'M' };

// Read at call time (like auth.js reads SESSION_SECRET) so tests can point
// QR targets somewhere else via the environment.
export function appBase() {
  return (process.env.APP_BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function createQrRouter(pool) {
  const router = Router();

  router.get('/:slug/qr.png', async (req, res, next) => {
    try {
      const target = req.query.target ?? 'event';
      if (!['event', 'room'].includes(target)) {
        return res.status(400).json({ error: 'invalid_target' });
      }

      const { rows: [event] } = await pool.query('select id, slug from events where slug = $1', [req.params.slug]);
      if (!event) return res.status(404).json({ error: 'not_found' });

      let url;
      if (target === 'room') {
        const roomId = String(req.query.room ?? '');
        const { rows: [room] } = await pool.query(
          'select id from rooms where event_id = $1 and id = $2',
          [event.id, roomId]
        );
        if (!room) return res.status(404).json({ error: 'unknown_room' });
        url = `${appBase()}/room.html?e=${encodeURIComponent(event.slug)}&r=${encodeURIComponent(roomId)}`;
      } else {
        url = `${appBase()}/?e=${encodeURIComponent(event.slug)}`;
      }

      const png = await QRCode.toBuffer(url, QR_OPTIONS);
      res.type('png');
      res.setHeader('cache-control', 'public, max-age=300');
      res.send(png);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export function createAdminQrRouter(pool) {
  const router = Router();
  router.use(requireRole('admin'));

  router.get('/:slug/qr-sheet.html', async (req, res, next) => {
    try {
      const { rows: [event] } = await pool.query('select id, slug, name from events where slug = $1', [req.params.slug]);
      if (!event) return res.status(404).json({ error: 'not_found' });

      const { rows: rooms } = await pool.query(
        'select id, name, building, floor from rooms where event_id = $1 order by ordinal',
        [event.id]
      );

      const eventUrl = `${appBase()}/?e=${encodeURIComponent(event.slug)}`;
      const eventQr = await QRCode.toDataURL(eventUrl, { width: 512, margin: 2 });

      const roomCards = [];
      for (const room of rooms) {
        const url = `${appBase()}/room.html?e=${encodeURIComponent(event.slug)}&r=${encodeURIComponent(room.id)}`;
        const qr = await QRCode.toDataURL(url, { width: 512, margin: 2 });
        roomCards.push(
          `<figure class="qrcard"><img src="${qr}" alt="QR ${esc(room.name)}">` +
          `<figcaption><strong>${esc(room.name)}</strong><span>${esc([room.building, room.floor].filter(Boolean).join(' · '))}</span>` +
          `<code>${esc(`/room.html?e=${event.slug}&r=${room.id}`)}</code></figcaption></figure>`
        );
      }

      res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Evvy — QR sheet: ${esc(event.name)}</title>
<link rel="stylesheet" href="/css/evvy.css">
<style>
  body{padding:24px}
  .qrsheet{max-width:900px;margin:0 auto}
  .qrhero{display:flex;gap:24px;align-items:center;flex-wrap:wrap;margin:16px 0 32px}
  .qrhero img{width:260px;height:260px;border:1px solid var(--line2);border-radius:12px;background:#fff;padding:8px}
  .qrgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px}
  .qrcard{margin:0;border:1px solid var(--line2);border-radius:12px;padding:12px;text-align:center;background:var(--card)}
  .qrcard img{width:100%;height:auto;background:#fff;border-radius:8px}
  .qrcard figcaption{display:flex;flex-direction:column;gap:2px;margin-top:8px;font-size:14px}
  .qrcard code{font-size:11px;color:var(--muted);word-break:break-all}
  @media print{.noprint{display:none}body{padding:0}}
</style>
</head>
<body>
<div class="qrsheet">
  <h1 style="margin:0">${esc(event.name)}</h1>
  <p class="muted">Scan to open the event in the browser — no app install. Print this sheet for badges and room signs.</p>
  <div class="qrhero">
    <img src="${eventQr}" alt="Event QR code">
    <div><strong>Event link</strong><br><code>${esc(eventUrl)}</code></div>
  </div>
  <h2>Rooms</h2>
  <div class="qrgrid">${roomCards.join('') || '<p class="muted">No rooms defined yet.</p>'}</div>
  <p class="noprint" style="margin-top:24px"><button class="btn primary" onclick="window.print()">Print</button></p>
</div>
</body>
</html>`);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
