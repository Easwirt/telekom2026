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
- **Live tools inside each session:** check-in, captions with translation, reactions, and Q&A with upvotes.
- **Networking:** suggests people with matching interests and languages, plus a place to meet them — `networking.html` lists interest groups and organizer-hosted lunch/networking spots (with room links to the map) that anyone can join.
- **Live captions:** `captions.html` shows large-text captions per session with an EN/SK/DE language switch; staff/speakers get a caption console and admins a scripted demo transcript.
- **Materials:** slides unlock after each session, plus event photos, session ratings and overall feedback.

**For organizers** (the *Organizer* button)
- A live view of how many people are interested in each session.
- Announcements sent to all attendees.
- A **config editor**: change the JSON in the browser and the app updates straight away, then export the result as `event.js`.
- An **event lifecycle screen** (`events-admin.html`): duplicate an event into an editable draft, import data (JSON config, sessions/speakers CSV with a dry-run check, or a Google Sheet link), upload branding (logo, hero, accent colour), build simple info pages (FAQ and sponsors templates), hand out printable QR-code sheets (one QR for the event, one per room), export all event data as one re-importable JSON file, and preview a draft as an attendee (with a visible PREVIEW ribbon). Draft events are hidden from attendees until published.
- A **registration desk** (`staff.html`): live attendee search with status badges and check-in, walk-in registration with instant ticket codes, per-session signup counts with capacity bars and waitlists, the attendee list and a CSV export.
- **Q&A moderation** (`moderate.html`): staff, speakers and admins approve, hide and answer audience questions in real time, filter per session and get a big-screen answered list. The per-event switch `moderation.enabled` in the event config (toggle in the page, admin only) makes new questions wait as *pending* until approved; hidden/pending questions are never served to attendees.
- **Staff portal** (`staff-portal.html`): my duties (from admin-set staff assignments), a live dashboard (now/next sessions with rooms, open issue count, pending questions, checkpoint counts vs capacity, staff-only announcements), issue triage (ack → resolved, assign to a teammate with an `ops` notification), an internal staff chat channel and staff instructions (a staff-only block page, hidden from the public pages API).
- **Issue reports:** any signed-in user can report a problem (room / tech / safety / other). The reusable button module `public/js/report-issue.js` exports `mountReportButton(el)` — attendee pages can drop it in with one import; the slug comes from `?event=`, `<body data-event>` or the option object.

## Reusing it for another event

Edit only `public/event.js`:

```js
window.EVENT_CONFIG = {
  event:    { name, date, dateLabel, venue, accent, wifi, helpdesk, languages },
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
server/routes/        – API routers (auth, users, events, admin-events)
server/test/          – tests (node --test)
public/               – the whole frontend, served statically by Express
  index.html          – app shell (loads js/main.js)
  hub.html            – launcher page linking every feature PoC
  admin.html          – admin event editor (list, create, JSON config, publish)
  events-admin.html   – organizer event lifecycle (duplicate, import, branding,
                        pages editor, QR sheet, export, draft preview)
  networking.html     – meetup groups & lunch/networking spots (task 23)
  captions.html       – live captions with translation + staff console (task 23)
  moderate.html       – Q&A moderation for staff/speakers/admins (task 22)
  staff-portal.html   – staff portal: duties, dashboard, issues, chat,
                        instructions (task 22)
  css/evvy.css        – Evvy design system: tokens (light/dark), components, page blocks
  styles.css          – legacy shim, @imports css/evvy.css
  event.js            – event config; now only the offline fallback / import sample
  js/                 – ES modules: main.js (boot + views), api.js, auth.js, i18n.js, admin.js
```

## What the prototype fakes

These parts are simulated and would be replaced in production:
- Room occupancy is simulated. In production it would come from check-ins or sensors.
- The caption source is MOCKED (labelled in the UI): staff type lines or admins run a scripted 12-line demo transcript — there is no audio capture or speech-to-text. Translation to the viewer language is real (server-side via the configured LLM fast model, cached per caption) and falls back to the original text with an "original" badge when the LLM is unavailable.
- The assistant matches keywords. In production it would call a language model.
- Slides and photos are placeholders.
- The map's "You are here" is the room whose QR code or link was opened — there is no real indoor positioning (no GPS/beacons).
- Invite-only sessions use a shared invite code from the event config (`registration.inviteOnlyCodes[]`). There are no per-person invitations — in production each guest would get a personal code.
- Registration requirements (`requireName`, `requireEmail`) are read from the event config and enforced at signup; walk-in registrations don't send emails beyond the existing ticket mailer.
- The backend is a skeleton so far (health endpoint, migrations, static hosting), so announcements, Q&A and check-ins are still stored on the device only.
- Notification reminders (task 16) run in-process on an interval — no job queue. Browser notifications use the plain Notification API, not Web Push; reminders stay quiet until `agenda_items` (smart agenda, task 13) exists.
- Google-Sheets import works only for sheets shared as "anyone with the link" — the server rewrites the link to Google's CSV export URL. No OAuth, no private sheets.

## Comparison with existing tools

| Tool | Limitation | Evvy |
|---|---|---|
| Whova, Cvent, Bizzabo | Needs an app download, mostly a static agenda | Opens from a link, adapts to the time of day |
| Sched | Agenda only | Adds live, map, networking and recap features |
| Swapcard, Brella | Networking only | Networking linked to sessions and lunch |
| Slido | A separate link | Q&A built into each session |
