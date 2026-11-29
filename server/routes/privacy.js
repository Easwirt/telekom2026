// Privacy & data governance API (task 26). Mounted at /api with one line in
// server/app.js. Every route lists its required role: unauthenticated = 401,
// wrong role = 403. Self-service export + deletion for attendees, request
// queue, retention, sessions, audit log and per-event backups for admins.
import { Router } from 'express';
import { COOKIE_NAME, hashSecret, requireAuth, requireRole, sessionCookieOptions } from '../auth.js';
import { audit, buildEventBackup, deleteUser, exportUserData, purgeRetention } from '../privacy.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9-]+$/i;
const REAUTH_WINDOW_MS = 10 * 60 * 1000; // self-delete needs a <10 min session
const RETENTION_MIN = 1;
const RETENTION_MAX = 3650;

const safeFilename = (value) => String(value).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80) || 'export';

export function createPrivacyRouter(pool) {
  const router = Router();

  // ---- self-service (any signed-in role) ----------------------------------

  // GET /api/me/export — the caller's own data as a JSON download.
  router.get('/me/export', requireAuth, async (req, res, next) => {
    try {
      const data = await exportUserData(pool, req.user.id);
      res.set('Content-Disposition', `attachment; filename="evvy-export-${safeFilename(req.user.id)}.json"`);
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/me/deletion-request — queue an erasure request for an admin.
  // Idempotent: an already pending request is returned as-is (200, not 201).
  router.post('/me/deletion-request', requireAuth, async (req, res, next) => {
    try {
      const { rows: existing } = await pool.query(
        `select * from deletion_requests where user_id = $1 and status = 'pending'`,
        [req.user.id]
      );
      if (existing[0]) return res.json(existing[0]);
      const { rows: [created] } = await pool.query(
        `insert into deletion_requests (user_id) values ($1) returning *`,
        [req.user.id]
      );
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/me — immediate self-service erasure. Needs an explicit
  // {confirm:"DELETE"} and a fresh session (created < 10 min ago), so a
  // hijacked long-lived cookie cannot wipe an account silently.
  router.delete('/me', requireAuth, async (req, res, next) => {
    try {
      if (req.body?.confirm !== 'DELETE') {
        return res.status(400).json({ error: 'confirm_required' });
      }
      const sid = req.cookies?.[COOKIE_NAME];
      const { rows: [session] } = await pool.query(
        `select created_at from auth_sessions
          where id_hash = $1 and expires_at > now()`,
        [hashSecret(String(sid ?? ''))]
      );
      if (!session || Date.now() - new Date(session.created_at).getTime() > REAUTH_WINDOW_MS) {
        return res.status(401).json({ error: 'reauth_required' });
      }
      const result = await deleteUser(pool, req.user.id, { ip: req.ip, actorId: req.user.id });
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      const { maxAge, ...clearOptions } = sessionCookieOptions();
      res.clearCookie(COOKIE_NAME, clearOptions);
      res.json({ ok: true, deleted: true, purged: result.purged });
    } catch (err) {
      next(err);
    }
  });

  // ---- admin ---------------------------------------------------------------

  router.get('/admin/deletion-requests', requireRole('admin'), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select d.id, d.status, d.requested_at, d.handled_at,
                u.id as user_id, u.email::text as user_email, u.name as user_name
           from deletion_requests d
           join users u on u.id = d.user_id
          order by (d.status = 'pending') desc, d.requested_at desc, d.id
          limit 200`
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // Execute a queued erasure: runs the same transactional deleteUser as the
  // self-service flow (409 when the user turned out to be the last admin).
  router.post('/admin/deletion-requests/:id/execute', requireRole('admin'), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const { rows: [request] } = await pool.query(
        'select * from deletion_requests where id = $1',
        [id]
      );
      if (!request) return res.status(404).json({ error: 'not_found' });
      if (request.status !== 'pending') return res.status(409).json({ error: 'already_handled' });
      const result = await deleteUser(pool, request.user_id, { ip: req.ip, actorId: req.user.id });
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      const { rows: [updated] } = await pool.query(
        `update deletion_requests set status = 'done', handled_at = now()
          where id = $1 returning *`,
        [id]
      );
      res.json({ ok: true, request: updated, purged: result.purged });
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/deletion-requests/:id/reject', requireRole('admin'), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      const { rows: [updated] } = await pool.query(
        `update deletion_requests set status = 'rejected', handled_at = now()
          where id = $1 and status = 'pending' returning *`,
        [id]
      );
      if (!updated) {
        const { rows: [existing] } = await pool.query('select status from deletion_requests where id = $1', [id]);
        if (!existing) return res.status(404).json({ error: 'not_found' });
        return res.status(409).json({ error: 'already_handled' });
      }
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.get('/admin/audit', requireRole('admin'), async (req, res, next) => {
    try {
      const parsed = Number.parseInt(req.query.limit, 10);
      const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 500) : 100;
      const { rows } = await pool.query(
        `select a.id, a.ts, a.action, a.target, a.meta,
                a.actor_id, u.email::text as actor_email
           from audit_log a
           left join users u on u.id = a.actor_id
          order by a.ts desc, a.id desc
          limit $1`,
        [limit]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.put('/admin/events/:slug/retention', requireRole('admin'), async (req, res, next) => {
    try {
      const days = req.body?.retention_days;
      if (!Number.isInteger(days) || days < RETENTION_MIN || days > RETENTION_MAX) {
        return res.status(400).json({ error: 'invalid_retention_days' });
      }
      const { rows: [event] } = await pool.query(
        `update events set retention_days = $2, updated_at = now()
          where slug = $1 returning slug, retention_days`,
        [req.params.slug, days]
      );
      if (!event) return res.status(404).json({ error: 'not_found' });
      res.json(event);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/admin/retention/run[?dry=1] — purge events past their retention
  // window. Dry run returns the same counts without deleting anything.
  router.post('/admin/retention/run', requireRole('admin'), async (req, res, next) => {
    try {
      const dry = req.query.dry === '1' || req.query.dry === 'true';
      res.json(await purgeRetention(pool, { dry }));
    } catch (err) {
      next(err);
    }
  });

  router.get('/admin/sessions', requireRole('admin'), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select s.id_hash as id, s.user_id, u.email::text as user_email,
                u.role as user_role, s.created_at, s.expires_at
           from auth_sessions s
           join users u on u.id = s.user_id
          where s.expires_at > now()
          order by s.created_at desc, s.id_hash
          limit 500`
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/admin/sessions/:id', requireRole('admin'), async (req, res, next) => {
    try {
      const result = await pool.query('delete from auth_sessions where id_hash = $1', [req.params.id]);
      if (!result.rowCount) return res.status(404).json({ error: 'not_found' });
      res.json({ ok: true, revoked: result.rowCount });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/admin/backup/:slug — JSON dump of one event's rows from every
  // table with an event_id column. User columns (and with them any emails)
  // are stripped unless ?include_users=1.
  router.get('/admin/backup/:slug', requireRole('admin'), async (req, res, next) => {
    try {
      const slug = String(req.params.slug ?? '');
      if (!SLUG_RE.test(slug)) return res.status(400).json({ error: 'invalid_slug' });
      const { rows: [event] } = await pool.query('select * from events where slug = $1', [slug]);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const includeUsers = req.query.include_users === '1';
      const dump = await buildEventBackup(pool, event, { includeUsers });
      res.set('Content-Disposition', `attachment; filename="evvy-backup-${safeFilename(slug)}.json"`);
      res.set('Content-Type', 'application/json; charset=utf-8');
      // Streamed per table so one big event cannot buffer as a single string.
      res.status(200);
      res.write(`{"event":${JSON.stringify(dump.event)},"generated_at":${JSON.stringify(dump.generated_at)},"tables":{`);
      const names = Object.keys(dump.tables);
      names.forEach((name, i) => {
        res.write(`${i ? ',' : ''}${JSON.stringify(name)}:${JSON.stringify(dump.tables[name])}`);
      });
      res.write(`},"users":${JSON.stringify(dump.users)}}`);
      res.end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
