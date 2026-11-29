# Evvy demo scenario — Tech Forward 2027 — Bratislava (~10 minutes)

A scripted walkthrough that shows **every Evvy feature** on one coherent story:
a fictional one-day tech conference with 2 buildings, 9 rooms on several
floors, 4 tracks, 12 speakers and ~20 sessions — plus a seeded cast
(organizer, 2 staff, 3 speakers, 15 attendees) with tickets, check-ins, a
**full workshop with a waitlist**, live Q&A, quiz + poll responses, chat,
meetups, ratings, photos, materials and an AI usage history.

All names, companies and brands in the demo data are fictional.

---

## 0. Setup (before the audience walks in)

```bash
# start the stack (app on ${APP_PORT}, dev mail UI on 8025 by default)
docker compose up -d --build

# bring the running stack to the exact scenario start state
docker compose exec app npm run demo:reset     # = seed:demo: re-imports
                                               # public/event.js + demo data
curl -fsS http://localhost:${APP_PORT:-8080}/api/health   # -> {"ok":true,...}
```

`demo:reset` is idempotent — run it any time the demo got messy. It never
deletes users; it rebuilds the event and all demo content around them.

**Devices & roles**

| Role | Device | Sign in with (dev login button, or magic link via Mailpit) |
|---|---|---|
| Attendee "Andy" | phone (390px window) | `attendee@example.com` |
| Organizer | laptop | `admin@example.com` |
| Staff "Sam" | second phone | `staff@example.com` |
| Speaker | laptop or phone | `speaker@example.com` |
| Big screen | projector / second monitor | none (public view) |

The **Dev login** button on `/hub.html` skips the email round-trip (dev only).
Tip: open each role in its own browser profile or private window so the
sessions don't kick each other.

**URLs below** are written as `${B}` = `http://localhost:${APP_PORT:-8080}`.
The demo clock is virtual: add `&t=HH:MM` to any attendee URL to jump to that
time of day (`?live=1` follows the real clock instead).

Automated version (also the screenshot generator):

```bash
docker run --rm --network <compose-network> -e BASE=http://app:8080 \
  -v "$PWD":/w -w /w mcr.microsoft.com/playwright:v1.49.1-noble \
  sh -c 'npm i -s playwright@1.49.1 && node scripts/demo-walkthrough.mjs'
# -> docs/screenshots/demo-*.png, fails on console errors / HTTP >= 400
```

---

## Act 1 — Discover & register (~1.5 min) — *attendee phone + laptop*

1. **Open the hub** — `${B}/hub.html`
   *Say:* "One link, no app store. Everything at the event lives here."
   Show the role-aware launcher (attendee/staff/organizer sections appear
   after the dev logins).
2. **Open the app before the event** — `${B}/?e=tech-forward&t=08:15`
   The screen is in the **before** phase: countdown, day planner, tips.
   *Say:* "Before doors, Evvy is a planner, not a PDF."
   Switch the language EN → SK → DE in the header — the whole UI translates.
3. **Register & get a ticket** — `${B}/register.html?e=tech-forward`
   Tap **Register** → the QR ticket appears instantly (and is mailed — in dev
   it lands in Mailpit at `http://localhost:8025`).
4. **Sign up for a workshop** on the same page: the
   **"Hands-on: AI agents that don't break"** card shows **12/12 — full**;
   signing up now joins the **waitlist** (position shown). The other
   workshops show live capacity meters.
   *Say:* "Capacities and waitlists are real server state, not decoration."

## Act 2 — Arrive: ticket, check-in, map & 3D route (~2 min) — *staff phone + attendee phone*

5. **Staff scans the ticket** — staff phone: `${B}/scan.html?e=tech-forward`
   Point the scanner at the attendee's QR (or use manual code entry). The
   check-in lands instantly — the attendee phone (recap/home) shows it.
   *Say:* "Scans queue on-device when offline and sync idempotently later."
   *(Mocked: offline mode trusts a roster downloaded to the staff device.)*
6. **Venue map** — `${B}/map.html?e=tech-forward&from=entrance&to=w101`
   Two buildings, floors, POIs, live room pulse. Route from the entrance to
   Workshop W.1.01 on Level 1 with step-by-step directions; toggle
   **step-free** — the route switches to the elevator.
   *(Mocked: occupancy is simulated; "you are here" is the QR/link target.)*
7. **Same route in 3D** — `${B}/map3d.html?e=tech-forward&from=entrance&to=w102`
   Stacked floors, extruded rooms, the route climbs the stairs/elevator
   across floors; drag to orbit, "explode floors" slider.
8. **Room page (QR target)** — `${B}/room.html?e=tech-forward&r=aurel`
   What's on in this room, now/next, how full it is. *Say:* "Print this QR on
   the door sign — attendees land exactly here."

## Act 3 — Live session: Q&A, poll/quiz on the big screen, captions, chat (~2.5 min) — *attendee phone + big screen*

9. **Open the session** — `${B}/?e=tech-forward&s=b1&t=11:05`
   The session sheet is the live layer: check-in, reactions, upvoted Q&A,
   materials, recording notice. The demo attendee already has this workshop
   (Plan A) and a clash badge for the parallel zero-trust talk (Plan B).
10. **Audience asks** — in the session sheet, ask
    *"Will the sandbox stay open after the conference?"* — it appears on the
    Q&A list and upvotes in real time. The organizer can flip the
    **moderation switch** in `${B}/moderate.html?e=tech-forward` so new
    questions wait as *pending* until approved (seeded pending questions are
    waiting there already).
11. **Live quiz + poll on the big screen** — open
    `${B}/bigscreen.html?event=tech-forward` on the projector and
    `${B}/play.html?e=tech-forward` on phones. The seeded **warm-up quiz**
    and the **track poll** are active with real answers — results bars and
    the leaderboard update live on both screens.
