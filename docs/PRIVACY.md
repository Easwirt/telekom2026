# Privacy & data governance (task 26)

How Evvy handles personal data: what is stored, how long it is kept, and how
deletion works — for attendees, organizers and operators.

## What is stored

| Data | Where | Notes |
| --- | --- | --- |
| Account | `users` | email (citext), name, role, language, `deleted_at` marker |
| Login material | `login_tokens`, `auth_sessions` | only **HMAC hashes** of tokens/ids — a DB leak cannot be replayed; sessions expire after 30 days |
| Registrations & check-ins | `registrations`, `checkins`, `session_signups` | ticket codes are random |
| User content | `questions`, `messages`, `agenda_items`, `quiz_answers`, `ratings`, `survey_responses`, `photos`, `trips`, … | linked to the account by FK |
| Notifications & prefs | `notifications`, `user_prefs` | quiet by default (task 16) |
| Metering | `ai_usage`, `request_metrics` | usage counters, no message content |
| Audit log | `audit_log` | actor id, action, target, **hashed IP only** (HMAC with `SESSION_SECRET`), metadata |

IP addresses are never stored in plain text; the rate limiter (below) keeps
them in process memory for at most a few minutes.

## Export

- Attendee: **Privacy page → "Download my data"** (`GET /api/me/export`) — one
  JSON file with the account row plus every row in every table that references
  the account (tables are discovered from the schema, so new feature tables
  are included automatically).
- Organizer: `GET /api/admin/backup/:slug` — JSON dump of one event's rows from
  every table with an `event_id` column. User columns (and with them emails)
  are stripped unless `?include_users=1`.
- Operator: `scripts/backup.sh` — full `pg_dump` via docker compose.

## Deletion flow

1. **Self-service** (attendee): Privacy page → "Delete my data", type `DELETE`
   to confirm. The API also accepts it directly:
   `DELETE /api/me {"confirm":"DELETE"}` — only with a session younger than
   10 minutes (re-auth guard against hijacked long-lived cookies).
2. **Request queue**: Privacy page → request; admins see it in
   *Privacy & retention → Deletion requests* and either **execute** (same
   erasure as step 1) or **reject** it.
3. The **last admin account can never be erased** (HTTP 409).

What erasure (`deleteUser` in `server/privacy.js`) actually does, in one
transaction:

- rows in personal tables (registrations, agenda, notifications, sessions,
  prefs, …) are **deleted** — every table with a FK to `users(id)` is found
  automatically from the catalog;
- **questions and messages** are part of the shared event record: their author
  is repointed to a shared *Deleted user* placeholder account (content stays,
  the person is gone) and voter arrays are cleaned;
- nullable attribution columns (photo/issue/material/ai-usage owner) are set
  to `NULL`;
- the account itself becomes `deleted-<id>@invalid` with an empty name, no
  role and `deleted_at` set, so audit entries keep their reference without
  keeping the person;
- pending magic links for the old address are destroyed.

## Retention

Each event has `retention_days` (default 365). Once the event has ended, a
manual purge run (`POST /api/admin/retention/run`, dry-run with `?dry=1`)
deletes registrations, check-ins, messages, questions and photos of that event
that are older than the window. Organizers run it from
*Privacy & retention → Retention*.

## Security controls

- Every response carries `X-Content-Type-Options`, `Referrer-Policy`,
  `X-Frame-Options: SAMEORIGIN` and a CSP that allows scripts from `'self'`
  only (plus the Google Fonts hosts the pages already use).
- In-memory rate limiting: 10 magic-link requests / 15 min per client IP on
  `/api/auth/request`; 120 writes / min per signed-in user on other `/api/*`
  writes (per IP for anonymous ones) → HTTP 429. Client IPs behind Caddy are
  read only when `TRUST_PROXY` is set.
- Security-relevant actions (login, role change, publish, deletion, export,
  import) are written to the append-only `audit_log`, readable by admins via
  `GET /api/admin/audit`.
- Admins can list active login sessions and revoke them one by one.

## Mocked parts (PoC)

- **Rate limiting is in-process** (single app instance). A multi-node
  deployment needs a shared store.
- **Backups are manual**: `scripts/backup.sh` and the per-event JSON download.
  No scheduler, no off-site storage.
