# Evvy

An event companion that runs in the browser, so attendees don't need to download an app. It helps them find their way before, during and after an event, and it can be reused for any event by editing one config file.

Built for the **"Beyond the Agenda: Reimagine the Digital Event Experience"** challenge. The example event is **TECH FORWARD**: 12 May 2027, around 200 attendees, 30 of them international guests, with parallel breakout sessions.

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
```

The server is Node.js 24 + Express (`server/`), PostgreSQL 16 (`db` service), and plain HTML/CSS/JS served from `public/` — no build step, no framework. SQL migrations in `server/migrations/NNN_name.sql` are applied automatically on server start and tracked in `schema_migrations`.

### Sign in

The app has a login screen: enter your email and Evvy sends a one-time magic link (dev: Mailpit at http://localhost:8025 shows it). The very first user to sign in becomes **admin**. While `AUTH_DEV_LOGIN=1` (dev only), a "Dev login" button skips the email round-trip. The header shows the signed-in user with a sign-out button, and `hub.html` links all feature pages including the admin event editor (`admin.html`).

### URL parameters
| Parameter | Effect |
|---|---|
| `?t=11:50` | Start at a given demo time |
| `?live=1` | Follow the real clock instead of the demo slider |
| `?s=b1` | Open a session directly (for QR codes on room signs) |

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

## What the prototype fakes

These parts are simulated and would be replaced in production:
- Room occupancy is simulated. In production it would come from check-ins or sensors.
- The caption source is MOCKED (labelled in the UI): staff type lines or admins run a scripted 12-line demo transcript — there is no audio capture or speech-to-text. Translation to the viewer language is real (server-side via the configured LLM fast model, cached per caption) and falls back to the original text with an "original" badge when the LLM is unavailable.
- The assistant matches keywords. In production it would call a language model.
- Trip planner: hotel/restaurant/parking suggestions come from OpenStreetMap (names and positions only — no availability or prices), public-transport and flight times are estimated (no free timetable API), and weather is shown when the event date is inside the forecast horizon.
- "Quiz from material" in the AI studio works with **pasted text only**: loading an uploaded `.txt` by material ID needs the materials store (a later task) and returns `material_unavailable` — labelled as mocked in the UI.
- With no `LLM_API_KEY` configured, the AI endpoints return 503 `llm_unavailable` while the deterministic checks and config-based answers still work.
- Slides and photos are placeholders.
- The map's "You are here" is the room whose QR code or link was opened — there is no real indoor positioning (no GPS/beacons).
- Invite-only sessions use a shared invite code from the event config (`registration.inviteOnlyCodes[]`). There are no per-person invitations — in production each guest would get a personal code.
- Registration requirements (`requireName`, `requireEmail`) are read from the event config and enforced at signup; walk-in registrations don't send emails beyond the existing ticket mailer.
- Offline ticket validation uses a roster the staff device downloaded earlier (PoC trust model: the roster lives in the staff browser's local storage). In production it would be scoped, encrypted and refreshed per shift.
- The backend is a skeleton so far (health endpoint, migrations, static hosting), so announcements, Q&A and check-ins are still stored on the device only.
- Notification reminders (task 16) run in-process on an interval — no job queue. Browser notifications use the plain Notification API, not Web Push; reminders stay quiet until `agenda_items` (smart agenda, task 13) exists.
- Google-Sheets import works only for sheets shared as "anyone with the link" — the server rewrites the link to Google's CSV export URL. No OAuth, no private sheets.
- Subscription plans (task 25) are MOCKED and labelled in the UI: Free/Pro/Enterprise only set limits (max events, max attendees, AI calls/day) and a price label — there is no billing, checkout or invoicing. The `max_events` limit is enforced when organizers create events.
- Platform performance metrics (task 25) are collected in-process only (`request_metrics` ring buffer, last 20k API calls): uptime, DB latency, per-route p50/p95 and error rate — no Prometheus/Grafana.
- Session recordings (task 24) are external https links only, entered by admins on the feedback-admin page — nothing is recorded, hosted or transcoded (labelled in the recap UI).
- Privacy/retention (task 26): the rate limiter is in-process (single app instance — a multi-node deployment needs a shared store), and backups are manual — `scripts/backup.sh` plus a per-event JSON download; there is no scheduler or off-site storage. The rate limit numbers (10 magic links / 15 min, 120 writes / min) and the purge window (`retention_days`, default 365) are env-free constants chosen for the PoC.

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
