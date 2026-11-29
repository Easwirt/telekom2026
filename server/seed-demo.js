// Demo-data refresh (task 27). Turns the merged stack into a coherent demo:
// re-imports public/event.js into the "tech-forward" event (users are global
// and survive), then seeds the demo cast and enough content that every page
// shows something real — tickets, signups, a clashing personal agenda, Q&A
// (approved + answered + pending), meetups, ratings, approved photos, a staff
// issue, staff duties, an FAQ + sponsors page and the demo replay.
//
// Dev only: refuses to run without the dev-login backdoor (docker-compose
// prod forces AUTH_DEV_LOGIN=0 — that, not NODE_ENV, is this stack's real
// dev/prod signal, because the Docker image ships NODE_ENV=production for
// everyone). Idempotent: the event re-import
// replaces children by cascade (meetups/ratings/… follow the event), and the
// per-table inserts below use ON CONFLICT DO NOTHING, so running it twice in
// a row converges to the same demo. Trigger paths:
//   - `npm run seed:demo`            (node server/seed-demo.js)
//   - server start with SEED_DEMO=1  (see server/index.js)
//   - automatically after a fresh, empty-DB seed (first `docker compose up`)
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { loadEventConfigFile, DEFAULT_SEED_SLUG } from './seed.js';
import { importEventConfig } from './services/eventConfig.js';
import { planTrip } from './services/trip-agent.js';
import { uploadDir } from './routes/maps.js';
import { seedMap3d } from './seed-map3d.js';
import { seedDemoReplay } from './seed-transcribe.js';
import { config } from './config.js';

const SEED_LOCK_ID = 270_270; // task 27 — advisory lock against start races

// The demo cast. Deterministic emails (per the task file); roles are
// enforced on refresh so a `npm run seed:demo` always yields one user per
// role for the smoke checks. The friends make networking/ratings/Q&A alive.
const CAST = [
  { email: 'admin@example.com', name: 'Ada Admin', role: 'admin' },
  { email: 'staff@example.com', name: 'Sam Staff', role: 'staff' },
  { email: 'speaker@example.com', name: 'Sofia Speaker', role: 'speaker' },
  { email: 'attendee@example.com', name: 'Andy Attendee', role: 'attendee' },
  { email: 'lena@example.com', name: 'Lena K.', role: 'attendee' },
  { email: 'marek@example.com', name: 'Marek P.', role: 'attendee' },
  { email: 'ana@example.com', name: 'Ana R.', role: 'attendee' },
  { email: 'tomas@example.com', name: 'Tomáš V.', role: 'attendee' },
  { email: 'priya@example.com', name: 'Priya S.', role: 'attendee' },
];

// Tracks for the agenda filters — deliberately NOT seeded: the import/export
// contract (task 02/13, asserted in events.test.js) keeps the event config
// equal to public/event.js, and getEventConfig rebuilds tracks from the
// tracks table, so adding demo tracks would leak into every export. The
// agenda filters fall back to session tags when no tracks exist.

function svgPhoto(lines, accent = '#E20074') {
  const text = lines
    .map((l, i) => `<text x="30" y="${120 + i * 40}" font-family="sans-serif" font-size="26" fill="#F3F3F7">${l}</text>`)
    .join('');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480">` +
    `<rect width="640" height="480" fill="#17171F"/>` +
    `<rect x="0" y="380" width="640" height="100" fill="${accent}" opacity="0.35"/>` +
    `<circle cx="540" cy="90" r="46" fill="${accent}"/>${text}</svg>`
  );
}

