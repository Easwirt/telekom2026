# Evvy

An event companion that runs in the browser, so attendees don't need to download an app. It helps them find their way before, during and after an event, and it can be reused for any event by editing one config file.

Built for the **"Beyond the Agenda: Reimagine the Digital Event Experience"** challenge. The demo event is **Tech Forward 2027 — Bratislava**: 12 May 2027, around 220 attendees, 30 of them international guests, with parallel breakout sessions across two buildings (all demo people, companies and brands are fictional).

## Quick start

```bash
cp .env.example .env   # dev defaults work as-is; add real secrets when you have them
docker compose up -d --build
```

- App: http://localhost:`APP_PORT` (8080 by default, set in `.env`)
- Mail UI (dev, Mailpit): http://localhost:8025 — dev SMTP is on port 1025
- Postgres: port from `DB_PORT` in `.env` (5432 by default, for `npm test` and local tooling)

Stop everything with `docker compose down` (add `-v` to also drop the database volume).

### Development

```bash
npm ci          # install dependencies
npm test        # node --test server/test/ (needs the db from docker compose up)
npm start       # run the server outside Docker (DATABASE_URL must point at localhost)
bash scripts/smoke.sh   # end-to-end smoke: every page + one API per router (uses APP_PORT)
node scripts/smoke.mjs  # browser smoke (playwright): every page at 375/1280 + docs/screens/ slots
```

Notes: the browser smoke needs playwright + Chromium — install it inside the
playwright docker image (`docker run --rm --network <compose-net> … sh -c 'npm i -s playwright@1.49.1 && node scripts/smoke.mjs'`), never into this repo. Guest pages probe `GET /api/auth/me`, which answers 401 when signed out — the browser prints that as a console line; it is the expected "not signed in" signal (all pages handle it), not an error.

The server is Node.js 24 + Express (`server/`), PostgreSQL 16 (`db` service), and plain HTML/CSS/JS served from `public/` — no build step, no framework. SQL migrations in `server/migrations/NNN_name.sql` are applied automatically on server start and tracked in `schema_migrations`.

### Demo data

A fresh database seeds itself from `public/event.js` on first start (plus the 3D demo map, a demo replay and a saved trip plan for the demo attendee). To refresh the whole demo layer on an existing database — re-import `event.js` into `tech-forward` and re-seed the demo cast, tickets, check-ins, workshop signups (one full workshop with a waitlist), Q&A, quiz + poll, chat, meetups, ratings, survey answers, photos, speaker materials, staff duties, announcements/notifications, pages and the trip (users are never deleted):

```bash
docker compose exec app npm run demo:reset   # = npm run seed:demo, or set SEED_DEMO=1 in .env
```

Dev only — needs `AUTH_DEV_LOGIN=1`; production ignores both paths. The demo event itself lives in `public/event.js`: 2 buildings / several floors, 9 rooms, 4 tracks, 12 speakers, ~20 sessions from 08:30 registration to 20:00 networking.

### Demo scenario (10-minute presenter script)

`docs/DEMO.md` is a step-by-step script that shows every Evvy feature in ~10 minutes across 7 acts — discover & register, arrive (ticket, check-in, map/3D route), live session (Q&A, quiz/poll on the big screen, captions, chat), organizer (builder + AI edit + lifecycle + stats), staff ops, after the event (feedback, recap, replay, privacy), and the AI concierge + trip planner — with exact URLs, demo logins and what to say. `scripts/demo-walkthrough.mjs` automates the main beats (390px, screenshots in `docs/screenshots/demo-*.png`).

### Sign in


