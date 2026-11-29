// Registration operations (task 18): session signup with capacity + waitlist,
// manual attendee search, walk-in registration and CSV export.
// Per-session `access` ('open' | 'optional' | 'invite') and `capacity` and the
// registration requirements ({requireName, requireEmail, inviteOnlyCodes[]})
// are read from events.config jsonb — see migration 180_registration_ops.sql.
// Capacity changes are serialized per event with `select … for update` on the
// events row, so concurrent signups can never overbook a session.
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { requireAuth, requireRole, normalizeEmail, findOrCreateUser } from '../auth.js';

const UNIQUE_VIOLATION = '23505';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REGISTRATION_STATUSES = ['registered', 'cancelled', 'checked_in'];

export function createRegistrationsRouter(pool) {
  const router = Router();

  async function getEventBySlug(slugOrId) {
    const { rows } = await pool.query(
      'select id, slug, name, config from events where slug = $1 or id::text = $1 limit 1',
      [String(slugOrId ?? '').trim()]
    );
    return rows[0] ?? null;
  }

  // Session meta lives in two places: the normalized `sessions` table (title,
  // schedule) and the raw config (access/capacity). Merged here.
  // `session` is a sessions row (with task 13's capacity/access columns) or an id.
  // The columns are what the organizer builder edits, so they win; the raw
  // config (event.js import) is the fallback.
  function sessionExtras(eventConfig, session) {
    const sessionId = typeof session === 'object' && session ? session.id : session;
    const raw = Array.isArray(eventConfig?.sessions) ? eventConfig.sessions : [];
    const match = raw.find((s) => String(s?.id) === String(sessionId)) ?? {};
    const col = typeof session === 'object' && session ? session : {};
    const capRaw = col.capacity ?? match.capacity;
    const capacity = Number.isInteger(capRaw) && capRaw > 0 ? capRaw : null;
    const accRaw = col.access && col.access !== 'open' ? col.access : (match.access ?? col.access);
    const access = ['open', 'optional', 'invite'].includes(accRaw) ? accRaw : 'open';
    return { access, capacity };
  }

  function registrationRequirements(eventConfig) {
    const reg = eventConfig?.registration ?? {};
    return {
      requireName: reg.requireName === true,
      requireEmail: reg.requireEmail === true,
      inviteOnlyCodes: Array.isArray(reg.inviteOnlyCodes) ? reg.inviteOnlyCodes.map(String) : [],
    };
  }

  async function getEventSession(client, eventId, sessionId) {
    const { rows } = await client.query(
      'select id, title, "start", "end", room, capacity, access from sessions where event_id = $1 and id = $2',
      [eventId, String(sessionId)]
    );
    return rows[0] ?? null;
  }

  // Decides confirmed vs waitlist for one (event, session, user) inside a tx.
  // Returns the signup row after the decision.
  async function decideSignup(client, { eventId, sessionId, userId, capacity }) {
    const { rows: [existing] } = await client.query(
      'select status from session_signups where event_id = $1 and session_id = $2 and user_id = $3',
      [eventId, sessionId, userId]
    );
    const { rows: [{ count }] } = await client.query(
      `select count(*)::int as count from session_signups
        where event_id = $1 and session_id = $2 and status = 'confirmed'`,
      [eventId, sessionId]
    );
    const hasRoom = capacity == null || count < capacity;

    if (existing && existing.status !== 'cancelled') {
      // Already signed up: promote a waitlisted signup if capacity opened up.
      if (existing.status === 'waitlist' && hasRoom) {
        const { rows } = await client.query(
          `update session_signups set status = 'confirmed'
            where event_id = $1 and session_id = $2 and user_id = $3
            returning status`,
          [eventId, sessionId, userId]
        );
        return { status: rows[0].status, created: false };
      }
      return { status: existing.status, created: false };
    }

    const status = hasRoom ? 'confirmed' : 'waitlist';
    if (existing) {
      await client.query(
        'update session_signups set status = $4 where event_id = $1 and session_id = $2 and user_id = $3',
        [eventId, sessionId, userId, status]
      );
    } else {
      await client.query(
        `insert into session_signups (event_id, session_id, user_id, status)
         values ($1, $2, $3, $4)`,
        [eventId, sessionId, userId, status]
      );
    }
    return { status, created: !existing };
  }

  // After a confirmed slot is freed, promote the earliest waitlisted user.
  async function promoteFirstWaitlisted(client, { eventId, sessionId, capacity }) {
    if (capacity == null) return null;
    const { rows: [{ count }] } = await client.query(
      `select count(*)::int as count from session_signups
        where event_id = $1 and session_id = $2 and status = 'confirmed'`,
      [eventId, sessionId]
    );
    if (count >= capacity) return null;
    const { rows: [next] } = await client.query(
      `update session_signups set status = 'confirmed'
        where event_id = $1 and session_id = $2 and status = 'waitlist'
          and user_id = (
            select user_id from session_signups
             where event_id = $1 and session_id = $2 and status = 'waitlist'
             order by created_at, user_id
             limit 1
          )
        returning user_id`,
      [eventId, sessionId]
    );
    return next?.user_id ?? null;
  }

  function waitlistPosition(myRow) {
    return myRow?.status === 'waitlist' ? Number(myRow.position) : null;
  }

  // ---- Attendee session signup -------------------------------------------

  // POST /api/events/:slug/sessions/:sid/signup {inviteCode?} — any signed-in
  // user (attendee flow). Capacity full -> waitlist; access=invite requires a
  // code from config.registration.inviteOnlyCodes; open sessions need no
  // signup (409).
  router.post('/:slug/sessions/:sid/signup', requireAuth, async (req, res, next) => {
    const client = await pool.connect();
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });

      const session = await getEventSession(pool, event.id, req.params.sid);
      if (!session) return res.status(404).json({ error: 'session_not_found' });

      const { access, capacity } = sessionExtras(event.config, session);
      const reqs = registrationRequirements(event.config);
      if (access === 'open') {
        return res.status(409).json({ error: 'open_session', message: 'open sessions need no signup' });
      }

      if (access === 'invite') {
        const code = String(req.body?.inviteCode ?? '').trim().toLowerCase();
        const valid = reqs.inviteOnlyCodes.some((c) => c.trim().toLowerCase() === code);
        if (!code || !valid) return res.status(403).json({ error: 'invite_required' });
      }

      if (reqs.requireName && !String(req.user.name ?? '').trim()) {
        return res.status(400).json({ error: 'name_required' });
      }

      await client.query('begin');
      await client.query('select id from events where id = $1 for update', [event.id]);
      const { status, created } = await decideSignup(client, {
        eventId: event.id,
        sessionId: session.id,
        userId: req.user.id,
        capacity,
      });
      await client.query('commit');

      res.status(created ? 201 : 200).json({
        session_id: session.id,
        status,
        capacity,
        ...(status === 'waitlist' ? { waitlist: true } : {}),
      });
    } catch (err) {
      try { await client.query('rollback'); } catch { /* not in tx */ }
      next(err);
    } finally {
      client.release();
    }
  });

  // DELETE /api/events/:slug/sessions/:sid/signup — cancel the caller's own
  // signup; the earliest waitlisted user is promoted into the freed slot.
  router.delete('/:slug/sessions/:sid/signup', requireAuth, async (req, res, next) => {
    const client = await pool.connect();
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      const session = await getEventSession(pool, event.id, req.params.sid);
      if (!session) return res.status(404).json({ error: 'session_not_found' });

      await client.query('begin');
      await client.query('select id from events where id = $1 for update', [event.id]);
      const { rowCount } = await client.query(
        `update session_signups set status = 'cancelled'
          where event_id = $1 and session_id = $2 and user_id = $3 and status <> 'cancelled'`,
        [event.id, session.id, req.user.id]
      );
      if (!rowCount) {
        await client.query('rollback');
        return res.status(404).json({ error: 'not_signed_up' });
      }
      const { capacity } = sessionExtras(event.config, session);
      const promotedUserId = await promoteFirstWaitlisted(client, {
        eventId: event.id,
        sessionId: session.id,
        capacity,
      });
      await client.query('commit');

      res.json({ status: 'cancelled', promoted: Boolean(promotedUserId) });
    } catch (err) {
      try { await client.query('rollback'); } catch { /* not in tx */ }
      next(err);
    } finally {
      client.release();
    }
  });

  // GET /api/events/:slug/sessions/signups — staff/admin overview: every
  // session with access, capacity and confirmed/waitlist counts.
  router.get('/:slug/sessions/signups', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      const { rows } = await pool.query(
        `select s.id, s.title, s."start", s."end", s.room, s.capacity, s.access,
                coalesce(sum(case when ss.status = 'confirmed' then 1 else 0 end), 0)::int as confirmed,
                coalesce(sum(case when ss.status = 'waitlist' then 1 else 0 end), 0)::int as waitlist
           from sessions s
           left join session_signups ss on ss.event_id = s.event_id and ss.session_id = s.id
          where s.event_id = $1
          group by s.id, s.ordinal, s.title, s."start", s."end", s.room, s.capacity, s.access
          order by s.ordinal`,
        [event.id]
      );
      res.json(
        rows.map((s) => {
          const { access, capacity } = sessionExtras(event.config, s);
          return { ...s, access, capacity };
        })
      );
    } catch (err) {
      next(err);
    }
  });

  // GET /api/events/:slug/sessions/:sid/signups — staff/admin: one session's
  // signups with users and counts.
  router.get('/:slug/sessions/:sid/signups', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      const session = await getEventSession(pool, event.id, req.params.sid);
      if (!session) return res.status(404).json({ error: 'session_not_found' });

      const { rows } = await pool.query(
        `select ss.user_id, ss.status, ss.created_at, u.name, u.email::text as email
           from session_signups ss join users u on u.id = ss.user_id
          where ss.event_id = $1 and ss.session_id = $2
          order by (ss.status = 'confirmed') desc, ss.created_at`,
        [event.id, session.id]
      );
      const { access, capacity } = sessionExtras(event.config, session);
      res.json({
        session: { id: session.id, title: session.title },
        access,
        capacity,
        counts: {
          confirmed: rows.filter((r) => r.status === 'confirmed').length,
          waitlist: rows.filter((r) => r.status === 'waitlist').length,
          cancelled: rows.filter((r) => r.status === 'cancelled').length,
        },
        signups: rows,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/events/:slug/my-signups — attendee view for the workshops
  // section: signup-eligible sessions, live counts and the caller's own
  // status/waitlist position, plus the configured registration requirements.
  router.get('/:slug/my-signups', requireAuth, async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      const reqs = registrationRequirements(event.config);

      const { rows: sessions } = await pool.query(
        `select s.id, s.title, s."start", s."end", s.room, s.capacity, s.access,
                coalesce(sum(case when ss.status = 'confirmed' then 1 else 0 end), 0)::int as confirmed,
                coalesce(sum(case when ss.status = 'waitlist' then 1 else 0 end), 0)::int as waitlist
           from sessions s
           left join session_signups ss on ss.event_id = s.event_id and ss.session_id = s.id
          where s.event_id = $1
          group by s.id, s.ordinal, s.title, s."start", s."end", s.room, s.capacity, s.access
          order by s.ordinal`,
        [event.id]
      );
      const { rows: mine } = await pool.query(
        `select session_id, status, position
           from (
             select ss.session_id, ss.status, ss.user_id,
                    case when ss.status = 'waitlist'
                         then row_number() over (partition by ss.session_id, ss.status order by ss.created_at, ss.user_id)
                    end as position
               from session_signups ss
              where ss.event_id = $1 and ss.status in ('confirmed', 'waitlist')
           ) ranked
          where ranked.user_id = $2`,
        [event.id, req.user.id]
      );
      const mineById = new Map(mine.map((m) => [m.session_id, m]));

      res.json({
        registration: { requireName: reqs.requireName, requireEmail: reqs.requireEmail },
        sessions: sessions.map((s) => {
          const { access, capacity } = sessionExtras(event.config, s);
          const my = mineById.get(s.id);
          return {
            ...s,
            access,
            capacity,
            my: my ? { status: my.status, position: waitlistPosition(my) } : null,
          };
        }),
      });
    } catch (err) {
      next(err);
    }
  });

  // ---- Organizer/staff registration operations ---------------------------

  // GET /api/events/:slug/registrations?q= — staff/admin manual search by
  // name, email or ticket code (latest first, 50 max).
  router.get('/:slug/registrations', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      const q = String(req.query?.q ?? '').trim();
      const pattern = `%${q.replace(/[%_]/g, (c) => `\\${c}`)}%`;
      const { rows } = await pool.query(
        `select r.id, r.ticket_code, r.status, r.walk_in, r.created_at,
                u.id as user_id, u.name, u.email::text as email
           from registrations r join users u on u.id = r.user_id
          where r.event_id = $1
            and ($2 = '' or u.name ilike $2 or u.email::text ilike $2 or r.ticket_code ilike $2)
          order by r.created_at desc, r.id
          limit 50`,
        [event.id, pattern]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/events/:slug/registrations/:id {status} — staff/admin sets the
  // registration lifecycle status.
  router.patch('/:slug/registrations/:id', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const status = String(req.body?.status ?? '').trim();
      if (!REGISTRATION_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'invalid_status' });
      }
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      const { rows: [registration] } = await pool.query(
        `update registrations set status = $3
          where id = $2 and event_id = $1
          returning id, ticket_code, status, walk_in, created_at`,
        [event.id, req.params.id, status]
      );
      if (!registration) return res.status(404).json({ error: 'not_found' });
      res.json(registration);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/events/:slug/registrations/walk-in {name, email} — staff/admin
  // registers a walk-in: finds/creates the user and a registration with
  // walk_in=true. Idempotent: a second call returns the same ticket (200).
  router.post('/:slug/registrations/walk-in', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });

      const name = String(req.body?.name ?? '').trim();
      const email = normalizeEmail(req.body?.email);
      if (!name || name.length > 200) return res.status(400).json({ error: 'invalid_name' });
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'invalid_email' });

      // Find or create the user (same role rules as the magic-link flow),
      // then fill in an empty name.
      const found = await findOrCreateUser(pool, email);
      await pool.query(
        `update users set name = $2 where id = $1 and coalesce(name, '') = ''`,
        [found.id, name]
      );
      const user = { ...found, name: found.name?.trim() ? found.name : name };

      const ticketCode = randomBytes(8).toString('base64url');
      try {
        const { rows: [registration] } = await pool.query(
          `insert into registrations (event_id, user_id, ticket_code, walk_in)
           values ($1, $2, $3, true)
           returning id, ticket_code, status, walk_in, created_at`,
          [event.id, user.id, ticketCode]
        );
        return res.status(201).json({
          registration_id: registration.id,
          ticket_code: registration.ticket_code,
          status: registration.status,
          walk_in: registration.walk_in,
          name: user.name || name,
          email,
          created: true,
        });
      } catch (err) {
        if (err.code !== UNIQUE_VIOLATION) throw err;
        // Already registered for this event: hand back the existing ticket and
        // mark it as a walk-in registration.
        const { rows: [registration] } = await pool.query(
          `update registrations set walk_in = true
            where event_id = $1 and user_id = $2
            returning id, ticket_code, status, walk_in`,
          [event.id, user.id]
        );
        return res.status(200).json({
          registration_id: registration.id,
          ticket_code: registration.ticket_code,
          status: registration.status,
          walk_in: registration.walk_in,
          name: user.name || name,
          email,
          created: false,
        });
      }
    } catch (err) {
      next(err);
    }
  });

  // GET /api/events/:slug/registrations.csv — staff/admin CSV export of the
  // attendee list.
  router.get('/:slug/registrations.csv', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const event = await getEventBySlug(req.params.slug);
      if (!event) return res.status(404).json({ error: 'event_not_found' });
      const { rows } = await pool.query(
        `select r.ticket_code, r.status, r.walk_in, r.created_at, u.name, u.email::text as email
           from registrations r join users u on u.id = r.user_id
          where r.event_id = $1
          order by r.created_at, r.id`,
        [event.id]
      );
      const cell = (value) => {
        const s = String(value ?? '');
        return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
      };
      const lines = [
        ['ticket_code', 'name', 'email', 'status', 'walk_in', 'registered_at'].join(','),
        ...rows.map((r) =>
          [r.ticket_code, r.name, r.email, r.status, r.walk_in, r.created_at?.toISOString() ?? ''].map(cell).join(',')
        ),
      ];
      res.type('text/csv');
      res.set('Content-Disposition', `attachment; filename="registrations-${event.slug}.csv"`);
      res.send(`${lines.join('\r\n')}\r\n`);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
