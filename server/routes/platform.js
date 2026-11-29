// Platform administration API (task 25): everything above individual events —
// events overview, organizer accounts, MOCKED subscription plans (limits and a
// label only, no billing/checkout/invoices), usage and AI consumption
// dashboards, AI limits and system performance. Mounted at /api/platform in
// server/app.js with one line; the router.use below makes every route
// admin-only: unauthenticated requests answer 401, wrong roles 403.
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import {
  ROLES,
  findOrCreateUser,
  hashSecret,
  normalizeEmail,
  requireRole,
} from '../auth.js';
import { createMailer } from '../mailer.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAN_LIMIT_FIELDS = ['max_events', 'max_attendees', 'ai_daily_calls'];

const r1 = (n) => Math.round(Number(n) * 10) / 10;

// Negative plan limits mean "unlimited" (same convention as ai_limits), so a
// valid limit is an integer >= -1.
function isLimit(value) {
  return Number.isInteger(value) && value >= -1;
}

// Non-negative int (0 allowed — blocks the feature outright); -1 is rejected.
function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0;
}

const PLAN_SELECT = `select id, name, max_events, max_attendees, ai_daily_calls, price_eur::float8 as price_eur from plans`;

// ---- shared helpers (also used by admin-events.js) -------------------------

// Validates the plan requested for a new event (body.plan_id, default 'free')
// and enforces its max_events limit. Returns { planId, status, error } where
// status/error are null when creation may proceed.
export async function checkPlanLimit(pool, rawPlanId) {
  const planId = rawPlanId === undefined || rawPlanId === null || rawPlanId === '' ? 'free' : rawPlanId;
  if (typeof planId !== 'string') return { planId: 'free', status: 400, error: 'invalid_plan' };
  const id = planId.trim();
  const { rows: [plan] } = await pool.query('select id, max_events from plans where id = $1', [id]);
  if (!plan) return { planId: id, status: 400, error: 'invalid_plan' };
  if (Number.isFinite(plan.max_events) && plan.max_events >= 0) {
    const { rows: [{ n }] } = await pool.query(
      'select count(*)::int as n from events where plan_id = $1',
      [plan.id]
    );
    if (n >= plan.max_events) return { planId: id, status: 403, error: 'plan_event_limit' };
  }
  return { planId: id, status: null, error: null };
}

// Stamps the chosen plan onto an event (no-op-safe: 'free' is the column default).
export async function setEventPlan(pool, slug, planId) {
  await pool.query('update events set plan_id = $2 where slug = $1', [slug, planId || 'free']);
}

// ---- router ----------------------------------------------------------------

