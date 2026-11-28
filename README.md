# EventKit Live

An event companion that runs in the browser, so attendees don't need to download an app. It helps them find their way before, during and after an event, and it can be reused for any event by editing one config file.

Built for the **"Beyond the Agenda: Reimagine the Digital Event Experience"** challenge. The example event is **TECH FORWARD**: 12 May 2027, around 200 attendees, 30 of them international guests, with parallel breakout sessions.

## Quick start

```bash
python3 -m http.server 8080
# open http://localhost:8080
```

There is no build step and nothing to install. It's plain HTML, CSS and JavaScript, so you can also open `index.html` directly.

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
- **Indoor map:** an animated route and step-by-step directions between buildings.
- **Event assistant in English, Slovak and German:** answers questions about rooms, lunch, Wi‑Fi, slides and which session to join.
- **Live tools inside each session:** check-in, captions with translation, reactions, and Q&A with upvotes.
- **Networking:** suggests people with matching interests and languages, plus a place to meet them.
- **Materials:** slides unlock after each session, plus event photos, session ratings and overall feedback.

**For organizers** (the *Organizer* button)
- A live view of how many people are interested in each session.
- Announcements sent to all attendees.
- A **config editor**: change the JSON in the browser and the app updates straight away, then export the result as `event.js`.

## Reusing it for another event

Edit only `event.js`:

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
index.html   – app shell
styles.css   – theme tokens (light and dark), layout
event.js     – event config (the only file to edit per event)
app.js       – rendering, state, assistant, map, live features
```

## What the prototype fakes

These parts are simulated and would be replaced in production:
- Room occupancy is simulated. In production it would come from check-ins or sensors.
- Captions are scripted lines. In production they would come from speech-to-text plus translation.
- The assistant matches keywords. In production it would call a language model.
- Slides and photos are placeholders.
- There is no backend, so announcements, Q&A and check-ins are stored on the device only.

## Comparison with existing tools

| Tool | Limitation | EventKit |
|---|---|---|
| Whova, Cvent, Bizzabo | Needs an app download, mostly a static agenda | Opens from a link, adapts to the time of day |
| Sched | Agenda only | Adds live, map, networking and recap features |
| Swapcard, Brella | Networking only | Networking linked to sessions and lunch |
| Slido | A separate link | Q&A built into each session |
