# Evvy — engineering rules for coding agents

Read `.claude/PLAN.md` (section v3) for the product roadmap. Your current task is given in the prompt; do ONLY that task.

## Fixed decisions (do not change)
- Name: **Evvy** (rename "EventKit Live" in UI/README when you touch those files).
- Backend: Node.js 24 + Express, `pg` for Postgres, `ws` for realtime. ES modules (`"type": "module"`). Code lives in `server/`.
- Allowed extra npm deps: nodemailer, qrcode, web-push, multer, cookie-parser. Add others only if truly needed.
- DB: PostgreSQL 16 in Docker. SQL migrations in `server/migrations/NNN_name.sql`, applied automatically on server start by `server/migrate.js`.
- Frontend: stays plain HTML/CSS/JS (no build step, no framework), served by Express from `public/`. Split new code into ES modules under `public/js/`.
- Everything runs via `docker compose up --build` (services: `app`, `db`, `mailpit`). App on port 8080. Must also be production-ready: `docker-compose.prod.yml` override without mailpit, restart policies, healthchecks, volumes.
- Config/secrets only from env (`.env`, see `.env.example`). NEVER hard-code keys. NEVER send the LLM key to the browser.
- Do NOT open `.env` (secrets); read `.env.example` for variable names. docker compose loads `.env` automatically.
- AI: OpenAI-compatible API at `LLM_BASE_URL` with `LLM_API_KEY`, model `LLM_MODEL` (fast: `LLM_FAST_MODEL`, embeddings: `EMBEDDING_MODEL`). Call it only from the server (`server/llm.js`, plain fetch to `/chat/completions`).
- Auth: email magic link (sent via SMTP; in dev mailpit catches it at http://localhost:8025) + session cookie. Roles: admin, staff, speaker, attendee. First registered user becomes admin.
- Keep `event.js` JSON import/export working for reuse (seed the DB from it on first start).

## Quality bar
- Tests: `node --test` in `server/test/`. Add tests for every new API route. `npm test` must pass.
- After changes run: `docker compose up -d --build` then `curl -fsS http://localhost:8080/api/health`. Fix until it works.
- Phone-first UI, 44px touch targets, light/dark, EN/SK/DE strings for new UI.
- Small focused commits are NOT needed — do not run git commit; the orchestrator handles git.
- When finished, print a short summary: files changed, how to verify, anything left undone.

## Parallel work rules
- Several tasks may run at the same time in separate git worktrees and get merged later.
- Name new migrations with your task number as prefix: task 07 -> `server/migrations/070_checkpoints.sql`, `071_...`. Never renumber existing migrations.
- Register new routes in their own file `server/routes/<feature>.js` and add one line in the router index; keep edits to shared files (server/app.js, public/js/main.js, package.json) minimal.
- Use `docker compose` with the ports from `.env` (APP_PORT, DB_PORT, MAIL_PORT, MAIL_SMTP_PORT); never assume 8080 in tests/scripts — use `${APP_PORT:-8080}`.
- Docker builds can be slow when other tasks build in parallel. Build with `timeout 900 docker compose build app` and then `docker compose up -d`; if your shell tool has a time limit, run the build in the background, wait, and check again. A timed-out build is NOT a reason to stop — retry, and only finish once the acceptance criteria were actually run.
- Known issue: `server/routes/live.js` guards all `/api/events/:slug/*` with requireAuth. Mount any new `/api/events` router BEFORE `createLiveRouter` in server/app.js (until the fix-up task narrows that guard).

## Rules for tasks 13-27 (user stories, see .claude/USER_STORIES.md)
- UI only with `public/css/evvy.css` (design "Signal"); phone-first, 44px targets, light/dark. Attendee mode and organizer/staff mode are separate pages over one DB.
- New UI strings EN/SK/DE in `public/js/i18n/<feature>.js`; import it with ONE line where needed — do not rewrite `public/js/i18n.js`.
- Do not edit `public/hub.html` (task 27 links everything). Do not edit other tasks' route files.
- One test file `server/test/<feature>.test.js` per task. The live.js guard is already narrowed, but still mount new routers with one line each in server/app.js.
- Stories that can't be real in a PoC are mocked and clearly labelled in UI and README (as the task file says).
