# Deploying Evvy to a VPS

One command deploys the whole stack (app + PostgreSQL) over SSH:

```sh
./scripts/deploy.sh <ssh-host>            # e.g. ./scripts/deploy.sh evvy@example.com
./scripts/deploy.sh <ssh-host> --dry-run  # print every command, run nothing
```

What it does: `rsync` the project to `~/evvy` on the server (excluding
`.env`, `node_modules`, `.git`), then run
`docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build`
there, then poll `/api/health` until the app answers.

## Prerequisites

- A Linux VPS (Ubuntu 22.04+ or similar) with DNS set up.
- Docker Engine + the compose plugin (`docker compose version` works).
- SSH access as a user that may run Docker.
- Outbound access for the LLM API and your SMTP relay; ports 80/443 open if
  you use the optional Caddy proxy.
- Local machine: `rsync` and `ssh` available.

## `.env` checklist (on the server, in `~/evvy/.env`)

The deploy script never syncs `.env` — create it on the server before the
first deploy (copy `.env.example` as a starting point). Required for
production:

| Variable         | Why                                                                 |
| ---------------- | ------------------------------------------------------------------- |
| `SESSION_SECRET` | Long random string (`openssl rand -hex 32`). Sessions are invalid if it changes. |
| `APP_BASE_URL`   | Public origin, e.g. `https://events.example.com` — magic links point here. |
| `DOMAIN`         | Your hostname (only needed for the optional Caddy profile).          |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | A real SMTP relay — magic-link login needs it (Mailpit is dev-only). |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_FAST_MODEL`, `EMBEDDING_MODEL` | Server-side AI features. The key never reaches the browser. |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Database credentials (change the password!). |
| `APP_PORT`       | Host port for the app if you publish it directly (e.g. `21000`).     |

The prod override forces `AUTH_DEV_LOGIN` off and `NODE_ENV=production`.

## Deploy

```sh
./scripts/deploy.sh <ssh-host>
```

First start applies SQL migrations and seeds the event from
`public/event.js` (only when the events table is empty). The **first user
who signs in becomes admin** — register yourself before inviting others;
everyone after that is a regular attendee (roles can be changed by an admin).

Verify the app from inside the containers, so the commands do not depend on
`$APP_PORT` being exported in your remote login shell (it lives in `.env`):

```sh
ssh <ssh-host> 'cd ~/evvy && docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  exec app sh -c '\''wget -qO- "http://127.0.0.1:$PORT/api/health"'\'''
```

(`$PORT` is always 8080 inside the container, so the same command works
everywhere. With the Caddy profile, check `https://$DOMAIN` from outside.)

### Optional: automatic HTTPS via Caddy

Set `DOMAIN` in `~/evvy/.env`, point its DNS record at the server, then:

```sh
ssh <ssh-host> 'cd ~/evvy && docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  -f docker-compose.caddy.yml --profile caddy up -d'
```

With `docker-compose.caddy.yml` the app port is published on `127.0.0.1`
only — Caddy terminates TLS on 80/443 and proxies to the app container.
Access the app at `https://$DOMAIN`; `APP_BASE_URL` must match.
`TRUST_PROXY` is off by default (the prod override publishes the app port directly, so `X-Forwarded-For` could be spoofed). `docker-compose.caddy.yml` binds the app to `127.0.0.1` and sets `TRUST_PROXY=1`, so behind Caddy rate limits and the audit log key on the real client IP. Only set it yourself if you run your own proxy in front of a localhost-only app port.

## Rollback

Releases are rsync snapshots, so roll back by redeploying an older checkout
of the project from your machine:

```sh
git -C /path/to/evvy checkout <known-good-commit>
./scripts/deploy.sh <ssh-host>
```

Migrations are append-only; the app ignores unknown rows. If a bad release
needs the previous image, keep the old containers running until the new stack
is healthy (`deploy.sh` only replaces them after a successful build).

## Backup the database volume

All data lives in the named volume `pgdata` (compose project scoped).
Run the dump/restore **inside the `db` container** via `sh -c`, so
`$POSTGRES_USER`/`$POSTGRES_DB` expand in the container's own environment
instead of your (empty) login shell:

```sh
# dump
ssh <ssh-host> 'cd ~/evvy && docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  exec -T db sh -c '\''pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"'\'' | gzip > evvy-$(date +%F).sql.gz'

# restore
ssh <ssh-host> 'cd ~/evvy && gunzip -c evvy-2026-01-01.sql.gz | docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  exec -T db sh -c '\''psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'\'''
```

Copy dumps off the server (`scp <ssh-host>:~/evvy/evvy-*.sql.gz .`).