export async function refreshDemoData(pool, { slug = DEFAULT_SEED_SLUG } = {}) {
  if (process.env.AUTH_DEV_LOGIN !== '1') {
    return { seeded: false, reason: 'demo data is dev-only (AUTH_DEV_LOGIN != 1)' };
  }

  // 1) Re-import event.js into the existing slug (replace semantics). Users
  //    live outside events, so they are never touched.
  const eventConfig = loadEventConfigFile();
  const event = await importEventConfig(pool, eventConfig, { slug, status: 'published' });

  const client = await pool.connect();
  const seeded = { users: 0, registrations: 0, meetups: 0, ratings: 0, photos: 0, questions: 0, issues: 0, assignments: 0, pages: 0 };
  let attendeeId = null; // survives the transaction scope — used by step 13
  try {
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock($1)', [SEED_LOCK_ID]);

    // 2) Demo users, one per role + friends.
    const userIds = {};
    for (const person of CAST) {
      const { rows } = await client.query(
        `insert into users (email, name, role) values ($1, $2, $3)
         on conflict (email) do update set role = excluded.role, name = excluded.name
         returning id`,
        [person.email, person.name, person.role]
      );
      userIds[person.email] = rows[0].id;
      seeded.users++;
    }
    const admin = userIds['admin@example.com'];
    const staff = userIds['staff@example.com'];
    const speaker = userIds['speaker@example.com'];
    const attendee = userIds['attendee@example.com'];
    attendeeId = attendee;

    // 3) Tickets + entrance check-ins + optional-session signups.
    await client.query(
      `insert into checkpoints (event_id, name, kind) values ($1, 'Entrance', 'entrance')
       on conflict (event_id, name) do nothing`,
      [event.id]
    );
    const { rows: [entrance] } = await client.query(
      `select id from checkpoints where event_id = $1 and name = 'Entrance'`,
      [event.id]
    );
    for (const person of CAST) {
      const { rows } = await client.query(
        `insert into registrations (event_id, user_id, ticket_code)
         values ($1, $2, $3)
         on conflict (event_id, user_id) do nothing
         returning id`,
        [event.id, userIds[person.email], randomBytes(8).toString('base64url')]
      );
      const reg = rows[0]?.id;
      if (!reg) continue; // already had a ticket
      seeded.registrations++;
      if (['attendee@example.com', 'lena@example.com', 'marek@example.com', 'ana@example.com', 'tomas@example.com'].includes(person.email)) {
        await client.query(
          `insert into checkins (registration_id, checkpoint_id) values ($1, $2)
           on conflict do nothing`,
          [reg, entrance.id]
        );
      }
    }
    const signups = [
      ['b1', 'attendee@example.com', 'confirmed'],
      ['b1', 'lena@example.com', 'confirmed'],
      ['b1', 'ana@example.com', 'confirmed'],
      ['b2', 'marek@example.com', 'confirmed'],
      ['b2', 'tomas@example.com', 'waitlist'],
    ];
    for (const [sessionId, email, status] of signups) {
      await client.query(
        `insert into session_signups (event_id, session_id, user_id, status)
         values ($1, $2, $3, $4) on conflict do nothing`,
        [event.id, sessionId, userIds[email], status]
      );
    }

    // 4) Personal agenda for the demo attendee: the two clashing breakouts
    //    (Plan A / Plan B) + the keynote, with a private note.
    for (const [sessionId, plan, note] of [['main', 'A', ''], ['b1', 'A', 'Sit near the stage for the live demo'], ['b2', 'B', 'Fallback if b1 is full']]) {
      await client.query(
        `insert into agenda_items (user_id, event_id, session_id, plan, note)
         values ($1, $2, $3, $4, $5) on conflict (user_id, event_id, session_id) do update
           set plan = excluded.plan, note = excluded.note`,
        [attendee, event.id, sessionId, plan, note]
      );
    }

    // 4b) A live demo quiz (play.html) + a few #general chat messages so the
    //     engagement pages show real content.
    const { rows: [quiz] } = await client.query(
      `insert into quizzes (event_id, title, kind, state)
       values ($1, 'TECH FORWARD warm-up quiz', 'quiz', 'active')
       returning id`,
      [event.id]
    );
    const { rows: [question] } = await client.query(
      `insert into quiz_questions (quiz_id, "text", options, correct, position)
       values ($1, 'When do the breakout sessions start?', $2::jsonb, 1, 0)
       returning id`,
      [quiz.id, JSON.stringify(['11:00', '11:30', '12:00', '14:00'])]
    );
    await client.query(
      `update quizzes set current_question_id = $2, activated_at = now() where id = $1`,
      [quiz.id, question.id]
    );
    const messages = [
      ['general', 'admin@example.com', 'Welcome to TECH FORWARD! Wi-Fi is free in both buildings — say hi here.'],
      ['general', 'lena@example.com', 'Just arrived — the badge printer at BCT1 is quick.'],
      ['general', 'attendee@example.com', 'Anyone up for the AI & Cloud table at lunch?'],
    ];
    for (const [channel, email, text] of messages) {
      await client.query(
        `insert into messages (event_id, channel, user_id, "text") values ($1, $2, $3, $4)`,
        [event.id, channel, userIds[email], text]
      );
    }

    // 4c) Link the demo speaker account to the keynote speaker profile so
    //     /speaker.html has data (task 20 speaker links).
    await client.query(
      `insert into speaker_users (event_id, speaker_id, user_id)
       values ($1, 's1', $2) on conflict do nothing`,
      [event.id, speaker]
    );

    // 5) Meetups (networking page) with members.
    const meetups = [
      { title: 'AI & Cloud table', topic: 'ai', kind: 'interest', room_id: 'canteen', starts: '12:05', capacity: 8, members: ['lena@example.com', 'attendee@example.com', 'ana@example.com'] },
      { title: 'Security lunch table', topic: 'security', kind: 'lunch', room_id: 'canteen', starts: '12:10', capacity: 8, members: ['marek@example.com', 'tomas@example.com'] },
      { title: 'Photo walk after closing', topic: 'people', kind: 'networking', room_id: null, starts: '15:30', capacity: 20, members: ['priya@example.com', 'attendee@example.com'] },
    ];
    for (const m of meetups) {
      const { rows: [meetup] } = await client.query(
        `insert into meetups (event_id, title, topic, kind, room_id, starts, capacity, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         returning id`,
        [event.id, m.title, m.topic, m.kind, m.room_id, m.starts, m.capacity, admin]
      );
      seeded.meetups++;
      for (const email of m.members) {
        await client.query(
          `insert into meetup_members (meetup_id, user_id) values ($1, $2) on conflict do nothing`,
          [meetup.id, userIds[email]]
        );
      }
    }

    // 6) Session ratings with comments.
    const ratings = [
      ['main', 'attendee@example.com', 5, 'Strong opening — the roadmap slide was worth the trip.'],
      ['main', 'lena@example.com', 4, null],
      ['b1', 'lena@example.com', 4, 'Good use cases, wanted more architecture depth.'],
      ['b1', 'ana@example.com', 5, 'The live dashboard demo sold it.'],
      ['b2', 'marek@example.com', 4, null],
    ];
    for (const [sessionId, email, stars, comment] of ratings) {
      await client.query(
        `insert into ratings (event_id, session_id, user_id, stars, comment)
         values ($1, $2, $3, $4, $5) on conflict do nothing`,
        [event.id, sessionId, userIds[email], stars, comment]
      );
      seeded.ratings++;
    }

    // 7) Q&A: one upvoted, one answered (by the speaker persona), one pending
    //    for the moderation demo, one on the keynote.
    const questions = [
      ['b1', 'lena@example.com', 'Will the latency benchmarks be in the slides?', 'approved', null, null, 3],
      ['b1', 'marek@example.com', 'How does this compare to last year’s setup?', 'answered', 'Yes — see slide 12 of the deck.', speaker, 1],
      ['b2', 'tomas@example.com', 'Can you share the threat model afterwards?', 'pending', null, null, 0],
      ['main', 'ana@example.com', 'Where can we find the referenced study?', 'approved', null, null, 2],
    ];
    for (const [sessionId, email, text, status, answer, answeredBy, votes] of questions) {
      await client.query(
        `insert into questions (event_id, user_id, session_id, "text", status, answer, answered_by, votes)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [event.id, userIds[email], sessionId, text, status, answer, answeredBy, votes]
      );
      seeded.questions++;
    }

    // 8) Ops: one open issue for triage + one acknowledged, staff duties.
    await client.query(
      `insert into issues (event_id, user_id, kind, room_id, "text", status)
       values ($1, $2, 'tech', 'congress', 'Projector HDMI flickers at 4K — swapped cable, needs a tech look.', 'open')`,
      [event.id, attendee]
    );
    await client.query(
      `insert into issues (event_id, user_id, kind, room_id, "text", status, assigned_to)
       values ($1, $2, 'room', 'g031', 'Room G.0.31 running low on water carafes.', 'ack', $3)`,
      [event.id, userIds['ana@example.com'], staff]
    );
    seeded.issues = 2;
    await client.query(
      `insert into notifications (user_id, event_id, kind, title, body, link)
       values ($1, $2, 'ops', 'Issue assigned to you', 'Room G.0.31 running low on water carafes.', '/staff-portal.html')`,
      [staff, event.id]
    );
    const duties = [
      [staff, 'Registration desk BCT1', 'aurel', 'Open from 08:00 — badge printer is behind the counter.'],
      [staff, 'Info point — main entrance', null, 'Hand out the printed agenda to international guests.'],
      [admin, 'Floating support', null, 'Cover breaks at the registration desk.'],
    ];
    for (const [userId, title, roomId, notes] of duties) {
      await client.query(
        `insert into staff_assignments (event_id, user_id, title, room_id, notes)
         values ($1, $2, $3, $4, $5)`,
        [event.id, userId, title, roomId, notes]
      );
      seeded.assignments++;
    }

    // 9) Custom pages: FAQ + sponsors (public) and the staff instructions.
    const pages = [
      {
        slug: 'faq',
        title: 'FAQ — TECH FORWARD',
        staffOnly: false,
        blocks: [
          { type: 'heading', text: 'Good to know' },
          { type: 'list', items: ['Doors open 08:30, keynote starts 09:00 in BCT1 Aurel.', 'Wi-Fi is free in both buildings.', 'Lunch 12:00–13:00 in BCT2 Canteen Platz.', 'Lost something? Info point at the main entrance.'] },
          { type: 'faq', items: [
            { q: 'Where do I get my ticket?', a: 'Register on the Registration page — your QR ticket is shown right away and mailed to you.' },
            { q: 'Are the breakouts free?', a: 'Both breakouts are optional with limited seats — sign up early from the agenda.' },
            { q: 'Can I switch breakout?', a: 'Yes, as long as the other room has free seats. The room pulse on the map shows how full each room is.' },
            { q: 'Is the venue step-free?', a: 'Yes — use the elevator next to the stairs for the workshop level (the 3D map shows the step-free route).' },
          ] },
        ],
      },
      {
        slug: 'sponsors',
        title: 'Sponsors & exhibitors',
        staffOnly: false,
        blocks: [
          { type: 'heading', text: 'Our partners for 2027' },
          // Logos are inline data: URIs — the demo must not depend on the
          // network (the page builder's picsum placeholders do, on purpose).
          { type: 'sponsors', items: [
            { name: 'Deutsche Telekom', tier: 'Main partner', url: 'https://www.telekom.com', logo: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="%23E20074"/><text x="16" y="48" font-family="sans-serif" font-size="20" font-weight="700" fill="white">T · Telekom</text></svg>' },
            { name: 'BCT Forum', tier: 'Venue', url: 'https://www.bctforum.sk', logo: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="%2317171F"/><text x="16" y="48" font-family="sans-serif" font-size="20" font-weight="700" fill="white">BCT Forum</text></svg>' },
            { name: 'CloudWorks', tier: 'Gold', url: 'https://example.com', logo: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="%230084C7"/><text x="16" y="48" font-family="sans-serif" font-size="20" font-weight="700" fill="white">CloudWorks</text></svg>' },
            { name: 'SecureNet', tier: 'Gold', url: 'https://example.com', logo: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="%235B5B6B"/><text x="16" y="48" font-family="sans-serif" font-size="20" font-weight="700" fill="white">SecureNet</text></svg>' },
          ] },
          { type: 'text', text: 'Exhibitor booths are in the BCT2 foyer — open all day.' },
        ],
      },
      {
        slug: 'staff-instructions',
        title: 'Staff instructions — TECH FORWARD',
        staffOnly: true,
        blocks: [
          { type: 'heading', text: 'Operational basics' },
          { type: 'list', items: ['Shift handover 15 min before doors, at the info point.', 'Escalate medical/safety issues to the venue hotline first, then report here.', 'Scanner offline mode: keep scanning — it syncs when Wi-Fi returns.'] },
        ],
      },
    ];
    for (const p of pages) {
      await client.query(
        `insert into pages (event_id, slug, title, blocks, staff_only)
         values ($1, $2, $3, $4::jsonb, $5)
         on conflict (event_id, slug) do update
           set title = excluded.title, blocks = excluded.blocks, staff_only = excluded.staff_only`,
        [event.id, p.slug, p.title, JSON.stringify(p.blocks), p.staffOnly]
      );
      seeded.pages++;
    }

    // 10) Approved demo photos — generated SVG placeholders (clearly demo
    //     content) written into the uploads volume the gallery serves from.
    const dir = uploadDir();
    await mkdir(dir, { recursive: true });
    const photos = [
      ['evvy-demo-keynote.svg', 'Keynote, full house in BCT1 Aurel', ['KEYNOTE', 'BCT1 Aurel · 09:00']],
      ['evvy-demo-breakout.svg', 'Breakout 1 — live dashboard demo', ['BREAKOUT 1', 'Congress Hall · 11:00']],
      ['evvy-demo-lunch.svg', 'Networking lunch in BCT2', ['LUNCH', 'Canteen Platz · 12:00']],
      ['evvy-demo-crew.svg', 'The crew at the info point', ['INFO POINT', 'Main entrance']],
    ];
    for (const [file, caption, lines] of photos) {
      await writeFile(join(dir, file), svgPhoto(lines), 'utf8');
      await client.query(
        `insert into photos (event_id, user_id, file_path, caption, status)
         values ($1, $2, $3, $4, 'approved')`,
        [event.id, attendee, join(dir, file), caption]
      );
      seeded.photos++;
    }

    // 11) The optional-workshop story is covered by b1/b2 from event.js
    //     (access: optional + capacity) — nothing extra to seed here.

    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    client.release();
    throw err;
  }
  client.release();

  // 12) 3D demo floors + the demo replay (both idempotent, own guards).
  const m3 = await seedMap3d(pool, { slug });
  const replay = await seedDemoReplay(pool, { slug });

  // 13) A saved trip for the demo attendee (task 29), generated by the same
  //     agent the app uses — LLM-backed when configured, deterministic
  //     fallback otherwise — so trip.html opens with a rendered plan.
  let trip = false;
  const tripInput = { origin: 'Vienna', arrival: 'same_day', mode: 'train', departAfter: null, lang: 'en' };
  try {
    const { plan } = await planTrip({
      pool,
      user: { id: attendeeId, email: 'attendee@example.com', lang: 'en', role: 'attendee' },
      event,
      input: tripInput,
    });
    await pool.query(
      `insert into trips (event_id, user_id, input, plan) values ($1, $2, $3, $4)`,
      [event.id, attendeeId, JSON.stringify(tripInput), JSON.stringify(plan)]
    );
    trip = true;
  } catch (err) {
    console.error('[evvy] demo trip seed failed:', err.message);
  }

  return { seeded: true, event, counts: seeded, map3d: m3.seeded, replay: replay.seeded, trip };
}

// CLI entry: `npm run seed:demo` (DATABASE_URL must point at the db — in
// Docker: `docker compose exec app npm run seed:demo`).
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { createPool } = await import('./db.js');
  const pool = createPool(config.databaseUrl);
  try {
    const result = await refreshDemoData(pool);
    console.log(
      `[evvy] demo refresh: ${result.seeded ? 'done' : result.reason}` +
      (result.counts ? ` (users ${result.counts.users}, photos ${result.counts.photos}, replay ${result.replay ? '✓' : 'kept'}, trip ${result.trip ? '✓' : '—'})` : '')
    );
  } catch (err) {
    console.error('[evvy] demo refresh failed:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
