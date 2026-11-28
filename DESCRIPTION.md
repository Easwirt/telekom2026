# Evvy: Project Description

## One-liner

**Evvy** is a companion for event attendees that opens from a single link. It shows what's happening now, guides you to the right room and keeps everything from the event in one place, before, during and after.

## Short description

Big events with parallel sessions and international guests still run on PDF agendas, signs and a separate app for Q&A. **Evvy** replaces all of that with one web page attendees open from a QR code on their badge, with nothing to install.

The screen changes with the event. Before it starts, attendees plan their day and get warned about clashes between sessions they picked. During the event, a Happening Now view shows how full each room is, sends reminders like "your breakout starts in 10 min", and draws the route to the room on a map. Afterwards, it builds a personal recap with slides, photos and feedback. A multilingual assistant (EN/SK/DE) answers questions like "Where is lunch?", and live captions with translation help the international guests follow every talk.

For organizers, the whole event lives in one config file, so the next event takes minutes to set up.

## Full description

### The problem

At events like TECH FORWARD (200 attendees, 30 international guests, parallel breakouts), people don't struggle to find the agenda. They struggle with the moments in between: Which room? Is it full? What did I miss? Where are the slides? The tools on the market each solve one piece. Whova and Cvent need an app download, Sched is just an agenda, Swapcard only does networking, and Slido is another link to share. Attendees end up juggling several tools, and organizers rebuild everything for every event.

### The solution

**Evvy** is a single browser-based companion that covers the whole event:

- **Before:** a countdown, a personal agenda that flags clashes between parallel sessions, and export to your calendar.
- **During:**
  - A live view of what's on, with progress and time left.
  - How full each room is, with a suggestion to switch when a room is filling up ("Congress Hall 97% full, try G.0.31").
  - Reminders before your sessions, and an indoor map with an animated route between buildings.
  - Check-in, live captions with translation, reactions and upvoted Q&A built into every session.
- **After:** a personal recap (sessions attended, takeaways, slides, photos) plus feedback.
- **Anytime:** a multilingual event assistant, and networking suggestions based on interests and languages, with a concrete place to meet ("lunch, table 4").

### Built to reuse

All event data (rooms, sessions, speakers, announcements, branding) is in one `event.js` file. Organizer mode adds a live interest dashboard, announcements sent to everyone, and a config editor in the browser. Change the JSON and the app updates instantly, then export the result as the new event file. There's no build step or backend: the files can be hosted anywhere and opened from a QR code.

### How it fits the judging criteria

| Criterion       | Weight | How Evvy delivers                                                                                                                    |
| --------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Functionality   | 35%    | Agenda, live navigation, materials and recap all work end to end in the demo                                                         |
| User experience | 25%    | Designed for phones, accessible (44px+ touch targets, high contrast, light and dark mode), three languages                           |
| Reusability     | 20%    | One config file, editable in the browser                                                                                             |
| Innovation      | 20%    | Screen that adapts to the event phase, room occupancy with rerouting, reminders, captions with translation, AI-style event assistant |

### Next steps

- A real backend, so announcements, Q&A and check-ins are shared between attendees.
- A language model behind the assistant.
- Room occupancy measured from check-ins or sensors.
- Offline support, so the app works on weak venue Wi‑Fi.
- Moderated photo upload.
- A spreadsheet-to-config import for organizers.

### Tech

Plain HTML, CSS and JavaScript, no dependencies, works from any web server.
