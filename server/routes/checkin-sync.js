// Offline check-in sync (task 17): a staff-only roster download for offline
// ticket validation plus an idempotent batch endpoint that replays scans
// queued on a device while it was offline. Deliberately self-contained — the
// single-row insert mirrors checkin.js but is duplicated here with
// `on conflict do nothing` instead of catching the unique violation.
import { Router } from 'express';
import { requireRole } from '../auth.js';

const MAX_BATCH = 500;

export function createCheckinSyncRouter(pool) {
  const router = Router();

  async function getEventBySlug(slugOrId) {
    const { rows } = await pool.query(
      'select id, slug, name, status from events where slug = $1 or id::text = $1 limit 1',
      [String(slugOrId ?? '').trim()]
    );
    return rows[0] ?? null;
  }

  // GET /api/events/:slug/checkins/roster — staff/admin. Snapshot of
  // [{ticket_code,name}] so the scanner can validate tickets offline (PoC
  // trust model: whoever holds the roster is staff anyway).
  router.get('/:slug/checkins/roster', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      const { rows } = await pool.query(
        `select r.ticket_code, coalesce(nullif(u.name, ''), u.email::text) as name
           from registrations r
           join users u on u.id = r.user_id
          where r.event_id = $1
          order by coalesce(nullif(u.name, ''), u.email::text), r.ticket_code`,
        [event.id]
      );
      res.set('Cache-Control', 'private, no-store');
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/events/:slug/checkins/batch — staff/admin. Body:
  // {items:[{ticketCode,checkpointId,scannedAt}]}, max 500. Every item is
  // resolved independently and reported as
  // {status:'ok'|'duplicate'|'unknown_ticket'|'unknown_checkpoint'} — HTTP is
  // 200 even when single items are unknown, so a sync never half-fails.
  router.post('/:slug/checkins/batch', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const items = Array.isArray(req.body?.items) ? req.body.items : null;
      if (!items) return res.status(400).json({ error: 'invalid_body' });
      if (items.length > MAX_BATCH) return res.status(400).json({ error: 'too_many_items' });

      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });

      const { rows: checkpoints } = await pool.query(
        'select id::text as id from checkpoints where event_id = $1',
        [event.id]
      );
      const checkpointIds = new Set(checkpoints.map((c) => c.id));

      const { rows: registrations } = await pool.query(
        'select id, ticket_code from registrations where event_id = $1',
        [event.id]
      );
      const byTicket = new Map(registrations.map((r) => [r.ticket_code, r.id]));

      const results = [];
      for (const item of items.slice(0, MAX_BATCH)) {
        const ticketCode = String(item?.ticketCode ?? '').trim();
        const checkpointId = String(item?.checkpointId ?? '').trim();
        if (!checkpointIds.has(checkpointId)) {
          results.push({ ticketCode, checkpointId, status: 'unknown_checkpoint' });
          continue;
        }
        const registrationId = byTicket.get(ticketCode);
        if (!registrationId) {
          results.push({ ticketCode, checkpointId, status: 'unknown_ticket' });
          continue;
        }
        // Same insert as checkin.js, but idempotent via `on conflict do
        // nothing`: rowCount 1 = first scan, rowCount 0 = replay.
        const { rowCount } = await pool.query(
          `insert into checkins (registration_id, checkpoint_id)
           values ($1, $2)
           on conflict (registration_id, checkpoint_id) do nothing`,
          [registrationId, checkpointId]
        );
        results.push({ ticketCode, checkpointId, status: rowCount === 1 ? 'ok' : 'duplicate' });
      }

      res.status(200).json({ synced: results.length, results });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
