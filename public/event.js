window.EVENT_CONFIG = {
// =====================================================================
// EVENT CONFIG — the ONLY file an organiser edits for a new event.
// (Also editable live in the app: Organizer mode → Config editor.)
//
// Demo event: "Tech Forward 2027 — Bratislava", a fictional one-day tech
// conference. Two buildings (BCT1 forum + BCT2 campus side), several
// floors, 4 tracks, ~20 sessions from 08:30 registration to 20:00
// evening networking. All people, companies and brands are fictional.
//
// IDs other parts of the stack rely on (do not rename casually):
//   sessions: main, b1 (demo replay), b2, vip, lunch
//   rooms:    aurel, congress, g031, foyer, w101, w102, canteen, lounge, expo
//   speakers: s1 (linked to the demo speaker account), s2, s3
//   tracks:   ai, cloud, product, security
// =====================================================================
  event: {
    name: "Tech Forward 2027 — Bratislava",
    tagline: "Beyond the agenda",
    date: "2027-05-12",
    dateLabel: "12 May 2027",
    venue: { name: "BCT Forum", address: "Prievozska 4, 821 09 Bratislava, Slovakia", lat: 48.1447, lon: 17.1402 },
    attendees: 220,
    accent: "#E20074",
    wifi: { ssid: "TF2027-Guest", password: "forward27" },
    helpdesk: "+421 2 3301 2299",
    languages: ["en", "sk", "de"],
    organizer: "Tech Forward Collective (fictional demo organizer)",
    hours: "Doors 08:30 · Program 09:00–18:00 · Networking until 20:00"
  },

  // Tracks power the agenda filters. Every session can carry one track id.
  tracks: [
    { id: "ai",       name: "AI & Data",        color: "#E20074" },
    { id: "cloud",    name: "Cloud & Infra",    color: "#0084C7" },
    { id: "product",  name: "Product & Design", color: "#7A5AF8" },
    { id: "security", name: "Security & Trust", color: "#0E9F6E" }
  ],

  rooms: [
    // x,y,w,h = position on the venue map (0–100 grid). Two buildings:
    // BCT1 (forum, ground + level 1) and BCT2 (campus side, Platz level).
    { id: "aurel",    name: "Aurel Main Hall",           building: "BCT1", floor: "Ground",  capacity: 220, x: 6,  y: 10, w: 44, h: 34 },
    { id: "congress", name: "Congress Hall",             building: "BCT1", floor: "Ground",  capacity: 120, x: 56, y: 10, w: 38, h: 22 },
    { id: "g031",     name: "G.0.31 Meeting Room",       building: "BCT1", floor: "Ground",  capacity: 36,  x: 56, y: 36, w: 20, h: 14 },
    { id: "foyer",    name: "BCT1 Foyer & Registration", building: "BCT1", floor: "Ground",  capacity: 200, x: 6,  y: 46, w: 44, h: 8 },
    { id: "w101",     name: "Workshop W.1.01",           building: "BCT1", floor: "Level 1", capacity: 40,  x: 6,  y: 10, w: 42, h: 30 },
    { id: "w102",     name: "Workshop W.1.02",           building: "BCT1", floor: "Level 1", capacity: 40,  x: 54, y: 10, w: 40, h: 30 },
    { id: "canteen",  name: "BCT2 Canteen Platz",        building: "BCT2", floor: "Platz",   capacity: 250, x: 6,  y: 62, w: 40, h: 26 },
    { id: "lounge",   name: "Skyline Lounge",            building: "BCT2", floor: "Platz",   capacity: 80,  x: 50, y: 62, w: 20, h: 26 },
    { id: "expo",     name: "Expo & Partner Booths",     building: "BCT2", floor: "Platz",   capacity: 150, x: 74, y: 62, w: 20, h: 26 }
  ],
  entrance: { x: 50, y: 52, label: "Main entrance / Info point" },

  // 12 fictional speakers. lang = the language they present in.
  speakers: [
    { id: "s1",  name: "Sofia Marchetti",  role: "VP Platform Engineering, Nordwind Mobility", lang: "en",
      bio: "Sofia leads the platform group at Nordwind Mobility, where 400 engineers ship a shared runtime for booking, pricing and fleet data. She spent the last two years moving their recommendation stack from a central monolith to small domain-owned services, and writes the widely shared 'Platform Notes' newsletter about what actually worked. Her keynote distils that journey: fewer big-bang launches, more boring, measurable increments." },
    { id: "s2",  name: "Jonas Weber",      role: "Staff Engineer, Helio Systems", lang: "en",
      bio: "Jonas builds agent tooling at Helio Systems, a Munich-based automation vendor. He has shipped three generations of LLM-backed workflow bots to conservative enterprise customers and keeps a public post-mortem list of every way they failed. His workshop is a live build: you leave with a small agent that survives contact with real users." },
    { id: "s3",  name: "Martina Hrušková", role: "Principal Security Engineer, Vistula Bank", lang: "sk",
      bio: "Martina hardens the payment infrastructure of Vistula Bank by day and mentors the Slovak OWASP chapter by night. She moved the bank's 180 services to a zero-trust mesh without a single planned outage and speaks plainly about the politics that made it possible. Her talks are famously hands-on: expect packet traces, not hype." },
    { id: "s4",  name: "Ravi Chandran",    role: "Head of AI Governance, Meridian Insurance", lang: "en",
      bio: "Ravi set up the AI governance office at Meridian Insurance after a decade in model risk. His team reviews every model that touches customers — 60 approved, 40 sent back — and publishes the checklist they use. He moderates the regulation panel with a practitioner's patience for paperwork and a sceptic's nose for theatre." },
    { id: "s5",  name: "Lena Vogel",       role: "Research Lead, KI-Labor Dresden", lang: "de",
      bio: "Lena runs applied research at KI-Labor Dresden, where her team squeezes production-grade models onto factory-floor hardware. Her group's 3-billion-parameter assistant runs fully offline in a repair van's tablet, and she brings it to the stage. She cares about one question: which parts of the AI boom actually survive contact with intermittent Wi-Fi and a 40-watt power budget." },
    { id: "s6",  name: "Tomáš Bárta",      role: "AI Enablement Lead, Craftline", lang: "en",
      bio: "Tomáš introduced LLM assistants to 1,200 support agents at Craftline, a commerce platform, and measured everything: resolution time, escalation rate, and how often agents quietly switched the tool off. His prompt-pattern catalogue grew out of that rollout and is used by three other companies. He teaches it as patterns, not magic strings." },
    { id: "s7",  name: "Jakob Steiner",    role: "Cloud Architect, Alpenwerk IT", lang: "de",
      bio: "Jakob has moved two industrial groups to the cloud and, more interestingly, moved one partly back. At Alpenwerk IT he runs a 3,000-workload estate where every team pays its own bill and sees its own forecast. He talks about FinOps without dashboards-for-the-sake-of-dashboards: what to measure, what to ignore, and how to win the argument with a CFO." },
    { id: "s8",  name: "Ingrid Salmi",     role: "Chief Product Officer, Loopline", lang: "en",
      bio: "Ingrid runs product at Loopline, a workflow tool used by half of the Nordic public sector. She is known for killing her own roadmap live at customer events and re-planning it from support tickets. At Tech Forward she hosts the executive roundtable and closes the day with the community awards." },
    { id: "s9",  name: "Zoe Blackwell",    role: "Design Director, Fieldnote Studio", lang: "en",
      bio: "Zoe's studio designs field tools for people who work away from desks: warehouse pickers, paramedics, rail inspectors. Her team prototypes on paper, tests in car parks, and only then opens a design file. Her session is a worked example of designing for gloved hands, bright sun and two-minute attention windows." },
    { id: "s10", name: "Marek Šimko",      role: "Red Team Lead, Bluetower Security", lang: "sk",
      bio: "Marek leads the offensive team at Bluetower Security and has broken into the same Bratislava office tower three times — twice invited. His live red-team session attacks a fictional bank built for this talk, narrating every step and every shortcut the defenders could have closed. No real institutions are targeted; the whole environment is a sandbox." },
    { id: "s11", name: "Nadia Rahman",     role: "Data Platform Lead, Cartwheel Logistics", lang: "en",
      bio: "Nadia keeps the data platform at Cartwheel Logistics honest across 14 acquired companies with 14 incompatible definitions of 'shipment'. She introduced data contracts two years ago: producers declare schemas, breakage is caught in CI, and the analytics team sleeps at month-end. She speaks about the organisational part of the work as much as the technical one." },
    { id: "s12", name: "Elena Petreska",   role: "Principal Designer, Loopline", lang: "en",
      bio: "Elena has shipped design systems for three product companies and now maintains the one at Loopline, used daily by 90 engineers who rarely open Figma. She pairs the workshop with Zoe Blackwell to show how a paper prototype becomes a production component without losing its intent. Bring a pen; laptops come later." }
  ],

  // ~20 sessions: 08:30 registration → 18:00 closing → 20:00 networking.
  // access: 'open' | 'optional' (signup, capacity, waitlist) | 'invite'.
  sessions: [
    { id: "reg",     title: "Registration & welcome coffee",                    start: "08:30", end: "09:00", room: "foyer",    speakers: [],            tags: ["checkin", "networking"],
      desc: "Beat the queue: pick up your badge in the BCT1 foyer, scan your ticket QR at the entrance checkpoint and grab a coffee. Staff at the info point answer questions in English, Slovak and German — or just ask the Evvy assistant on your phone." },
    { id: "main",    title: "Opening keynote: intelligence, everywhere",        start: "09:00", end: "10:15", room: "aurel",    speakers: ["s1"],        tags: ["keynote", "ai", "strategy"], track: "ai",
      desc: "Sofia Marchetti opens Tech Forward with the story of Nordwind Mobility's platform rebuild: how 400 engineers stopped shipping big-bang releases, what their recommendation stack looks like after two years of small, measurable increments, and the three numbers she watches weekly. Expect a live architecture walkthrough, honest failure stories and a roadmap you can steal." },
    { id: "coffee1", title: "Coffee break — meet the partners",                 start: "10:15", end: "11:00", room: "expo",     speakers: [],            tags: ["break", "networking"],
      desc: "Coffee and pastries in the Expo area of BCT2. All partner booths are staffed — good moment for the Cloud & Infra and Security corners. The photo wall by the entrance collects the morning's best shots; add yours from the recap page." },
    { id: "b1",      title: "Hands-on: AI agents that don't break",             start: "11:00", end: "12:00", room: "congress", speakers: ["s2"],        tags: ["ai", "workshop"], track: "ai",
      access: "optional", capacity: 12,
      desc: "A compact, hands-on build: ship a small agent that answers real support questions without inventing facts. Jonas Weber brings the failure catalogue from three enterprise rollouts — hallucinated IDs, infinite retries, the works — and pairs each with the guardrail that fixed it. Bring a laptop; seats are strictly limited and the waitlist moves fast." },
    { id: "b2",      title: "Zero-trust networks in production",                start: "11:00", end: "12:00", room: "g031",     speakers: ["s3"],        tags: ["security", "networks"], track: "security",
      access: "optional", capacity: 30,
      desc: "Martina Hrušková moved 180 banking services to a zero-trust mesh without a planned outage. This session walks the actual migration: the identity fabric, the traffic policy that saved the rollout, and the rollback drill that saved her credibility. For platform and security engineers who need the path, not the poster." },
    { id: "w1",      title: "Workshop: prompt patterns for support teams",      start: "11:00", end: "12:30", room: "w101",     speakers: ["s6"],        tags: ["ai", "workshop"], track: "ai",
      access: "optional", capacity: 24,
      desc: "Tomáš Bárta teaches the prompt patterns that survived a rollout to 1,200 support agents: grounding snippets, explicit refusal lines, escalation triggers and the 'quietly switched off' test. You will draft, attack and fix three prompts against a live sandbox. Level: no ML background needed." },
    { id: "cloud1",  title: "Cloud-Kosten verstehen — FinOps ohne Dashboard-Theater", start: "11:00", end: "12:00", room: "w102", speakers: ["s7"],      tags: ["cloud", "finops"], track: "cloud",
      desc: "Jakob Steiner erklärt an einem 3.000-Workload-Estate, welche Kostenkurven wirklich zählen: unit economics statt Tag-Clouds, Forecast statt Nachbetrachtung, und wie man einen CFO mit drei Zahlen überzeugt. Deutschsprachige Session — Folien und Live-Demo auf Deutsch, Fragen in EN/SK/DE willkommen." },
    { id: "lunch",   title: "Networking lunch — BCT2 Platz",                    start: "12:00", end: "13:00", room: "canteen",  speakers: [],            tags: ["food", "networking"],
      desc: "Lunch on the BCT2 Platz: Slovak classics, vegetarian and vegan counters, and labelled interest tables — AI & Cloud, Security, Product. Join a table from the Networking page or start your own. Quiet corner available in the Skyline Lounge." },
    { id: "vip",     title: "Executive roundtable: the 2027 platform roadmap",  start: "13:00", end: "14:00", room: "congress", speakers: ["s2", "s8"],  tags: ["strategy", "leadership"],
      access: "invite",
      desc: "Invite-only roundtable for engineering and product leads: Ingrid Salmi re-plans a public roadmap live, with Jonas Weber as the skeptical builder in the room. Chatham House rule — what is said here shapes the closing keynote. Your personal invite code from the ticket email is your entry pass." },
    { id: "prod1",   title: "Designing for the in-between moments",             start: "13:00", end: "14:00", room: "w101",     speakers: ["s9"],        tags: ["product", "design"], track: "product",
      desc: "Zoe Blackwell's studio designs for gloved hands, bright sun and two-minute attention windows. This is a worked example: a rail inspector's tool from paper sketch to sunlit pilot, with the dead ends left in. You will leave with a checklist for auditing any interface against the in-between moments it lives in." },
    { id: "sec1",    title: "Live red team: breaking the (fictional) bank",     start: "13:00", end: "14:00", room: "g031",     speakers: ["s10"],       tags: ["security", "live-demo"], track: "security",
      access: "optional", capacity: 36,
      desc: "Marek Šimko attacks a fictional bank built for this talk — fake money, real vulnerabilities. Watch the full chain live: phishing lures, lateral movement, the payday transfer that should never have worked. Every step comes with the control that would have stopped it. The environment is a closed sandbox; nothing real is targeted." },
    { id: "ai2",     title: "Small models, big wins: on-device AI",             start: "14:00", end: "15:00", room: "aurel",    speakers: ["s5"],        tags: ["ai", "edge"], track: "ai",
      desc: "Lena Vogel's assistant runs fully offline on a repair-van tablet: 3 billion parameters, 40 watts, no cloud fallback. She shows the live system, then the decisions behind it — quantisation trade-offs, what stayed server-side and why, and the benchmark that convinced the sceptics. Ends with a demo at 4G-less basement conditions, on purpose." },
    { id: "cloud2",  title: "Workshop: Kubernetes without the fear",            start: "14:00", end: "15:30", room: "w102",     speakers: ["s7"],        tags: ["cloud", "workshop"], track: "cloud",
      access: "optional", capacity: 20,
      desc: "A hands-on cluster clinic: Jakob Steiner walks a small team through deploying, breaking and repairing a service while the budget meter runs. You practise the three escalations every on-call engineer fears — OOM loops, stuck rollouts, noisy neighbours — in a safe sandbox. Basic kubectl familiarity assumed; laptops required." },
    { id: "help1",   title: "AI office hours — bring your own data",            start: "14:15", end: "15:15", room: "g031",     speakers: ["s4"],        tags: ["ai", "clinic"], track: "ai",
      access: "optional", capacity: 30,
      desc: "Open clinic with Ravi Chandran: bring one real AI use case from your organisation and workshop it against the governance checklist — data residency, fallback behaviour, audit trail. Two slots get a live review on the projector; everyone leaves with the annotated checklist. No slides, no pitch." },
    { id: "coffee2", title: "Afternoon coffee & booth crawl",                   start: "15:00", end: "15:30", room: "foyer",    speakers: [],            tags: ["break", "networking"],
      desc: "Second coffee in the BCT1 foyer. Partner booths in BCT2 stay open until 17:00 — last chance for the stamp card prize draw at 16:45. The staffed info point can adjust your personal agenda for the final block." },
    { id: "panel2",  title: "Panel: the EU AI Act, one year in",                start: "15:30", end: "16:30", room: "aurel",    speakers: ["s4", "s8", "s11"], tags: ["panel", "ai", "security"], track: "ai",
      desc: "One year of the EU AI Act as seen from an insurer's governance office, a scale-up product org and a logistics data platform. Ravi Chandran moderates the disagreements that matter: who owns model documentation, what 'adequate fallback' means in practice, and where compliance effort is genuinely wasted. Audience questions come through Evvy Q&A — top-voted first." },
    { id: "prod2",   title: "Workshop: from paper prototype to production",     start: "15:30", end: "17:00", room: "w101",     speakers: ["s9", "s12"], tags: ["product", "workshop"], track: "product",
      access: "optional", capacity: 24,
      desc: "Zoe Blackwell and Elena Petreska run the full arc in 90 minutes: paper prototype, car-park usability test in pairs, then turning the surviving flow into a production component spec. Materials provided; bring a pen. You keep the testing script — it is the real deliverable." },
    { id: "data1",   title: "Data contracts that scale",                        start: "15:30", end: "16:30", room: "w102",     speakers: ["s11"],       tags: ["cloud", "data"], track: "cloud",
      desc: "Nadia Rahman merged 14 acquired companies onto one data platform without a single 'whose numbers are right?' meeting in the last two quarters. The mechanism: producer-owned data contracts with CI-level breakage detection. This session shows the contract format, the migration order that avoided a big bang, and the three clauses she got wrong first." },
    { id: "sk1",     title: "Bezpečné API v praxi (SK)",                        start: "16:30", end: "17:00", room: "g031",     speakers: ["s3"],        tags: ["security", "api"], track: "security",
      desc: "Rýchla, praktická prednáška o tom, ako Martina Hrušková uzavrela 180 bankových API za šesť mesiacov: autentizácia medzi službami, limity, ktoré naozaj zaberali útoky, a tri najčastejšie chyby v slovenských fintechoch. Slovenská verzia prednášky — otázky možno klásť aj po anglicky či nemecky." },
    { id: "closing", title: "Closing keynote & community awards",               start: "17:00", end: "18:00", room: "aurel",    speakers: ["s1", "s8"],  tags: ["keynote", "closing"],
      desc: "Ingrid Salmi closes the day the Loopline way: the roadmap she killed at lunch, re-planned live from what the rooms actually said. Sofia Marchetti announces the community awards — best lightning answer, best demo, best failure story — voted in the app during the afternoon. Slides and the photo gallery unlock in your recap right after." },
    { id: "evening", title: "Evening networking — Skyline Lounge",              start: "18:00", end: "20:00", room: "lounge",   speakers: [],            tags: ["networking", "food"],
      desc: "The day ends upstairs in the Skyline Lounge: rooftop terrace, street food, and a no-laptops rule. Interest corners for AI & Data, Cloud and Product form at 18:15; the DE-Spisstisch meets at the long table. The last shuttle to the main station leaves at 20:15 — check the assistant for your route." }
  ],

  // Registration requirements (task 18): read by the signup flow. Invite-only
  // sessions need one of these shared codes (PoC mock — no personal invites).
  registration: { requireName: true, requireEmail: true, inviteOnlyCodes: ["TF-VIP-2027"] },

  announcements: [
    { at: "08:00", text: "Doors open at 08:30. Registration and badge pick-up in the BCT1 foyer — have your ticket QR ready." },
    { at: "08:55", text: "Keynote starts in 5 minutes in Aurel Main Hall (BCT1, ground floor). Seats for 220 — no reserved rows." },
    { at: "10:20", text: "Coffee is served in the Expo (BCT2 Platz). Partner booths are open — stamp cards at the info point." },
    { at: "10:50", text: "Breakouts start at 11:00: AI agents → Congress Hall, Zero-trust → G.0.31, Prompt workshop → W.1.01 (Level 1), FinOps (DE) → W.1.02. The map shows the step-free route to Level 1." },
    { at: "11:10", text: "The hands-on agent workshop (Congress Hall) is now full — late signups land on the waitlist and get a notification when a seat opens." },
    { at: "11:50", text: "Lunch from 12:00 on the BCT2 Platz. Interest tables are listed under Networking — the AI & Cloud table is already at 6 people." },
    { at: "12:50", text: "Executive roundtable guests: your invite code from the ticket email gets you into Congress Hall at 13:00." },
    { at: "14:05", text: "Photos from the keynote are in the gallery — open your recap and add yours. Staff approve gallery uploads hourly." },
    { at: "15:45", text: "Panel start delayed to 15:35 — extra 5 minutes for coffee. Top-voted audience questions go first; upvote in the live session view." },
    { at: "16:45", text: "Prize draw for completed stamp cards at 16:50 in the Expo. Closing keynote at 17:00 in Aurel Main Hall." },
    { at: "18:05", text: "Evening networking in the Skyline Lounge until 20:00. Last shuttle to the main station: 20:15 from the main entrance." }
  ],

  // Demo networking profiles (opt-in attendees). Fictional people.
  people: [
    { name: "Lena K.",   from: "Germany",   role: "Cloud architect",     tags: ["cloud", "ai"],               langs: ["de", "en"] },
    { name: "Marek P.",  from: "Slovakia",  role: "Security lead",       tags: ["security", "networks"],      langs: ["sk", "en"] },
    { name: "Ana R.",    from: "Portugal",  role: "Product manager",     tags: ["strategy", "ai"],            langs: ["en"] },
    { name: "Tomáš V.",  from: "Czechia",   role: "Network engineer",    tags: ["networks", "cloud"],         langs: ["sk", "en"] },
    { name: "Priya S.",  from: "India",     role: "Data scientist",      tags: ["ai", "data"],                langs: ["en"] },
    { name: "Jonas B.",  from: "Austria",   role: "Platform engineer",   tags: ["cloud", "devops"],           langs: ["de", "en"] },
    { name: "Sofia N.",  from: "Slovakia",  role: "ML engineer",         tags: ["ai", "data"],                langs: ["sk", "en"] },
    { name: "Pedro A.",  from: "Portugal",  role: "Engineering manager", tags: ["strategy", "cloud"],         langs: ["en"] },
    { name: "Klára H.",  from: "Czechia",   role: "UX designer",         tags: ["product", "design"],         langs: ["cs", "en", "sk"] },
    { name: "Stefan M.", from: "Germany",   role: "CTO",                 tags: ["strategy", "cloud"],         langs: ["de", "en"] },
    { name: "Aisha K.",  from: "UK",        role: "Security analyst",    tags: ["security", "ai"],            langs: ["en"] },
    { name: "Nina T.",   from: "Slovakia",  role: "Data engineer",       tags: ["data", "cloud"],             langs: ["sk", "en"] }
  ]
};
