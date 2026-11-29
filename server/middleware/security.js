// Security hardening middleware (task 26): response headers, an in-memory
// rate limiter and automatic audit entries. Mounted with ONE app.use(...) line
// in server/app.js, before the routers — it needs req.user (attachUser runs
// first) and must see the full request path.
//
// The rate limiter is in-process (single instance) — a clearly labelled mock
// for this PoC; a multi-instance deployment would need a shared store.
// Audit entries for login, role change, publish, export, import and backup come
// from the ROUTE table below, so no other router needs edits. Account deletion
// is audited inside server/privacy.js deleteUser (same transaction, real actor).
//
// Write limits are per signed-in user (one user's burst never throttles
// another); anonymous writes and magic-link requests are per client IP. The
// client IP is only read through a proxy when TRUST_PROXY is set (see
// parseTrustProxy) — otherwise X-Forwarded-For could be spoofed.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit } from '../privacy.js';
import { COOKIE_NAME, hashSecret } from '../auth.js';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAGIC_MAX = 10;
const MAGIC_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const WRITE_MAX = 120;
const WRITE_WINDOW_MS = 60 * 1000; // one minute
const BUCKET_PRUNE = 10_000;

// CSP is strict ("self" scripts only) yet must not break the pre-existing
// pages: a few of them (hub, bigscreen, offline, the map3d import map and
// fallbacks) ship small inline scripts. They are whitelisted by content hash,
// scanned once from public/*.html at startup — so pages added by other tasks
// keep working without edits here. A page changed after boot needs an app
// restart (dev-only concern). 'unsafe-hashes' covers the inline onclick=
// handler; style-src keeps 'unsafe-inline' because the design system sets
// style="" attributes from JS.
const PUBLIC_DIR = fileURLToPath(new URL('../../public', import.meta.url));

