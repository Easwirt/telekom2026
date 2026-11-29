// Live operations (task 22): issue reports from any signed-in user, the
// per-event moderation switch, staff assignments (admin sets, staff reads
// own), the staff dashboard and staff instructions (a staff-only block page).
// Mounted at /api/events with ONE line in server/app.js. Every route lists
// its required role: unauthenticated = 401 (shared guard), wrong role = 403.
import { Router } from 'express';
import { requireAuth, requireRole } from '../auth.js';
import { broadcast } from '../ws.js';
import { notifyUsers } from '../services/notify.js';
import { normalizeBlocks } from './pages-admin.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Only this router's subpaths pass through the shared guard (same lookahead
// technique as live.js so routers around it stay untouched).
const OPS_PATH = /^\/([^/]+)\/(?:issues|staff|moderation)(?=$|[/?#])/;

const ISSUE_KINDS = ['room', 'tech', 'safety', 'other'];
const ISSUE_STATUSES = ['open', 'ack', 'resolved'];
const INSTRUCTIONS_SLUG = 'staff-instructions';
const MAX_ASSIGNMENTS = 200;

function room(slug) {
  return `event:${slug}`;
}

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function publicIssue(row) {
  return {
    id: row.id,
    event_id: row.event_id,
    kind: row.kind,
    room_id: row.room_id,
    text: row.text,
    status: row.status,
    assigned_to: row.assigned_to,
    created_at: row.created_at,
    reporter: row.reporter_name || (row.reporter_email ? row.reporter_email.split('@')[0] : ''),
    assignee: row.assignee_name || null,
  };
}

// "Happening now / up next" from the program table. Session times are
// plain HH:MM text, so the comparison is time-of-day based; before/after
// the program the dashboard falls back to the first sessions of the day.
function nowHhmm() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function splitNowNext(sessions) {
  const now = nowHhmm();
  const running = sessions.filter((s) => s.start <= now && now <= s.end);
  let upcoming = sessions.filter((s) => s.start > now);
  if (running.length === 0 && upcoming.length === 0) upcoming = sessions.slice();
  return { now: running, next: upcoming.slice(0, 5) };
}

export function createOpsRouter(pool) {
  const router = Router();

  // Every ops route needs a signed-in user and an existing event.
  router.use(OPS_PATH, requireAuth, async (req, res, next) => {
    try {
      const slug = req.params[0] ?? '';
      const { rows } = await pool.query(
        'select id, slug, name, config from events where slug = $1 limit 1',
        [slug]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  // ---- Issue reports ---------------------------------------------------

  // POST /:slug/issues — any signed-in user reports a problem (201).
  router.post('/:slug/issues', async (req, res, next) => {
    try {
      const kind = req.body?.kind;
      if (!ISSUE_KINDS.includes(kind)) return res.status(400).json({ error: 'invalid_kind' });
      const text = str(req.body?.text);
      if (text.length < 1 || text.length > 2000) {
        return res.status(400).json({ error: 'invalid_text' });
      }
      const roomId = str(req.body?.room_id).slice(0, 120) || null;
      const { rows } = await pool.query(
        `insert into issues (event_id, user_id, kind, room_id, "text")
         values ($1, $2, $3, $4, $5)
         returning id, event_id, kind, room_id, "text", status, assigned_to, created_at`,
        [req.event.id, req.user.id, kind, roomId, text]
      );
      const issue = publicIssue({
        ...rows[0],
        reporter_name: req.user.name,
        reporter_email: req.user.email,
      });
      // Staff dashboards listening on the event room refetch on this signal.
      broadcast(room(req.event.slug), 'issue:new', { id: issue.id });
      res.status(201).json(issue);
    } catch (err) {
      next(err);
    }
  });

  // GET /:slug/issues — staff/admin triage list.
  router.get('/:slug/issues', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select i.id, i.event_id, i.kind, i.room_id, i."text", i.status,
                i.assigned_to, i.created_at,
                ru.name as reporter_name, ru.email::text as reporter_email,
                au.name as assignee_name
           from issues i
           left join users ru on ru.id = i.user_id
           left join users au on au.id = i.assigned_to
          where i.event_id = $1
          order by case i.status when 'resolved' then 1 else 0 end, i.created_at desc, i.id
          limit 200`,
        [req.event.id]
      );
      res.json(rows.map(publicIssue));
    } catch (err) {
      next(err);
    }
  });

  // PATCH /:slug/issues/:id — staff/admin triage: { status?, assigned_to? }.
  // Assigning fires an 'ops' notification (always delivered) to the assignee.
  router.patch('/:slug/issues/:id', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const { status, assigned_to: assignTo } = req.body ?? {};
      if (status !== undefined && !ISSUE_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'invalid_status' });
      }
      if (assignTo !== undefined && assignTo !== null && !UUID_RE.test(assignTo)) {
        return res.status(400).json({ error: 'invalid_assignee' });
      }
      if (status === undefined && assignTo === undefined) {
        return res.status(400).json({ error: 'nothing_to_update' });
      }
      if (assignTo) {
        const assignee = await pool.query('select 1 from users where id = $1', [assignTo]);
        if (!assignee.rows[0]) return res.status(400).json({ error: 'invalid_assignee' });
      }

      const { rows } = await pool.query(
        `with upd as (
           update issues
              set status = coalesce($2::text, status),
                  assigned_to = case when $3::text is not null then $3::uuid
                                     when $4::boolean then null
                                     else assigned_to end
             where id = $1 and event_id = $5
           returning id, event_id, kind, room_id, "text", status, assigned_to, created_at
         )
         select upd.*, u.name as assignee_name
           from upd left join users u on u.id = upd.assigned_to`,
        [
          id,
          status ?? null,
          assignTo ?? null,
          assignTo === null, // explicit null unassigns
          req.event.id,
        ]
      );
      const updated = rows[0];
      if (!updated) return res.status(404).json({ error: 'not_found' });

      if (assignTo && assignTo !== null) {
        await notifyUsers(pool, req.event.id, [assignTo], {
          kind: 'ops',
          title: `${req.event.name}: issue assigned to you`,
          body: truncate(`[${updated.kind}] ${updated.room_id ? `${updated.room_id}: ` : ''}${updated.text}`, 400),
          link: `/staff-portal.html?event=${encodeURIComponent(req.event.slug)}`,
        });
      }

      // Minimal payload on the shared event room — issue text stays with staff.
      broadcast(room(req.event.slug), 'issue:update', {
        id: updated.id,
        status: updated.status,
        assigned_to: updated.assigned_to,
      });
      const { rows: [withReporter] } = await pool.query(
        `select i.*, ru.name as reporter_name, ru.email::text as reporter_email
           from issues i left join users ru on ru.id = i.user_id
          where i.id = $1`,
        [updated.id]
      );
      res.json(publicIssue(withReporter));
    } catch (err) {
      next(err);
    }
  });

  // ---- Moderation switch (events.config.moderation = { enabled }) -------

  router.get('/:slug/moderation', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      res.json({ enabled: req.event.config?.moderation?.enabled === true });
    } catch (err) {
      next(err);
    }
  });

  router.put('/:slug/moderation', requireRole('admin'), async (req, res, next) => {
    try {
      const { enabled } = req.body ?? {};
      if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'invalid_enabled' });
      const { rows: [event] } = await pool.query(
        `update events
            set config = jsonb_set(config, '{moderation}', $2::jsonb, true), updated_at = now()
          where id = $1
         returning config`,
        [req.event.id, JSON.stringify({ enabled })]
      );
      broadcast(room(req.event.slug), 'config_changed', { slug: req.event.slug });
      res.json({ enabled: event.config?.moderation?.enabled === true });
    } catch (err) {
      next(err);
    }
  });

  // ---- Staff assignments -------------------------------------------------

  // Staff reads their own duties; admin sees the whole roster.
  router.get('/:slug/staff/assignments', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const ownOnly = req.user.role === 'staff';
      const { rows } = await pool.query(
        `select sa.id, sa.event_id, sa.user_id, sa.title, sa.room_id,
                sa.checkpoint_id, sa.notes, sa.created_at,
                c.name as checkpoint_name,
                u.name as user_name, u.email::text as user_email, u.role as user_role
           from staff_assignments sa
           left join checkpoints c on c.id = sa.checkpoint_id
           join users u on u.id = sa.user_id
          where sa.event_id = $1 ${ownOnly ? 'and sa.user_id = $2' : ''}
          order by u.name, sa.created_at, sa.id`,
        ownOnly ? [req.event.id, req.user.id] : [req.event.id]
      );
      res.json(rows.map((row) => ({
        id: row.id,
        user_id: row.user_id,
        user: { name: row.user_name, email: row.user_email, role: row.user_role },
        title: row.title,
        room_id: row.room_id,
        checkpoint_id: row.checkpoint_id,
        checkpoint_name: row.checkpoint_name,
        notes: row.notes,
        created_at: row.created_at,
      })));
    } catch (err) {
      next(err);
    }
  });

  // Admin replaces the event's whole roster in one call.
  // Body: { assignments: [{ user_id, title, room_id?, checkpoint_id?, notes? }] }.
  router.put('/:slug/staff/assignments', requireRole('admin'), async (req, res, next) => {
    let client;
    try {
      const list = Array.isArray(req.body?.assignments)
        ? req.body.assignments
        : Array.isArray(req.body)
          ? req.body
          : null;
      if (!list) return res.status(400).json({ error: 'invalid_assignments' });
      if (list.length > MAX_ASSIGNMENTS) return res.status(400).json({ error: 'too_many_assignments' });

      const clean = [];
      for (const raw of list) {
        const userId = raw?.user_id;
        const title = str(raw?.title);
        if (!UUID_RE.test(String(userId ?? ''))) return res.status(400).json({ error: 'invalid_user' });
        if (title.length < 1 || title.length > 200) return res.status(400).json({ error: 'invalid_title' });
        const roomId = str(raw?.room_id).slice(0, 120) || null;
        const checkpointId = raw?.checkpoint_id ?? null;
        if (checkpointId !== null && !UUID_RE.test(String(checkpointId))) {
          return res.status(400).json({ error: 'invalid_checkpoint' });
        }
        const notes = typeof raw?.notes === 'string' ? raw.notes.slice(0, 2000) : '';
        clean.push({ userId, title, roomId, checkpointId, notes });
      }

      if (clean.length > 0) {
        const userIds = [...new Set(clean.map((a) => a.userId))];
        const known = await pool.query('select id from users where id = any($1::uuid[])', [userIds]);
        const knownIds = new Set(known.rows.map((r) => r.id));
        if (clean.some((a) => !knownIds.has(a.userId))) {
          return res.status(400).json({ error: 'invalid_user' });
        }
        const checkpointIds = clean.map((a) => a.checkpointId).filter(Boolean);
        if (checkpointIds.length > 0) {
          const cps = await pool.query(
            'select id from checkpoints where event_id = $1 and id = any($2::uuid[])',
            [req.event.id, [...new Set(checkpointIds)]]
          );
          const cpIds = new Set(cps.rows.map((r) => r.id));
          if (clean.some((a) => a.checkpointId && !cpIds.has(a.checkpointId))) {
            return res.status(400).json({ error: 'invalid_checkpoint' });
          }
        }
      }

      client = await pool.connect();
      await client.query('begin');
      await client.query('delete from staff_assignments where event_id = $1', [req.event.id]);
      for (const a of clean) {
        await client.query(
          `insert into staff_assignments (event_id, user_id, title, room_id, checkpoint_id, notes)
           values ($1, $2, $3, $4, $5, $6)`,
          [req.event.id, a.userId, a.title, a.roomId, a.checkpointId, a.notes]
        );
      }
      await client.query('commit');

      const { rows } = await pool.query(
        `select sa.id, sa.user_id, sa.title, sa.room_id, sa.checkpoint_id, sa.notes,
                sa.created_at, c.name as checkpoint_name,
                u.name as user_name, u.email::text as user_email, u.role as user_role
           from staff_assignments sa
           left join checkpoints c on c.id = sa.checkpoint_id
           join users u on u.id = sa.user_id
          where sa.event_id = $1
          order by u.name, sa.created_at, sa.id`,
        [req.event.id]
      );
      broadcast(room(req.event.slug), 'ops:assignments', { count: rows.length });
      res.json(rows.map((row) => ({
        id: row.id,
        user_id: row.user_id,
        user: { name: row.user_name, email: row.user_email, role: row.user_role },
        title: row.title,
        room_id: row.room_id,
        checkpoint_id: row.checkpoint_id,
        checkpoint_name: row.checkpoint_name,
        notes: row.notes,
        created_at: row.created_at,
      })));
    } catch (err) {
      if (client) await client.query('rollback').catch(() => {});
      next(err);
    } finally {
      client?.release();
    }
  });

  // ---- Staff dashboard ---------------------------------------------------

  // staff/admin only: now/next sessions with rooms, open issue count,
  // checkpoint counts vs capacity (task 18) and staff announcements.
  router.get('/:slug/staff/dashboard', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const [sessions, issueCounts, checkpoints, announcements, questionCounts] = await Promise.all([
        pool.query(
          `select s.id, s.title, s."start", s."end", s.room, r.name as room_name
             from sessions s left join rooms r on r.event_id = s.event_id and r.id = s.room
            where s.event_id = $1
            order by s."start", s.ordinal
            limit 100`,
          [req.event.id]
        ),
        pool.query(
          `select status, count(*)::int as count from issues where event_id = $1 group by status`,
          [req.event.id]
        ),
        pool.query(
          `select c.id, c.name, c.kind, c.capacity, count(ch.id)::int as count
             from checkpoints c
             left join checkins ch on ch.checkpoint_id = c.id
            where c.event_id = $1
            group by c.id
            order by (c.kind = 'entrance') desc, c.created_at, c.name`,
          [req.event.id]
        ),
        pool.query(
          `select id, title, body, created_at
             from announcements
            where event_id = $1 and audience = 'staff'
            order by created_at desc, id
            limit 20`,
          [req.event.id]
        ),
        pool.query(
          `select status, count(*)::int as count from questions where event_id = $1 group by status`,
          [req.event.id]
        ),
      ]);

      const byStatus = Object.fromEntries(issueCounts.rows.map((r) => [r.status, r.count]));
      const openIssues = (byStatus.open ?? 0) + (byStatus.ack ?? 0);
      const pendingQuestions = questionCounts.rows.find((r) => r.status === 'pending')?.count ?? 0;
      const { now, next } = splitNowNext(sessions.rows);

      res.json({
        event: { slug: req.event.slug, name: req.event.name },
        now,
        next,
        open_issues: openIssues,
        issues: {
          open: byStatus.open ?? 0,
          ack: byStatus.ack ?? 0,
          resolved: byStatus.resolved ?? 0,
        },
        pending_questions: pendingQuestions,
        checkpoints: checkpoints.rows,
        announcements: announcements.rows,
        moderation: { enabled: req.event.config?.moderation?.enabled === true },
      });
    } catch (err) {
      next(err);
    }
  });

  // ---- Staff instructions (staff-only page blocks) -----------------------

  // staff/admin read; the content lives in the pages table under the fixed
  // slug 'staff-instructions' with staff_only = true (hidden publicly).
  router.get('/:slug/staff/instructions', requireRole('staff', 'admin'), async (req, res, next) => {
    try {
      const { rows: [page] } = await pool.query(
        `select slug, title, blocks, created_at
           from pages
          where event_id = $1 and slug = $2
          limit 1`,
        [req.event.id, INSTRUCTIONS_SLUG]
      );
      if (!page) return res.json({ slug: INSTRUCTIONS_SLUG, title: null, blocks: [] });
      res.json({ slug: page.slug, title: page.title, blocks: page.blocks, created_at: page.created_at });
    } catch (err) {
      next(err);
    }
  });

  // Admin writes the instructions ({ title?, blocks }); stored staff-only.
  router.put('/:slug/staff/instructions', requireRole('admin'), async (req, res, next) => {
    try {
      const title = str(req.body?.title) || 'Staff instructions';
      if (title.length < 1 || title.length > 200) return res.status(400).json({ error: 'invalid_title' });
      const blocks = normalizeBlocks(req.body?.blocks);
      if (blocks.length === 0) return res.status(400).json({ error: 'invalid_blocks' });
      const { rows: [page] } = await pool.query(
        `insert into pages (event_id, slug, title, blocks, staff_only)
         values ($1, $2, $3, $4::jsonb, true)
         on conflict (event_id, slug) do update
              set title = excluded.title, blocks = excluded.blocks, staff_only = true
         returning slug, title, blocks, created_at`,
        [req.event.id, INSTRUCTIONS_SLUG, title, JSON.stringify(blocks)]
      );
      res.json({ slug: page.slug, title: page.title, blocks: page.blocks, created_at: page.created_at });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
