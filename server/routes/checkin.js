// Check-in API (task 05): registration with a personal QR ticket, custom
// checkpoints and staff check-ins with live counts. Ticket codes are random
// and only the QR route turns them into an image; every write route is
// idempotent via unique constraints, so replays never error out.
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import QRCode from 'qrcode';
import { requireAuth, requireRole } from '../auth.js';
import { createMailer } from '../mailer.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIQUE_VIOLATION = '23505';

export function createCheckinRouter(pool, { mailer } = {}) {
  const mail = mailer ?? createMailer();
  const router = Router();

  async function getEventBySlug(slugOrId) {
    const { rows } = await pool.query(
      'select id, slug, name, status from events where slug = $1 or id::text = $1 limit 1',
      [String(slugOrId ?? '').trim()]
    );
    return rows[0] ?? null;
  }

  // Seeds the "Entrance" checkpoint on first use; the no-op upsert keeps this
  // race-free for concurrent first requests.
  async function ensureEntrance(eventId) {
    await pool.query(
      `insert into checkpoints (event_id, name, kind) values ($1, 'Entrance', 'entrance')
       on conflict (event_id, name) do nothing`,
      [eventId]
    );
  }

  function ticketLink(event) {
    const base = (process.env.APP_BASE_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
    return `${base}/register.html?event=${encodeURIComponent(event.slug)}`;
  }

  // Best effort: a failed SMTP relay must never fail a registration.
  async function sendTicketMail(event, email, ticketCode) {
    try {
      const link = ticketLink(event);
      await mail.sendMail({
        to: email,
        subject: `Your ticket for ${event.name}`,
        text:
          `You are registered for ${event.name}.\n` +
          `Your ticket: ${link} (your code: ${ticketCode})\n` +
          `Show the QR from that page at the entrance and at checkpoints.\n`,
        html:
          `<p>You are registered for <strong>${event.name}</strong>.</p>` +
          `<p><a href="${link}">Open your ticket</a> (code <code>${ticketCode}</code>)</p>` +
          `<p>Show the QR from that page at the entrance and at checkpoints.</p>`,
      });
    } catch (err) {
      console.error('[evvy] ticket mail failed:', err.message);
    }
  }

  // POST /api/events/:slug/register — every logged-in user, idempotent.
  // First call 201 + fresh code; every repeat 200 + the same code.
  router.post('/:slug/register', requireAuth, async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      await ensureEntrance(event.id);

      const ticketCode = randomBytes(8).toString('base64url');
      try {
        const { rows } = await pool.query(
          `insert into registrations (event_id, user_id, ticket_code)
           values ($1, $2, $3)
           returning ticket_code`,
          [event.id, req.user.id, ticketCode]
        );
        await sendTicketMail(event, req.user.email, rows[0].ticket_code);
        return res.status(201).json({
          ticket_code: rows[0].ticket_code,
          event: { slug: event.slug, name: event.name },
          registered: true,
        });
      } catch (err) {
        if (err.code !== UNIQUE_VIOLATION) throw err;
        const { rows } = await pool.query(
          'select ticket_code from registrations where event_id = $1 and user_id = $2',
          [event.id, req.user.id]
        );
        return res.status(200).json({
          ticket_code: rows[0].ticket_code,
          event: { slug: event.slug, name: event.name },
          registered: false,
        });
      }
    } catch (err) {
      next(err);
    }
  });

  // GET /api/events/:slug/ticket.png — the caller's own ticket as a QR PNG.
  router.get('/:slug/ticket.png', requireAuth, async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      const { rows } = await pool.query(
        'select ticket_code from registrations where event_id = $1 and user_id = $2',
        [event.id, req.user.id]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_registered' });
      const png = await QRCode.toBuffer(rows[0].ticket_code, {
        type: 'png',
        width: 512,
        margin: 2,
      });
      res.type('image/png');
      res.set('Cache-Control', 'private, no-store');
      res.set('Content-Disposition', 'inline; filename="ticket.png"');
      res.send(png);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/events/:slug/checkpoints — list for any logged-in user.
  router.get('/:slug/checkpoints', requireAuth, async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      await ensureEntrance(event.id);
      const { rows } = await pool.query(
        `select id, name, kind, created_at
           from checkpoints
          where event_id = $1
          order by (kind = 'entrance') desc, created_at, name`,
        [event.id]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/events/:slug/checkpoints — staff/admin only, 201 on create.
  router.post('/:slug/checkpoints', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      await ensureEntrance(event.id);

      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (!name || name.length > 200) return res.status(400).json({ error: 'invalid_name' });
      const kind =
        typeof req.body?.kind === 'string' && req.body.kind.trim()
          ? req.body.kind.trim().slice(0, 40)
          : 'custom';

      try {
        const { rows } = await pool.query(
          `insert into checkpoints (event_id, name, kind) values ($1, $2, $3)
           returning id, name, kind, created_at`,
          [event.id, name, kind]
        );
        res.status(201).json(rows[0]);
      } catch (err) {
        if (err.code === UNIQUE_VIOLATION) {
          return res.status(409).json({ error: 'duplicate' });
        }
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  // POST /api/events/:slug/checkins — staff/admin scan a ticket code at a
  // checkpoint. The first scan 200 {ok:true}; a replay of the same pair
  // (unique(registration_id, checkpoint_id)) 200 {duplicate:true}.
  router.post('/:slug/checkins', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const ticketCode = String(req.body?.ticket_code ?? '').trim();
      const checkpointId = String(req.body?.checkpoint_id ?? '').trim();
      if (!ticketCode || !checkpointId) return res.status(400).json({ error: 'invalid_body' });
      if (!UUID_RE.test(checkpointId)) return res.status(400).json({ error: 'invalid_checkpoint' });

      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });

      const { rows: [checkpoint] } = await pool.query(
        'select id, name from checkpoints where id = $1 and event_id = $2',
        [checkpointId, event.id]
      );
      if (!checkpoint) return res.status(404).json({ error: 'unknown_checkpoint' });

      const { rows: [registration] } = await pool.query(
        `select r.id
           from registrations r
          where r.ticket_code = $1 and r.event_id = $2`,
        [ticketCode, event.id]
      );
      if (!registration) return res.status(404).json({ error: 'unknown_ticket' });

      try {
        await pool.query(
          'insert into checkins (registration_id, checkpoint_id) values ($1, $2)',
          [registration.id, checkpoint.id]
        );
      } catch (err) {
        if (err.code === UNIQUE_VIOLATION) {
          return res.status(200).json({
            duplicate: true,
            checkpoint: { id: checkpoint.id, name: checkpoint.name },
          });
        }
        throw err;
      }

      const { rows: [{ count }] } = await pool.query(
        'select count(*)::int as count from checkins where checkpoint_id = $1',
        [checkpoint.id]
      );
      // The event-level entrance check-in also flips the registration status
      // (registered -> checked_in); session check-ins below are independent.
      await pool.query(
        `update registrations set status = 'checked_in'
          where id = $1 and status = 'registered'`,
        [registration.id]
      );
      res.status(200).json({
        ok: true,
        duplicate: false,
        checkpoint: { id: checkpoint.id, name: checkpoint.name },
        count,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/events/:slug/checkins/session — staff/admin checks a ticket
  // into an individual session (task 18). Auto-creates the per-session
  // checkpoint (identity `session:<id>`, display name = session title), so
  // duplicates are impossible by the same unique(registration, checkpoint)
  // rule as regular check-ins.
  router.post('/:slug/checkins/session', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      // Accept both camelCase (task spec) and snake_case (existing API style).
      const ticketCode = String(req.body?.ticket_code ?? req.body?.ticketCode ?? '').trim();
      const sessionId = String(req.body?.session_id ?? req.body?.sessionId ?? '').trim();
      if (!ticketCode || !sessionId) return res.status(400).json({ error: 'invalid_body' });

      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });

      const { rows: [session] } = await pool.query(
        'select id, title from sessions where event_id = $1 and id = $2',
        [event.id, sessionId]
      );
      if (!session) return res.status(404).json({ error: 'unknown_session' });

      const { rows: [registration] } = await pool.query(
        'select id from registrations where ticket_code = $1 and event_id = $2',
        [ticketCode, event.id]
      );
      if (!registration) return res.status(404).json({ error: 'unknown_ticket' });

      // Auto-create the checkpoint: kind encodes the stable session identity,
      // the name is what staff see in counts and CSVs.
      const { rows: [checkpoint] } = await pool.query(
        `insert into checkpoints (event_id, name, kind)
         values ($1, $2, $3)
         on conflict (event_id, name) do update set name = excluded.name
         returning id, name, kind`,
        [event.id, session.title || `Session ${session.id}`, `session:${session.id}`]
      );

      try {
        await pool.query(
          'insert into checkins (registration_id, checkpoint_id) values ($1, $2)',
          [registration.id, checkpoint.id]
        );
      } catch (err) {
        if (err.code === UNIQUE_VIOLATION) {
          return res.status(200).json({
            duplicate: true,
            session: { id: session.id, title: session.title },
            checkpoint: { id: checkpoint.id, name: checkpoint.name },
          });
        }
        throw err;
      }

      const { rows: [{ count }] } = await pool.query(
        'select count(*)::int as count from checkins where checkpoint_id = $1',
        [checkpoint.id]
      );
      res.status(200).json({
        ok: true,
        duplicate: false,
        session: { id: session.id, title: session.title },
        checkpoint: { id: checkpoint.id, name: checkpoint.name },
        count,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/events/:slug/checkpoints/capacity — staff/admin monitor: per
  // checkpoint live count vs configured capacity (null = unlimited).
  router.get('/:slug/checkpoints/capacity', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      await ensureEntrance(event.id);
      const { rows } = await pool.query(
        `select c.id, c.name, c.kind, c.capacity,
                count(ch.id)::int as count
           from checkpoints c
           left join checkins ch on ch.checkpoint_id = c.id
          where c.event_id = $1
          group by c.id
          order by (c.kind = 'entrance') desc, c.created_at, c.name`,
        [event.id]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/events/:slug/checkins/summary — per-checkpoint live counts.
  router.get('/:slug/checkins/summary', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      await ensureEntrance(event.id);
      const { rows } = await pool.query(
        `select c.id, c.name, c.kind,
                count(ch.id)::int as count,
                max(ch.created_at) as last_checkin
           from checkpoints c
           left join checkins ch on ch.checkpoint_id = c.id
          where c.event_id = $1
          group by c.id
          order by (c.kind = 'entrance') desc, c.created_at, c.name`,
        [event.id]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
