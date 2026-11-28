// Admin user management (task 03): list users, change roles.
import { Router } from 'express';
import { requireRole, ROLES } from '../auth.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createUsersRouter(pool) {
  const router = Router();

  router.get('/', requireRole('admin'), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select id, email::text as email, name, role, lang, created_at
           from users
          order by created_at, id`
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id/role', requireRole('admin'), async (req, res, next) => {
    try {
      const { id } = req.params;
      const { role } = req.body ?? {};
      if (!UUID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' });
      if (!ROLES.includes(role)) return res.status(400).json({ error: 'invalid_role' });
      const { rows } = await pool.query(
        `update users set role = $2 where id = $1
          returning id, email::text as email, name, role, lang`,
        [id, role]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json({ user: rows[0] });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
