// Request metrics middleware (task 25): records one row per /api/* request
// into the request_metrics ring buffer — route template, status, duration —
// which the platform performance dashboard aggregates into p50/p95 per route.
// Mounted with ONE app.use(...) line before the routers in server/app.js.
// Metrics are best-effort: an insert failure must never break a request.
const KEEP_ROWS = 20_000; // ring buffer size (see 250_platform.sql)
const TRIM_EVERY = 500;   // rows inserted between ring-buffer trims

// Keeps only the newest `keep` rows. When the table holds fewer rows the
// subquery is empty and nothing is deleted.
export async function trimMetrics(pool, keep = KEEP_ROWS) {
  await pool.query(
    `delete from request_metrics
      where id <= (select id from request_metrics order by id desc offset $1 limit 1)`,
    [keep]
  );
}

export function createMetricsMiddleware(pool) {
  let sinceTrim = 0;
  return function metrics(req, res, next) {
    // Capture the full URL now: mounted routers rewrite req.url, so inside the
    // 'finish' handler req.path would only show the router-relative remainder.
    const path = (req.originalUrl ?? req.url).split('?')[0];
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      try {
        // API calls only: page loads and static assets would just flood the
        // buffer, and the prod healthcheck (every 30s) would drown real data.
        if (!path.startsWith('/api/') || path === '/api/health') return;
        // Route template when a route matched ("/api/events/:slug/stats"),
        // else the concrete path (404s and middleware-level responses).
        const route = (req.route?.path ? `${req.baseUrl}${req.route.path}` : path).slice(0, 200);
        const ms = Number((process.hrtime.bigint() - started) / 1_000_000n);
        pool
          .query('insert into request_metrics (route, status, ms) values ($1, $2, $3)', [route, res.statusCode, ms])
          .then(() => {
            sinceTrim += 1;
            if (sinceTrim >= TRIM_EVERY) {
              sinceTrim = 0;
              trimMetrics(pool).catch((e) => { console.log('[metrics-insert-error]', e.message); });
            }
          })
          .catch((e) => { console.log('[metrics-insert-error]', e.message); });
      } catch {
        /* metrics must never break a request */
      }
    });
    next();
  };
}