The app has a login screen: enter your email and Evvy sends a one-time magic link (dev: Mailpit at http://localhost:8025 shows it). The very first user to sign in becomes **admin**. While `AUTH_DEV_LOGIN=1` (dev only), a "Dev login" button skips the email round-trip. The header shows the signed-in user with a sign-out button, and `hub.html` is the role-aware launcher that links every feature page (attendee, staff, speaker, organizer, platform).

### Demo logins (dev only, seeded demo data)

`docker compose exec app npm run demo:reset` (or a fresh empty database, or `SEED_DEMO=1`) seeds the demo cast below plus the full demo content — tickets, partial check-ins, a clashing personal agenda, a full workshop with waitlist, Q&A (pending/approved/answered), an active quiz and poll with answers, chat (general/session/staff), meetups, ratings, survey answers, photos, speaker materials, staff duties, an open issue, targeted announcements, an FAQ + sponsors + venue page and a demo replay:

| Role | Email (magic link / dev login) | What it opens |
|---|---|---|
| Admin | `admin@example.com` | organizer dashboard, events-admin, stats, platform console |
| Staff | `staff@example.com`, `staff2@example.com` | registration desk, scanner, staff portal, moderation |
| Speaker | `speaker@example.com` (keynote, s1), `speaker2@example.com` (s2), `speaker3@example.com` (s3) | speaker page, materials, Q&A |
| Attendee | `attendee@example.com` | the attendee app with agenda, ticket, chat, recap |

Plus 14 further demo attendees (deterministic emails like `lena@example.com`, `marek@example.com`, …) that fill workshops, waitlists, meetups and ratings. Roles are seeded deterministically by the demo refresh; passwords don't exist — sign in via the magic link or the dev-login button. `hub.html` hides what the signed-in role cannot open.

### URL parameters
| Parameter | Effect |
|---|---|
| `?t=11:50` | Start at a given demo time |
| `?live=1` | Follow the real clock instead of the demo slider |
| `?s=b1` | Open a session directly (for QR codes on room signs) |
| `?e=<slug>` / `?event=<slug>` | Open a specific event (subpages accept either) |

## Features

**For attendees**
- **Screen changes with the event phase:** a countdown and day planner before the event, a live view during it, and a personal recap afterwards.
- **Agenda:** time slots, rooms, speakers and parallel sessions. You can build your own agenda, see clashes between sessions you picked, and export it as an `.ics` calendar file.
- **What's on now:** the current session with a progress bar and time left, the next sessions, and announcements.
- **How full each room is:** live occupancy, with a suggestion to switch to a quieter parallel session when a room is filling up.
- **Reminders:** for example "your breakout starts in 10 min, ~3 min walk", with a button to show the route.
- **Indoor map:** floors with floor plans, points of interest (toilets, food, exits), a real routed path with step-by-step directions — including a step-free option — and a per-room page as the target of room QR codes.
- **Event assistant in English, Slovak and German:** answers questions about rooms, lunch, Wi‑Fi, slides and which session to join.
- **Indoor map:** an animated route and step-by-step directions between buildings.
- **Event assistant in English, Slovak and German:** answers questions about rooms, lunch, Wi‑Fi, slides and which session to join. Ask "how do I get to the event?" and it links to the trip planner.
- **AI trip planner (`trip.html`):** tell it where you come from, when you arrive and how you travel, and an agent plans the door-to-door trip — departure time, route, weather at the venue, parking/transit note, hotels and food near the venue (only if relevant), an arrival buffer before your first saved session and a checklist. Plans can be saved, edited, re-planned and exported as `.ics`. Built on free OpenStreetMap-family APIs (Nominatim, OSRM, Open-Meteo, Overpass) with a deterministic fallback planner, so it still works without the AI or offline (results are labelled *estimated* — public-transport timetables are never real). Configure the endpoints with `GEO_*` in `.env` (see `.env.example`); the agent shows its tool steps live while planning.
- **Event assistant in English, Slovak and German:** answers questions about rooms, lunch, Wi‑Fi, slides and which session to join. The server grounds every answer in the event data plus the user's agenda, strips references it cannot verify, only builds links from an allow-list, caches repeated questions (10 min), and answers trivial questions (Wi‑Fi, help desk) straight from the config without calling the AI. Every AI call is metered (`ai_usage`) and capped daily (`ai_limits` → HTTP 429).
- **Live tools inside each session:** check-in, captions with translation, reactions, and Q&A with upvotes.
- **Networking:** suggests people with matching interests and languages, plus a place to meet them — `networking.html` lists interest groups and organizer-hosted lunch/networking spots (with room links to the map) that anyone can join.
- **Live captions:** `captions.html` shows large-text captions per session with an EN/SK/DE language switch; staff/speakers get a caption console and admins a scripted demo transcript. **Real speech-to-text** (task 30): `transcribe.html` captures the room mic, transcribes it (server STT or the browser Web Speech fallback) and feeds the same caption pipeline; finished recordings become searchable replays at `replay.html` with transcript, chapters and an AI summary. Microphone capture needs HTTPS (or localhost): over plain http the page shows a notice and disables Start.
- **Works offline:** the app shell, event info (config, agenda, map, announcements, pages, materials) and the last-visited pages keep working without a network, with an offline banner while you are disconnected.
- **Offline ticket scanning for staff:** the scanner queues scans on the device (IndexedDB) when offline, validates them against a roster downloaded earlier, and syncs everything idempotently when the connection returns.
- **Networking:** suggests people with matching interests and languages, plus a place to meet them.
- **Materials:** slides unlock after each session, plus event photos, session ratings and overall feedback.

**For organizers** (the *Organizer* button)
- A live view of how many people are interested in each session.
- Announcements sent to all attendees.
- A **config editor**: change the JSON in the browser and the app updates straight away, then export the result as `event.js`.
- An **event lifecycle screen** (`events-admin.html`): duplicate an event into an editable draft, import data (JSON config, sessions/speakers CSV with a dry-run check, or a Google Sheet link), upload branding (logo, hero, accent colour), build simple info pages (FAQ and sponsors templates), hand out printable QR-code sheets (one QR for the event, one per room), export all event data as one re-importable JSON file, and preview a draft as an attendee (with a visible PREVIEW ribbon). Draft events are hidden from attendees until published.
- A **registration desk** (`staff.html`): live attendee search with status badges and check-in, walk-in registration with instant ticket codes, per-session signup counts with capacity bars and waitlists, the attendee list and a CSV export.
- An **AI studio** (`ai-studio.html`, admins/staff): a deterministic checks panel (incomplete config, schedule conflicts — no AI) and per-item "Generate → Review/edit → Apply" flows for session descriptions, program translations (land in `events.config.i18n`), announcements, an attendee FAQ page, and quiz questions from pasted material. Drafts are returned by the API and persisted only through the explicit apply step.
- **Q&A moderation** (`moderate.html`): staff, speakers and admins approve, hide and answer audience questions in real time, filter per session and get a big-screen answered list. The per-event switch `moderation.enabled` in the event config (toggle in the page, admin only) makes new questions wait as *pending* until approved; hidden/pending questions are never served to attendees.
- **Staff portal** (`staff-portal.html`): my duties (from admin-set staff assignments), a live dashboard (now/next sessions with rooms, open issue count, pending questions, checkpoint counts vs capacity, staff-only announcements), issue triage (ack → resolved, assign to a teammate with an `ops` notification), an internal staff chat channel and staff instructions (a staff-only block page, hidden from the public pages API).
- **Issue reports:** any signed-in user can report a problem (room / tech / safety / other). The reusable button module `public/js/report-issue.js` exports `mountReportButton(el)` — attendee pages can drop it in with one import; the slug comes from `?event=`, `<body data-event>` or the option object.
- **Privacy & data governance** (`privacy.html` for attendees, `privacy-admin.html` for organizers, task 26): attendees download all their data as one JSON export and delete their account plus every linked row (explicit `DELETE` confirm + a session younger than 10 minutes; questions/messages stay as part of the shared event record but are repointed to a *Deleted user* placeholder). Organizers get the deletion-request queue (execute/reject), per-event retention windows with a dry-run-able purge, active login sessions with revoke, the security audit log, per-event JSON backups, and `scripts/backup.sh` for full `pg_dump` dumps. Every response carries hardened security headers (CSP allowing only self scripts, nosniff, frame options, referrer policy); API writes are rate-limited per signed-in user (per IP when anonymous; `TRUST_PROXY` for Caddy); security-relevant actions land in an append-only audit log. See `docs/PRIVACY.md`.

## Reusing it for another event

Edit only `public/event.js`:

```js
window.EVENT_CONFIG = {
  event:    { name, date, dateLabel, venue, accent, wifi, helpdesk, languages },
  // venue can be a string or an object; with an address and lat/lon the trip
  // planner can geocode/route/weather it (lat/lon are backfilled from the
  // address automatically on first use if missing):
  // venue: { name, address: "Prievozska 4, 821 09 Bratislava, Slovakia", lat: 48.1447, lon: 17.1402 }
  rooms:    [{ id, name, building, floor, capacity, x, y, w, h }], // x/y/w/h = map position (0–100)
  entrance: { x, y, label },
  speakers: [{ id, name, role, bio, lang }],
  sessions: [{ id, title, start, end, room, speakers, tags, desc }],
  announcements: [{ at, text }],
  people:   [{ name, from, role, tags, langs }]
};
```

## Project structure

```
server/               – Express app, pg pool, automatic migrations (Node 24, ES modules)
server/migrations/    – SQL migrations (NNN_name.sql), applied on server start
server/routes/        – API routers (auth, users, events, admin-events, trip, …)
server/services/      – event config, geo clients, trip agent, notifications, reminders
server/test/          – tests (node --test)
public/               – the whole frontend, served statically by Express
  index.html          – app shell (loads js/main.js)
  hub.html            – launcher page linking every feature PoC
  admin.html          – admin event editor (list, create, JSON config, publish)
  events-admin.html   – organizer event lifecycle (duplicate, import, branding,
                        pages editor, QR sheet, export, draft preview)
  networking.html     – meetup groups & lunch/networking spots (task 23)
  captions.html       – live captions with translation + staff console (task 23)
  transcribe.html     – live transcription capture (speaker/staff, task 30)
  replay.html         – session replay with synced transcript + chapters (task 30)
  trip.html           – AI trip planner wizard (task 29)
  ai-studio.html      – organizer AI studio: checks + generate/review/apply (task 21)
  assistant.html      – attendee assistant chat (grounded, validated links)
  moderate.html       – Q&A moderation for staff/speakers/admins (task 22)
  staff-portal.html   – staff portal: duties, dashboard, issues, chat,
                        instructions (task 22)
  platform.html       – platform admin console: events overview, organizer
                        accounts, plans, usage, AI + system dashboards (task 25)
  css/evvy.css        – Evvy design system: tokens (light/dark), components, page blocks
  styles.css          – legacy shim, @imports css/evvy.css
  event.js            – event config; now only the offline fallback / import sample
  js/                 – ES modules: main.js (boot + views), api.js, auth.js, i18n.js, admin.js
  js/i18n/            – per-feature EN/SK/DE string dictionaries (trip.js, attendee.js, …)
scripts/              – ops helpers; trip-playwright.cjs = browser check for the trip planner
```

## What is real vs mocked

These parts are simulated and would be replaced in production (the full per-story status with evidence lives in `.claude/STORY_COVERAGE.md`):
- Room occupancy is simulated. In production it would come from check-ins or sensors.
- Caption sources: real browser-mic capture + server/browser speech-to-text (task 30) where available; otherwise the staff-typed lines / scripted demo transcript, which are MOCKED (labelled in the UI). Translation to the viewer language is real (server-side via the configured LLM fast model, cached per caption) and falls back to the original text with an "original" badge when the LLM is unavailable.
- The assistant page (`assistant.html`) is **LLM-backed**: it sends the question plus event context to the configured model, validates every suggested link against the DB and renders verified deep links. Trivial config questions (Wi-Fi, help desk) and cached questions never reach the LLM. Only the in-app **Ask tab** is the keyword-based PoC fallback.
- Trip planner: hotel/restaurant/parking suggestions come from OpenStreetMap (names and positions only — no availability or prices), public-transport and flight times are estimated (no free timetable API), and weather is shown when the event date is inside the forecast horizon.
- "Quiz from material" in the AI studio works with **pasted text only**: loading an uploaded `.txt` by material ID needs the materials store (a later task) and returns `material_unavailable` — labelled as mocked in the UI.
- With no `LLM_API_KEY` configured, the AI endpoints return 503 `llm_unavailable` while the deterministic checks and config-based answers still work.
- Slides and photos are placeholders.
- The map's "You are here" is the room whose QR code or link was opened — there is no real indoor positioning (no GPS/beacons).
- Invite-only sessions use a shared invite code from the event config (`registration.inviteOnlyCodes[]`). There are no per-person invitations — in production each guest would get a personal code.
- Registration requirements (`requireName`, `requireEmail`) are read from the event config and enforced at signup; walk-in registrations don't send emails beyond the existing ticket mailer.
- Offline ticket validation uses a roster the staff device downloaded earlier (PoC trust model: the roster lives in the staff browser's local storage). In production it would be scoped, encrypted and refreshed per shift.
- Notification reminders (task 16) run in-process on an interval — no job queue. Browser notifications use the plain Notification API, not Web Push.
- Google-Sheets import works only for sheets shared as "anyone with the link" — the server rewrites the link to Google's CSV export URL. No OAuth, no private sheets.
- Subscription plans (task 25) are MOCKED and labelled in the UI: Free/Pro/Enterprise only set limits (max events, max attendees, AI calls/day) and a price label — there is no billing, checkout or invoicing. The `max_events` limit is enforced when organizers create events.
- Platform performance metrics (task 25) are collected in-process only (`request_metrics` ring buffer, last 20k API calls): uptime, DB latency, per-route p50/p95 and error rate — no Prometheus/Grafana.
- Besides the task-30 local recordings, `recordings` can also hold external https links only, entered by admins on the feedback-admin page — external links are not validated beyond https.
- Privacy/retention (task 26): the rate limiter is in-process (single app instance — a multi-node deployment needs a shared store), and backups are manual — `scripts/backup.sh` plus a per-event JSON download; there is no scheduler or off-site storage. The rate limit numbers (10 magic links / 15 min, 120 writes / min) and the purge window (`retention_days`, default 365) are env-free constants chosen for the PoC.
- Demo users and demo content (task 27) are seeded only in dev (`AUTH_DEV_LOGIN=1`): `admin@example.com`, `staff@example.com`, `speaker@example.com`, `attendee@example.com` plus a handful of demo attendees with deterministic emails.

### Live transcription & session replays (task 30)

Task 30 replaces the scripted caption demo with **real speech-to-text** and adds session replays:

- **Capture page** `transcribe.html` (speaker/staff/admin): picks the session and spoken language, records the room microphone (optionally with the camera) with `MediaRecorder` (webm/opus), shows a live level meter, elapsed time, caption preview and upload status, and keeps a clear **"Recording" indicator** while active. Chunks (~5 s, ≤ 2 MB) go to `POST /api/events/:slug/sessions/:id/audio-chunk`; brief offline periods are bridged with an IndexedDB queue.
- **Server STT** (optional): with `STT_BASE_URL`/`STT_API_KEY`/`STT_MODEL` (OpenAI-compatible `POST /audio/transcriptions`, `response_format=verbose_json`) set, every chunk is transcribed server-side and pushed as live captions with per-viewer translation. `GET /api/stt/status` (admin) reports `{server:true|false}` from a cached startup probe. **If the configured API has no STT endpoint (our case — the gateway offers no speech model), the server path is labelled "needs STT endpoint" and the browser Web Speech API (`SpeechRecognition`, language from the session) on the speaker device is the live caption path.** If neither is available, the task-23 manual/scripted caption modes remain.
- **Replay**: on stop, chunks are concatenated to `full.webm` under the uploads volume (`uploads/recordings/<event>/<session>/<recId>/`), a `transcript.vtt`/`transcript.txt` is written from the timed captions, and the recording is registered in the task-24 `recordings` table (local `/uploads/...` path with HTTP Range support — the https-only rule keeps applying to external links). An LLM post-pass (fast model) stores a 5-bullet summary, chapters and key quotes in `recording_ai`; failures leave the replay usable without AI.
- **Replay page** `replay.html?e=slug&s=sessionId` (attendee, public): player with a captions `<track>` (translated VTT via `?lang=sk|de` from the shared caption translation cache), clickable transcript that follows playback and seeks on tap, transcript search, chapters, AI summary, transcript download. Linked from the recap page and from the session sheet (which also shows a "This session is recorded" notice while a recording is active). A seeded demo replay for session `b1` makes the page demonstrable out of the box.
- **Mocked / limits**: no server-side video transcoding (webm only — Safari playback of webm/opus is limited, noted in the replay UI), no speaker diarization. The seeded demo replay carries demo transcript lines (its audio is a generated tone fixture, not real speech).

## Comparison with existing tools

| Tool | Limitation | Evvy |
|---|---|---|
| Whova, Cvent, Bizzabo | Needs an app download, mostly a static agenda | Opens from a link, adapts to the time of day |
| Sched | Agenda only | Adds live, map, networking and recap features |
| Swapcard, Brella | Networking only | Networking linked to sessions and lunch |
| Slido | A separate link | Q&A built into each session |

## Deploying to production

Use the prod override (no Mailpit, restart policies, healthchecks, forced-off dev login):

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Point SMTP_HOST at a real relay, set a strong `SESSION_SECRET` (the app refuses to start in production without one), and put Caddy (optional profile) in front for auto-HTTPS with `TRUST_PROXY=1`. Full runbook: `DEPLOY.md`.

## Docs & links

- Story coverage with per-story evidence: `.claude/STORY_COVERAGE.md`
- Privacy model: `docs/PRIVACY.md` · Production runbook: `DEPLOY.md`
- Pitch video: built from the screenshots in `docs/screens/` (slot captures produced by `scripts/smoke.mjs`). The Remotion project lives in the sibling repo `../evvy-video` — copy the PNGs to `evvy-video/public/screens/` and render with `npm run render:draft` → **`../evvy-video/out/evvy-draft.mp4`** (`render:final` → `out/evvy-final.mp4`).
