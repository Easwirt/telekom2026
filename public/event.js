window.EVENT_CONFIG = {
// =====================================================================
// EVENT CONFIG — the ONLY file an organiser edits for a new event.
// (Also editable live in the app: Organizer mode → Config editor.)
// =====================================================================
  event: {
    name: "TECH FORWARD",
    tagline: "Beyond the agenda",
    date: "2027-05-12",
    dateLabel: "12 May 2027",
    venue: { name: "BCT Forum", address: "Prievozska 4, 821 09 Bratislava, Slovakia", lat: 48.1447, lon: 17.1402 },
    attendees: 200,
    accent: "#E20074",
    wifi: { ssid: "[NETWORK]", password: "[PASSWORD]" },
    helpdesk: "[HELPDESK PHONE]",
    languages: ["en", "sk", "de"]
  },
  rooms: [
    // x,y,w,h = position on the venue map (0–100 grid)
    { id: "aurel",   name: "BCT1 Aurel",         building: "BCT1", floor: "Ground", capacity: 220, x: 6,  y: 10, w: 44, h: 34 },
    { id: "congress",name: "Congress Hall",      building: "BCT1", floor: "Ground", capacity: 120, x: 56, y: 10, w: 38, h: 22 },
    { id: "g031",    name: "G.0.31",             building: "BCT1", floor: "Ground", capacity: 70,  x: 56, y: 36, w: 20, h: 14 },
    { id: "canteen", name: "BCT2 Canteen Platz", building: "BCT2", floor: "Platz",  capacity: 250, x: 6,  y: 62, w: 88, h: 26 }
  ],
  entrance: { x: 50, y: 52, label: "Main entrance / Info point" },
  speakers: [
    { id: "s1", name: "[KEYNOTE SPEAKER]", role: "[ROLE, COMPANY]", bio: "[Short bio]", lang: "en" },
    { id: "s2", name: "[SPEAKER B1]",      role: "[ROLE]",          bio: "[Short bio]", lang: "en" },
    { id: "s3", name: "[SPEAKER B2]",      role: "[ROLE]",          bio: "[Short bio]", lang: "sk" }
  ],
  sessions: [
    { id: "main",  title: "Main program",            start: "09:00", end: "11:00", room: "aurel",    speakers: ["s1"], tags: ["strategy", "ai", "keynote"],
      desc: "Opening keynote and main-stage program for all attendees. [ADD DESCRIPTION]" },
    { id: "b1",    title: "Breakout room session 1", start: "11:00", end: "12:00", room: "congress", speakers: ["s2"], tags: ["ai", "cloud"],
      access: "optional", capacity: 60,
      desc: "[BREAKOUT TOPIC 1] Optional signup — seats are limited." },
    { id: "b2",    title: "Breakout room session 2", start: "11:00", end: "12:00", room: "g031",     speakers: ["s3"], tags: ["security", "networks"],
      access: "optional", capacity: 30,
      desc: "[BREAKOUT TOPIC 2] Optional signup — seats are limited." },
    { id: "vip",   title: "Executive roundtable",    start: "13:00", end: "14:00", room: "congress", speakers: ["s2"], tags: ["strategy"],
      access: "invite",
      desc: "Invite-only roundtable with the keynote speaker. [ADD DESCRIPTION]" },
    { id: "lunch", title: "Lunch break",             start: "12:00", end: "13:00", room: "canteen",  speakers: [],     tags: ["networking", "food"],
      desc: "Lunch for everyone. Vegetarian & vegan options. Best moment for networking." }
  ],
  // Registration requirements (task 18): read by the signup flow. Invite-only
  // sessions need one of these shared codes (PoC mock — no personal invites).
  registration: { requireName: false, requireEmail: false, inviteOnlyCodes: ["TF-VIP-2027"] },
  announcements: [
    { at: "08:00", text: "Doors open at 8:30 — registration at the BCT1 info point." },
    { at: "10:45", text: "Breakouts start at 11:00. Session 1 → Congress Hall, Session 2 → G.0.31." },
    { at: "11:55", text: "Lunch is served in BCT2 Canteen Platz from 12:00." },
    { at: "13:00", text: "Thank you! Slides and photos are now available in your recap." }
  ],
  // Demo networking profiles (opt-in attendees)
  people: [
    { name: "Lena K.",   from: "Germany",  role: "Cloud architect",    tags: ["cloud", "ai"],          langs: ["de", "en"] },
    { name: "Marek P.",  from: "Slovakia", role: "Security lead",      tags: ["security", "networks"], langs: ["sk", "en"] },
    { name: "Ana R.",    from: "Portugal", role: "Product manager",    tags: ["strategy", "ai"],       langs: ["en"] },
    { name: "Tomáš V.",  from: "Czechia",  role: "Network engineer",   tags: ["networks", "cloud"],    langs: ["sk", "en"] },
    { name: "Priya S.",  from: "India",    role: "Data scientist",     tags: ["ai"],                   langs: ["en"] }
  ]
};