const sha256 = (code) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`;

export function collectInlineHashes(dir = PUBLIC_DIR) {
  const hashes = new Set();
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.html'));
  } catch {
    return [];
  }
  for (const file of files) {
    let html;
    try {
      html = readFileSync(join(dir, file), 'utf8');
    } catch {
      continue;
    }
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc\s*=/i.test(m[1])) continue; // external script — covered by 'self'
      hashes.add(sha256(m[2]));
    }
    for (const m of html.matchAll(/\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      const code = m[1] ?? m[2] ?? '';
      if (code.trim()) hashes.add(sha256(code));
    }
  }
  return [...hashes];
}

export function buildCsp(inlineHashes = collectInlineHashes()) {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "img-src 'self' data: blob: https:",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    `script-src 'self' 'unsafe-hashes' ${inlineHashes.join(' ')}`.trim(),
    "connect-src 'self' ws: wss:",
  ].join('; ');
}

export const CSP = buildCsp();

// (method, path) -> audit action. Capture group 1 becomes the target
// (slug or id); without one the signed-in user id is used.
const AUDIT_ROUTES = [
  { method: 'POST', re: /^\/api\/auth\/(?:verify|dev-login)\/?$/, action: 'login' },
  { method: 'PATCH', re: /^\/api\/users\/([^/]+)\/role$/, action: 'role_change' },
  { method: 'PATCH', re: /^\/api\/platform\/organizers\/([^/]+)$/, action: 'role_change' },
  { method: 'POST', re: /^\/api\/admin\/events\/([^/]+)\/publish$/, action: 'publish' },
  { method: 'GET', re: /^\/api\/me\/export$/, action: 'export' },
  { method: 'GET', re: /^\/api\/admin\/events\/([^/]+)\/export\.json$/, action: 'export' },
  { method: 'GET', re: /^\/api\/admin\/backup\/([^/]+)$/, action: 'export' },
  { method: 'POST', re: /^\/api\/admin\/events\/import$/, action: 'import' },
  { method: 'POST', re: /^\/api\/admin\/events\/([^/]+)\/import\/(?:csv|sheet)$/, action: 'import' },
];

export function matchAuditRoute(method, path) {
  for (const rule of AUDIT_ROUTES) {
    if (rule.method !== method) continue;
    const match = rule.re.exec(path);
    if (match) return { action: rule.action, target: match[1] ?? null };
  }
  return null;
}

// TRUST_PROXY -> value for app.set('trust proxy'). Unset/empty/'false' = trust
// nothing (default, safe for direct exposure). 'true' = trust every hop, a
// number = that many hops (1 = the bundled Caddy), or a comma list of trusted
// IPs/CIDRs. Anything else fails fast at startup.
export function parseTrustProxy(raw) {
  const value = String(raw ?? '').trim();
  if (value === '' || value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d{1,2}$/.test(value)) return Number(value);
  const entries = value.split(',').map((s) => s.trim()).filter(Boolean);
  const ok = (e) => /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(e) || ['loopback', 'linklocal', 'uniquelocal'].includes(e);
  if (entries.length && entries.every(ok)) return entries;
  throw new Error(`TRUST_PROXY must be true, false, a hop count or a list of IPs/CIDRs (got "${value}")`);
}

// Login audit rows have no user in req.user (it is resolved before login), so
// the user is read back from the session cookie the login response just set.
// The raw id is never stored — only its keyed hash, same as attachUser.
async function sessionUserIdFromResponse(db, res) {
  const raw = res.getHeader('set-cookie');
  for (const line of [].concat(raw ?? [])) {
    const match = new RegExp(`^${COOKIE_NAME}=([^;]+)`).exec(String(line));
    if (!match) continue;
    try {
      const { rows: [row] } = await db.query(
        `select user_id from auth_sessions where id_hash = $1 and expires_at > now()`,
        [hashSecret(decodeURIComponent(match[1]))]
      );
      return row?.user_id ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

export function createSecurityMiddleware(pool) {
  // key -> request timestamps inside the current window (per app instance)
  const buckets = new Map();

  function allow(key, max, windowMs, now) {
    const recent = (buckets.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      buckets.set(key, recent);
      return false;
    }
    recent.push(now);
    buckets.set(key, recent);
    if (buckets.size > BUCKET_PRUNE) {
      for (const [k, list] of buckets) {
        if (!list.some((t) => now - t < windowMs)) buckets.delete(k);
      }
    }
    return true;
  }

  return function security(req, res, next) {
    // 1) Headers on every response (pages, APIs, errors, static files).
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', CSP);

    // 2) In-memory rate limiting for API writes.
    const isMagicLink = req.method === 'POST' && req.path === '/api/auth/request';
    const isApiWrite = WRITE_METHODS.has(req.method) && req.path.startsWith('/api/');
    if (isMagicLink || isApiWrite) {
      const windowMs = isMagicLink ? MAGIC_WINDOW_MS : WRITE_WINDOW_MS;
      // Writes: the signed-in user (attachUser ran first); anonymous -> IP.
      // Magic links: always per IP (per-email limits live in routes/auth.js).
      const who = req.user ? `user:${req.user.id}` : `ip:${req.ip}`;
      const allowed = allow(
        isMagicLink ? `magic:ip:${req.ip}` : `write:${who}`,
        isMagicLink ? MAGIC_MAX : WRITE_MAX,
        windowMs,
        Date.now()
      );
      if (!allowed) {
        res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
        return res.status(429).json({ error: 'rate_limited' });
      }
    }

    // 3) Audit log from the route table — successful requests only.
    const rule = matchAuditRoute(req.method, req.path);
    if (rule) {
      res.on('finish', async () => {
        if (res.statusCode >= 400) return;
        const actorId = rule.action === 'login'
          ? await sessionUserIdFromResponse(pool, res)
          : (req.user?.id ?? null);
        audit(pool, {
          actorId,
          action: rule.action,
          target: rule.target ?? actorId,
          ip: req.ip,
          meta: { status: res.statusCode },
        });
      });
    }
    next();
  };
}