12. **Live captions** — `${B}/captions.html?e=tech-forward&s=b1`
    Large-text captions with EN/SK/DE translation switch. Real speech-to-text
    comes from `transcribe.html` (speaker/staff device); the seeded replay
    transcript is demo content. *(Mocked: translation needs the configured
    LLM; without it captions show the original text with an "original" badge.)*
13. **Chat** — `${B}/chat.html?e=tech-forward`
    `#general` is alive (wifi, lunch tables, room pulse chatter); the
    **session-b1** channel carries the workshop conversation; staff see their
    own `#staff` channel. Announcements arrive as toasts + notification
    center entries.

## Act 4 — Organizer: build, edit, lifecycle, stats (~2 min) — *organizer laptop*

14. **Organizer dashboard** — `${B}/organizer.html?e=tech-forward`
    Live interest per session, occupancy, open issues — the "move the
    breakout to a bigger room early" story. The **event builder** on the same
    page edits the event with forms instead of JSON; the **AI edit panel**
    takes instructions like *"add a 20-minute closing panel on data privacy"*
    and drafts the change for review before it is applied
    *(AI features need `LLM_*` configured; without a key they say so
    honestly — deterministic checks still run).*
15. **Config editor** — `${B}/admin.html?e=tech-forward`
    The whole event as JSON, edited live in the browser, exportable as
    `event.js` — the "reuse for any event in 5 minutes" story.
16. **Event lifecycle** — `${B}/events-admin.html?e=tech-forward`
    Duplicate as template, import (JSON/CSV/Sheet), branding upload, page
    builder, printable QR sheets, JSON export, draft preview with the
    PREVIEW ribbon, publish.
17. **Stats** — `${B}/stats.html?e=tech-forward`
    Check-ins per checkpoint (Entrance, Lunch, Workshop floor), engagement,
    CSV export. *(Mocked: platform performance metrics are in-process only.)*

## Act 5 — Staff ops (~1 min) — *staff phone + organizer laptop*

18. **Registration desk** — `${B}/staff.html?e=tech-forward`
    Search the attendee list (status badges), walk-in registration with
    instant ticket code, per-session signup counts with capacity bars — find
    the **full** agent workshop with its waitlist; the four not-yet-arrived
    demo attendees are still "registered".
19. **Staff portal** — `${B}/staff-portal.html?e=tech-forward`
    My duties, live dashboard, **open issue** ("Projector HDMI flickers…")
    → acknowledge → assign → resolved, staff chat, staff-only instructions
    page (hidden from the public pages API).
20. **Targeted announcements** — in the staff portal/organizer view, send one
    announcement to *all* and one to *staff only*; phones get them instantly.

## Act 6 — After the event: feedback, recap, replay, privacy (~1.5 min) — *attendee phone*

21. **Jump to after** — `${B}/?e=tech-forward&t=18:30` — the app flips to the
    **after** phase: personal recap.
22. **Recap** — `${B}/recap.html?e=tech-forward`
    Sessions attended, takeaways, slides (unlocked after each session),
    photo gallery (approved shots; one upload is still pending in
    `${B}/feedback-admin.html?e=tech-forward` for the moderation demo),
    ratings + the post-event survey (seeded answers power
    feedback-admin's aggregates and CSV).
23. **Replay** — `${B}/replay.html?e=tech-forward&s=b1`
    The seeded recording with synced transcript, clickable seek, chapters and
    the AI summary. *(Mocked: the fixture audio is a generated tone; the
    transcript lines are demo content.)*
24. **Privacy** — `${B}/privacy.html?e=tech-forward`
    Download all my data as JSON; delete my account (typed DELETE + fresh
    session). Organizer side: `${B}/privacy-admin.html?e=tech-forward` —
    deletion queue, retention windows with dry-run, sessions, audit log.

## Act 7 — AI concierge + trip planner (~1 min) — *attendee phone*

25. **Ask the assistant** — `${B}/assistant.html?e=tech-forward`
    "What is the Wi-Fi password?" (instant, from config — no LLM), then
    "Where is the zero-trust talk and is it full?" (grounded answer with
    verified deep links). EN/SK/DE. *(Every AI call is metered in
    ai_usage and capped; with no LLM key the page says so.)*
26. **Plan the trip** — `${B}/trip.html?e=tech-forward`
    The seeded Vienna → Bratislava plan: departure time, route, weather,
    hotels/food near the venue, arrival buffer before the first saved
    session, checklist, `.ics` export. The agent shows its tool steps.
    *(Mocked: public-transport times are estimates; hotels come from
    OpenStreetMap — names and positions only.)*
27. **Info pages** — `${B}/page.html?e=tech-forward&slug=faq`,
    `...&slug=sponsors`, `...&slug=venue` — FAQ, partners (fictional), and
    the venue/getting-there page built from blocks.

---

## Reset & teardown

```bash
docker compose exec app npm run demo:reset   # exact scenario start state
docker compose down                          # stop (add -v to drop the DB)
```

## What is mocked (say it honestly on stage)

- Room occupancy and the room pulse are **simulated** (no sensors).
- "You are here" is the room whose QR/link you opened (no indoor positioning).
- Captions: real browser-mic + server/browser STT where available; the seeded
  replay transcript and staff-typed lines are **demo content**.
- Translation and AI answers need a configured LLM; without one the UI says
  so and falls back (config answers, original captions, deterministic checks).
- Trip planner: transport times estimated, hotel/food names from OSM only.
- Quiz "from material" uses pasted text (no materials store integration).
- Subscription plans on the platform console set limits only — no billing.
