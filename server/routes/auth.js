// Auth routes (task 03): magic-link request/verify, session profile,
// logout, and the dev-only login helper. All secrets are random, stored
// hashed, and single-use; no route reveals whether an email is registered.
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import {
  COOKIE_NAME,
  ROLES,
  LANGS,
  hashSecret,
  sessionCookieOptions,
  createSession,
  findOrCreateUser,
  normalizeEmail,
  requireAuth,
} from '../auth.js';
import { createMailer } from '../mailer.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX = 5;
const LOGIN_TOKEN_TTL_S = 15 * 60;

export function createAuthRouter(pool, { mailer } = {}) {
  const mail = mailer ?? createMailer();
  const router = Router();
  const attempts = new Map(); // email -> request timestamps inside the window

  router.post('/request', async (req, res, next) => {
    try {
      const email = normalizeEmail(req.body?.email);
      if (!email || !EMAIL_RE.test(email)) {
        return res.status(400).json({ error: 'invalid_email' });
      }

      // Sliding in-memory window: max 5 requests per email per 15 minutes.
      const now = Date.now();
      const recent = (attempts.get(email) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
      recent.push(now);
      attempts.set(email, recent);
      if (attempts.size > 10_000) {
        for (const [key, list] of attempts) {
          if (!list.some((t) => now - t < RATE_WINDOW_MS)) attempts.delete(key);
        }
      }
      if (recent.length > RATE_MAX) {
        res.set('Retry-After', String(Math.ceil(RATE_WINDOW_MS / 1000)));
        return res.status(429).json({ error: 'rate_limited' });
      }

      // Best-effort cleanup of stale auth rows.
      await pool.query(`delete from login_tokens where expires_at < now()`);
      await pool.query(`delete from auth_sessions where expires_at < now()`);

      const token = randomBytes(32).toString('base64url');
      await pool.query(
        `insert into login_tokens (token_hash, email, expires_at)
         values ($1, $2, now() + interval '15 minutes')`,
        [hashSecret(token), email]
      );

      const base = (process.env.APP_BASE_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
      const link = `${base}/api/auth/verify?token=${token}`;
      await mail.sendMail({
        to: email,
        subject: 'Sign in to Evvy',
        // The link is followed by a space + plain words so that
        // `grep -o 'http[^ ]*verify[^ ]*'` extracts a clean URL (SMTP
        // line endings are \r\n and would otherwise stick to the token).
        text:
          `Sign in to Evvy: ${link} (the link works once and is valid for 15 minutes)\n\n` +
          'If you did not request this email, you can ignore it.\n',
        html:
          `<p>Sign in to Evvy:</p>` +
          `<p><a href="${link}">${link}</a></p>` +
          `<p>The link is valid for 15 minutes and works only once. ` +
          `If you did not request it, you can ignore this email.</p>`,
      });

      // Always the same answer — no user enumeration.
      return res.status(202).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/verify', async (req, res, next) => {
    let client;
    try {
      const raw = Array.isArray(req.query.token) ? req.query.token[0] : req.query.token;
      const token = String(raw ?? '');
      const fail = () => res.redirect(302, '/?login=invalid');
      if (!token) return fail();

      // Consume the token and create the session in one transaction, so a
      // token can never be used twice even under concurrent requests.
      client = await pool.connect();
      await client.query('begin');
      const used = await client.query(
        `update login_tokens set used_at = now()
          where token_hash = $1 and used_at is null and expires_at > now()
          returning email::text as email`,
        [hashSecret(token)]
      );
      if (!used.rows[0]) {
        await client.query('rollback');
        return fail();
      }
      const user = await findOrCreateUser(client, used.rows[0].email);
      const sid = await createSession(client, user.id);
      await client.query('commit');

      res.cookie(COOKIE_NAME, sid, sessionCookieOptions());
      return res.redirect(302, '/');
    } catch (err) {
      if (client) await client.query('rollback').catch(() => {});
      next(err);
    } finally {
      client?.release();
    }
  });

  router.get('/me', requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  router.patch('/me', requireAuth, async (req, res, next) => {
    try {
      const { name, lang } = req.body ?? {};
      if (name !== undefined && (typeof name !== 'string' || name.trim() === '' || name.trim().length > 200)) {
        return res.status(400).json({ error: 'invalid_name' });
      }
      if (lang !== undefined && !LANGS.includes(lang)) {
        return res.status(400).json({ error: 'invalid_lang' });
      }
      const { rows } = await pool.query(
        `update users set name = coalesce($2, name), lang = coalesce($3, lang)
          where id = $1
          returning id, email::text as email, name, role, lang`,
        [req.user.id, typeof name === 'string' ? name.trim() : null, lang ?? null]
      );
      res.json({ user: rows[0] });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', async (req, res) => {
    const sid = req.cookies?.[COOKIE_NAME];
    if (sid) {
      try {
        await pool.query('delete from auth_sessions where id_hash = $1', [hashSecret(String(sid))]);
      } catch {
        // best effort — the cookie is cleared regardless
      }
    }
    const { maxAge, ...clearOptions } = sessionCookieOptions();
    res.clearCookie(COOKIE_NAME, clearOptions);
    res.json({ ok: true });
  });

  // Lets the frontend detect whether the dev backdoor is enabled, so the
  // "Dev login" button only renders when it can actually work (task 04).
  router.get('/dev-config', (req, res) => {
    if (process.env.AUTH_DEV_LOGIN !== '1') {
      return res.status(404).json({ error: 'not_found' });
    }
    res.json({ devLogin: true });
  });

  // Dev-only backdoor for verification scripts. Disabled unless
  // AUTH_DEV_LOGIN=1 (set in .env.example, force-disabled in prod compose).
  router.post('/dev-login', async (req, res, next) => {
    try {
      if (process.env.AUTH_DEV_LOGIN !== '1') {
        return res.status(404).json({ error: 'not_found' });
      }
      const email = normalizeEmail(req.body?.email);
      if (!email || !EMAIL_RE.test(email)) {
        return res.status(400).json({ error: 'invalid_email' });
      }
      const role = req.body?.role;
      if (role !== undefined && !ROLES.includes(role)) {
        return res.status(400).json({ error: 'invalid_role' });
      }
      const user = await findOrCreateUser(pool, email, role ?? null);
      const sid = await createSession(pool, user.id);
      res.cookie(COOKIE_NAME, sid, sessionCookieOptions());
      res.json({ user });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
