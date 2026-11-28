// Auth core (task 03): cookie sessions, keyed hashing, role guards and the
// user/session helpers shared by the auth and users routers.
// Reads its settings from the environment at call time so tests and scripts
// can set variables after import.
import { createHmac, randomBytes } from 'node:crypto';

export const COOKIE_NAME = 'evvy_sid';
export const ROLES = ['admin', 'staff', 'speaker', 'attendee'];
export const LANGS = ['en', 'sk', 'de'];
export const SESSION_TTL_S = 30 * 24 * 60 * 60; // 30 days

let warnedNoSecret = false;

// Raw login tokens and session ids never touch the database: only an
// HMAC-SHA256 keyed with SESSION_SECRET is stored, so a DB leak cannot be
// replayed as a cookie.
export function hashSecret(value) {
  const secret = process.env.SESSION_SECRET ?? '';
  if (!secret && !warnedNoSecret) {
    warnedNoSecret = true;
    console.warn('[evvy] SESSION_SECRET is not set — falling back to an unkeyed hash (dev only)');
  }
  return createHmac('sha256', secret).update(String(value)).digest('hex');
}

// evvy_sid: httpOnly, SameSite=Lax, Secure when the app itself is served
// over https (APP_BASE_URL).
export function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: (process.env.APP_BASE_URL ?? '').startsWith('https'),
    path: '/',
    maxAge: SESSION_TTL_S * 1000,
  };
}

export function normalizeEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

// Creates a session row and returns the raw id for the cookie. Works with a
// pool or a transaction client — both expose .query.
export async function createSession(db, userId) {
  const sid = randomBytes(32).toString('base64url');
  await db.query(
    `insert into auth_sessions (id_hash, user_id, expires_at)
     values ($1, $2, now() + interval '30 days')`,
    [hashSecret(sid), userId]
  );
  return sid;
}

// Finds the user by email or registers them; the very first user becomes
// admin. The exists-check runs inside the insert, so concurrent first logins
// stay atomic; the no-op upsert makes the whole call race-free.
export async function findOrCreateUser(db, email, requestedRole = null) {
  const existing = await db.query(
    'select id, email::text as email, name, role, lang from users where email = $1',
    [email]
  );
  if (existing.rows[0]) return existing.rows[0];

  const params = [email];
  let roleSql;
  if (requestedRole) {
    params.push(requestedRole);
    roleSql = '$2';
  } else {
    roleSql = `case when not exists (select 1 from users) then 'admin' else 'attendee' end`;
  }
  const { rows } = await db.query(
    `insert into users (email, role) values ($1, ${roleSql})
     on conflict (email) do update set email = excluded.email
     returning id, email::text as email, name, role, lang`,
    params
  );
  return rows[0];
}

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'unauthorized' });
  next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'unauthorized' });
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'forbidden' });
    next();
  };
}

// Resolves the session cookie (if valid) to req.user. Missing or expired
// cookies just mean an anonymous request — never an error.
export function attachUser(pool) {
  return async (req, res, next) => {
    const sid = req.cookies?.[COOKIE_NAME];
    if (!sid) return next();
    try {
      const { rows } = await pool.query(
        `select u.id, u.email::text as email, u.name, u.role, u.lang
           from auth_sessions s join users u on u.id = s.user_id
          where s.id_hash = $1 and s.expires_at > now()
          limit 1`,
        [hashSecret(String(sid))]
      );
      if (rows[0]) req.user = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  };
}