export function createPlatformRouter(pool, { mailer } = {}) {
  const mail = mailer ?? createMailer(); // same fallback as the auth router
  const router = Router();
  router.use(requireRole('admin'));

  // Events overview: status, plan, registrations, attendees (distinct people
  // with at least one check-in) and last activity (latest of config update,
  // registration, check-in, question, chat message).
  router.get('/overview', async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select e.id, e.slug, e.name, e.status, e.plan_id, p.name as plan_name,
                e.created_at, e.updated_at,
                (select count(*)::int from registrations r where r.event_id = e.id) as registrations,
                (select count(distinct ch.registration_id)::int
                   from checkins ch join registrations r2 on r2.id = ch.registration_id
                  where r2.event_id = e.id) as attendees,
                greatest(e.updated_at,
                  coalesce((select max(r3.created_at) from registrations r3 where r3.event_id = e.id), e.updated_at),
                  coalesce((select max(ch2.created_at) from checkins ch2
                     join registrations r4 on r4.id = ch2.registration_id
                    where r4.event_id = e.id), e.updated_at),
                  coalesce((select max(q.created_at) from questions q where q.event_id = e.id), e.updated_at),
                  coalesce((select max(m.created_at) from messages m where m.event_id = e.id), e.updated_at)
                ) as last_activity
           from events e left join plans p on p.id = e.plan_id
          order by e.created_at desc, e.id`
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // Organizer accounts: users holding an admin/staff role.
  router.get('/organizers', async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `select id, email::text as email, name, role, lang, created_at
           from users
          where role in ('admin', 'staff')
          order by created_at, id`
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // Create/invite an organizer account and email the magic sign-in link.
  // Unknown emails get a fresh account (findOrCreateUser), known ones just
  // receive the link again — both answer 2xx, never a user enumeration.
  router.post('/organizers', async (req, res, next) => {
    try {
      const email = normalizeEmail(req.body?.email);
      if (!email || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'invalid_email' });
      const role = req.body?.role ?? 'staff';
      if (!['admin', 'staff'].includes(role)) return res.status(400).json({ error: 'invalid_role' });
      const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 200) : '';

      const created = await pool.query('select 1 from users where email = $1', [email]);
      const user = await findOrCreateUser(pool, email, role);
      if (name && !user.name) {
        const { rows } = await pool.query(
          'update users set name = $2 where id = $1 returning name',
          [user.id, name]
        );
        user.name = rows[0]?.name ?? user.name;
      }

      // Magic link, same single-use token flow as POST /api/auth/request.
      const token = randomBytes(32).toString('base64url');
      await pool.query(
        `insert into login_tokens (token_hash, email, expires_at)
         values ($1, $2, now() + interval '15 minutes')`,
        [hashSecret(token), email]
      );
      const base = (process.env.APP_BASE_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
      const link = `${base}/api/auth/verify?token=${token}`;
      let invited = true;
      try {
        await mail.sendMail({
          to: email,
          subject: 'You are invited to organize events in Evvy',
          text:
            `You have been invited as ${role} to organize events in Evvy.\n` +
            `Sign in: ${link} (the link works once and is valid for 15 minutes)\n\n` +
            'If you did not expect this email, you can ignore it.\n',
          html:
            `<p>You have been invited as <strong>${role}</strong> to organize events in Evvy.</p>` +
            `<p><a href="${link}">Sign in</a> — the link is valid for 15 minutes and works only once.</p>` +
            `<p>If you did not expect this email, you can ignore it.</p>`,
        });
      } catch {
        invited = false; // account exists; the admin can send the link again
      }
      res.status(created.rows[0] ? 200 : 201).json({ user, created: !created.rows[0], invited });
    } catch (err) {
      next(err);
    }
  });

  // Change a user's role. Reuses the global ROLES validation; the last admin
  // can never be demoted (409 last_admin).
  router.patch('/organizers/:id', async (req, res, next) => {
    try {
      const { role } = req.body ?? {};
      if (!ROLES.includes(role)) return res.status(400).json({ error: 'invalid_role' });
      const id = req.params.id;
      if (!UUID_RE.test(id)) return res.status(404).json({ error: 'not_found' });
      const { rows: [target] } = await pool.query(
        'select id, email::text as email, name, role, lang from users where id = $1',
        [id]
      );
      if (!target) return res.status(404).json({ error: 'not_found' });
      if (target.role === 'admin' && role !== 'admin') {
        const { rows: [{ n }] } = await pool.query(`select count(*)::int as n from users where role = 'admin'`);
        if (n <= 1) return res.status(409).json({ error: 'last_admin' });
      }
      const { rows: [user] } = await pool.query(
        `update users set role = $2 where id = $1
          returning id, email::text as email, name, role, lang`,
        [id, role]
      );
      res.json({ user });
    } catch (err) {
      next(err);
    }
  });

  router.get('/plans', async (_req, res, next) => {
    try {
      const { rows } = await pool.query(`${PLAN_SELECT} order by price_eur, id`);
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // Update one plan (PUT semantics: the full row). Plans are MOCKED — this
  // only changes limits and the display label, nothing is billed.
  router.put('/plans', async (req, res, next) => {
    try {
      const { id, name, max_events, max_attendees, ai_daily_calls, price_eur } = req.body ?? {};
      if (typeof id !== 'string' || !id.trim() || id.length > 40) {
        return res.status(400).json({ error: 'invalid_plan' });
      }
      if (typeof name !== 'string' || !name.trim() || name.length > 100) {
        return res.status(400).json({ error: 'invalid_name' });
      }
      for (const field of PLAN_LIMIT_FIELDS) {
        if (!isLimit(req.body?.[field])) return res.status(400).json({ error: 'invalid_limit' });
      }
      if (!Number.isFinite(Number(price_eur)) || Number(price_eur) < 0) {
        return res.status(400).json({ error: 'invalid_price' });
      }
      const { rows } = await pool.query(
        `update plans set name = $2, max_events = $3, max_attendees = $4, ai_daily_calls = $5, price_eur = $6
          where id = $1
          returning id, name, max_events, max_attendees, ai_daily_calls, price_eur::float8 as price_eur`,
        [id.trim(), name.trim(), max_events, max_attendees, ai_daily_calls, Number(price_eur)]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json({ plan: rows[0] });
    } catch (err) {
      next(err);
    }
  });

  // Assign a plan to an event.
  router.put('/events/:slug/plan', async (req, res, next) => {
    try {
      const planId = req.body?.plan_id;
      if (typeof planId !== 'string' || !planId.trim()) {
        return res.status(400).json({ error: 'invalid_plan' });
      }
      const { rows: [plan] } = await pool.query('select id from plans where id = $1', [planId.trim()]);
      if (!plan) return res.status(400).json({ error: 'invalid_plan' });
      const { rows } = await pool.query(
        `update events set plan_id = $2, updated_at = now()
          where slug = $1
          returning id, slug, name, plan_id`,
        [req.params.slug, plan.id]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json({ event: rows[0] });
    } catch (err) {
      next(err);
    }
  });

  // Daily counts over the last 14 days: registrations, check-ins, Q&A
  // questions, chat messages and active sessions (created before the day
  // ends, not yet expired when it starts).
  router.get('/usage', async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `with days as (
           select generate_series(date_trunc('day', now()) - interval '13 days',
                                  date_trunc('day', now()),
                                  interval '1 day') as day
         )
         select to_char(d.day, 'YYYY-MM-DD') as date,
                (select count(*)::int from registrations r
                  where r.created_at >= d.day and r.created_at < d.day + interval '1 day') as registrations,
                (select count(*)::int from checkins c
                  where c.created_at >= d.day and c.created_at < d.day + interval '1 day') as checkins,
                (select count(*)::int from questions q
                  where q.created_at >= d.day and q.created_at < d.day + interval '1 day') as questions,
                (select count(*)::int from messages m
                  where m.created_at >= d.day and m.created_at < d.day + interval '1 day') as messages,
                (select count(*)::int from auth_sessions s
                  where s.created_at < d.day + interval '1 day' and s.expires_at > d.day) as sessions
           from days d
          order by d.day`
      );
      res.json({ days: rows });
    } catch (err) {
      next(err);
    }
  });

  // AI consumption from ai_usage (task 21 metering): totals today, per
  // feature, per day and the heaviest users, plus the current ai_limits.
  router.get('/ai-usage', async (_req, res, next) => {
    try {
      const [totals, byFeature, byDay, topUsers, limits] = await Promise.all([
        pool.query(
          `select count(*)::int as calls,
                  coalesce(sum(prompt_tokens + completion_tokens), 0)::int as tokens,
                  coalesce(count(*) filter (where not ok), 0)::int as failures
             from ai_usage
            where created_at >= date_trunc('day', now())`
        ),
        pool.query(
          `select feature,
                  count(*)::int as calls,
                  coalesce(sum(prompt_tokens + completion_tokens), 0)::int as tokens,
                  coalesce(count(*) filter (where not ok), 0)::int as failures
             from ai_usage
            where created_at > now() - interval '14 days'
            group by feature
            order by calls desc, feature
            limit 20`
        ),
        pool.query(
          `with days as (
             select generate_series(date_trunc('day', now()) - interval '13 days',
                                    date_trunc('day', now()),
                                    interval '1 day') as day
           )
           select to_char(d.day, 'YYYY-MM-DD') as date,
                  (select count(*)::int from ai_usage a
                    where a.created_at >= d.day and a.created_at < d.day + interval '1 day') as calls,
                  (select coalesce(sum(a.prompt_tokens + a.completion_tokens), 0)::int from ai_usage a
                    where a.created_at >= d.day and a.created_at < d.day + interval '1 day') as tokens
             from days d
            order by d.day`
        ),
        pool.query(
          `select u.id, u.email::text as email, u.name,
                  count(*)::int as calls,
                  coalesce(sum(a.prompt_tokens + a.completion_tokens), 0)::int as tokens
             from ai_usage a left join users u on u.id = a.user_id
            where a.created_at > now() - interval '14 days'
            group by u.id, u.email, u.name
            order by calls desc, email
            limit 10`
        ),
        pool.query(`select daily_calls, per_user_daily from ai_limits where scope = 'global' limit 1`),
      ]);
      res.json({
        limits: limits.rows[0] ?? null,
        today: totals.rows[0],
        byFeature: byFeature.rows,
        byDay: byDay.rows,
        topUsers: topUsers.rows,
      });
    } catch (err) {
      next(err);
    }
  });

  // Writes the event-wide AI caps (scope 'global'); task 21's checkLimit
  // enforces them on every metered LLM call. Zero is allowed (AI off);
  // anything negative is rejected — use the plan limits for "unlimited".
  router.put('/ai-limits', async (req, res, next) => {
    try {
      const { daily_calls: dailyCalls, per_user_daily: perUserDaily } = req.body ?? {};
      if (!isNonNegativeInt(dailyCalls) || !isNonNegativeInt(perUserDaily)) {
        return res.status(400).json({ error: 'invalid_limits' });
      }
      const { rows } = await pool.query(
        `update ai_limits set daily_calls = $2, per_user_daily = $3
          where scope = $1
          returning scope, daily_calls, per_user_daily`
      , ['global', dailyCalls, perUserDaily]);
      if (!rows[0]) {
        const inserted = await pool.query(
          `insert into ai_limits (scope, daily_calls, per_user_daily) values ('global', $1, $2)
           returning scope, daily_calls, per_user_daily`,
          [dailyCalls, perUserDaily]
        );
        return res.json({ limits: inserted.rows[0] });
      }
      res.json({ limits: rows[0] });
    } catch (err) {
      next(err);
    }
  });

  // System performance: uptime, memory, db latency, and p50/p95 per route
  // over the request_metrics ring buffer (last hour). In-process only.
  router.get('/performance', async (_req, res, next) => {
    try {
      const t0 = performance.now();
      await pool.query('select 1');
      const dbLatencyMs = r1(performance.now() - t0);

      const [window, perRoute] = await Promise.all([
        pool.query(
          `select count(*)::int as n,
                  coalesce(count(*) filter (where status >= 500), 0)::int as errors,
                  coalesce(percentile_cont(0.5) within group (order by ms), 0)::float8 as p50,
                  coalesce(percentile_cont(0.95) within group (order by ms), 0)::float8 as p95
             from request_metrics
            where ts > now() - interval '1 hour'`
        ),
        pool.query(
          `select route,
                  count(*)::int as n,
                  coalesce(count(*) filter (where status >= 500), 0)::int as errors,
                  coalesce(percentile_cont(0.5) within group (order by ms), 0)::float8 as p50,
                  coalesce(percentile_cont(0.95) within group (order by ms), 0)::float8 as p95,
                  coalesce(max(ms), 0)::int as max_ms
             from request_metrics
            where ts > now() - interval '1 hour'
            group by route
            order by n desc, route
            limit 25`
        ),
      ]);
      const { n, errors, p50, p95 } = window.rows[0];
      const mem = process.memoryUsage();
      res.json({
        window: '1h',
        uptime_s: r1(process.uptime()),
        db_latency_ms: dbLatencyMs,
        memory: { rss_mb: r1(mem.rss / 1048576), heap_used_mb: r1(mem.heapUsed / 1048576) },
        requests: n,
        error_rate: n > 0 ? r1(errors / n) : 0,
        latency: { p50: r1(p50), p95: r1(p95) },
        routes: perRoute.rows.map((row) => ({
          route: row.route,
          n: row.n,
          errors: row.errors,
          p50: r1(row.p50),
          p95: r1(row.p95),
          max_ms: row.max_ms,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
