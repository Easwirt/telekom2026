// Demo-data refresh (tasks 27 + 32). Turns the merged stack into a coherent
// demo: re-imports public/event.js into the "tech-forward" event (users are
// global and survive), then seeds the demo cast and enough content that every
// page shows something real — tickets, partial check-ins, a FULL workshop
// with a waitlist, Q&A (pending/approved/answered), a live quiz + a live poll
// with answers, #general + session + staff chat, meetups, ratings, survey
// answers, approved (+queued) photos, speaker materials, staff duties,
// targeted announcements/notifications, FAQ/sponsors/venue pages, AI usage
// rows and the demo replay.
//
// Dev only: refuses to run without the dev-login backdoor (docker-compose
// prod forces AUTH_DEV_LOGIN=0 — that, not NODE_ENV, is this stack's real
// dev/prod signal, because the Docker image ships NODE_ENV=production for
// everyone). Idempotent: the event re-import replaces children by cascade
// (meetups/ratings/… follow the event), demo-cast AI usage rows are deleted
// first, and the per-table inserts below use ON CONFLICT where a key exists,
// so running it twice in a row converges to the same demo. Trigger paths:
//   - `npm run seed:demo` / `npm run demo:reset`   (node server/seed-demo.js)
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

// The demo cast (tasks 27 + 32): one admin, two staff, three speakers and a
// crowd of fifteen attendees. Deterministic emails; roles are enforced on
// refresh so a `npm run seed:demo` always yields one account per role for the
// smoke checks. The friends make networking/ratings/Q&A/polls alive; the
// three speakers below get linked to the config speaker profiles s1/s2/s3.
const CAST = [
  { email: 'admin@example.com', name: 'Ada Admin', role: 'admin', lang: 'en' },
  { email: 'staff@example.com', name: 'Sam Staff', role: 'staff', lang: 'en' },
  { email: 'staff2@example.com', name: 'Nora Staff', role: 'staff', lang: 'sk' },
  { email: 'speaker@example.com', name: 'Sofia Speaker', role: 'speaker', lang: 'en' },
  { email: 'speaker2@example.com', name: 'Jonas Speaker', role: 'speaker', lang: 'de' },
  { email: 'speaker3@example.com', name: 'Martina Speaker', role: 'speaker', lang: 'sk' },
  { email: 'attendee@example.com', name: 'Andy Attendee', role: 'attendee', lang: 'en' },
  { email: 'lena@example.com', name: 'Lena K.', role: 'attendee', lang: 'de' },
  { email: 'marek@example.com', name: 'Marek P.', role: 'attendee', lang: 'sk' },
  { email: 'ana@example.com', name: 'Ana R.', role: 'attendee', lang: 'en' },
  { email: 'tomas@example.com', name: 'Tomáš V.', role: 'attendee', lang: 'sk' },
  { email: 'priya@example.com', name: 'Priya S.', role: 'attendee', lang: 'en' },
  { email: 'jonas@example.com', name: 'Jonas B.', role: 'attendee', lang: 'de' },
  { email: 'sofi@example.com', name: 'Sofia N.', role: 'attendee', lang: 'sk' },
  { email: 'pedro@example.com', name: 'Pedro A.', role: 'attendee', lang: 'en' },
  { email: 'klara@example.com', name: 'Klára H.', role: 'attendee', lang: 'cs' },
  { email: 'stefan@example.com', name: 'Stefan M.', role: 'attendee', lang: 'de' },
  { email: 'aisha@example.com', name: 'Aisha K.', role: 'attendee', lang: 'en' },
  { email: 'nina@example.com', name: 'Nina T.', role: 'attendee', lang: 'sk' },
  { email: 'peter@example.com', name: 'Peter D.', role: 'attendee', lang: 'sk' },
  { email: 'julia@example.com', name: 'Julia W.', role: 'attendee', lang: 'de' },
];

// Demo speaker accounts → config speaker profiles (see event.js ids).
const SPEAKER_LINKS = [
  ['s1', 'speaker@example.com'],
  ['s2', 'speaker2@example.com'],
  ['s3', 'speaker3@example.com'],
];

// Tracks for the agenda filters — deliberately NOT seeded as rows: the
// import/export contract (task 02/13, asserted in events.test.js) keeps the
// event config equal to public/event.js, and getEventConfig rebuilds tracks
// from the tracks table. The demo event itself now carries `tracks` in
// event.js, so the filters come from the config import.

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

// Fictional partner wordmarks (inline SVG data URIs — the demo must not
// depend on the network, and no real company names/logos may appear).
function sponsorLogo(text, fill) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" rx="10" fill="${fill}"/><text x="16" y="48" font-family="sans-serif" font-size="19" font-weight="700" fill="white">${text}</text></svg>`;
  return `data:image/svg+xml;utf8,${svg.replace(/#/g, '%23').replace(/"/g, "'")}`;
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
  const seeded = {
    users: 0, registrations: 0, checkins: 0, signups: 0, agenda: 0, quizzes: 0,
    messages: 0, questions: 0, meetups: 0, ratings: 0, surveys: 0, photos: 0,
    materials: 0, issues: 0, assignments: 0, announcements: 0, notifications: 0,
    aiRows: 0, pages: 0,
  };
  let attendeeId = null; // survives the transaction scope — used by the trip step
  try {
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock($1)', [SEED_LOCK_ID]);

    // 2) Demo users, one per role + friends (roles re-asserted every run).
    const userIds = {};
    for (const person of CAST) {
      const { rows } = await client.query(
        `insert into users (email, name, role, lang) values ($1, $2, $3, $4)
         on conflict (email) do update set role = excluded.role, name = excluded.name, lang = excluded.lang
         returning id`,
        [person.email, person.name, person.role, person.lang]
      );
      userIds[person.email] = rows[0].id;
      seeded.users++;
    }
    const admin = userIds['admin@example.com'];
    const staff = userIds['staff@example.com'];
    const staff2 = userIds['staff2@example.com'];
    const speaker = userIds['speaker@example.com'];
    const speaker2 = userIds['speaker2@example.com'];
    const speaker3 = userIds['speaker3@example.com'];
    const attendee = userIds['attendee@example.com'];
    attendeeId = attendee;

    // 2b) AI usage is metered per user and survives event re-imports
    //     (event_id is ON DELETE SET NULL) — clear the cast's demo rows so
    //     repeated runs converge, then seed a plausible usage history.
    await client.query(
      `delete from ai_usage where user_id = any($1)`,
      [Object.values(userIds)]
    );

    // 3) Tickets + entrance check-ins + optional-session signups.
    await client.query(
      `insert into checkpoints (event_id, name, kind, capacity) values ($1, 'Entrance', 'entrance', 220)
       on conflict (event_id, name) do update set capacity = excluded.capacity`,
      [event.id]
    );
    await client.query(
      `insert into checkpoints (event_id, name, kind, capacity) values ($1::uuid, 'Lunch — BCT2 Platz', 'custom', 250),
         ($1::uuid, 'Workshop floor W.1', 'custom', 80)
       on conflict (event_id, name) do update set capacity = excluded.capacity`,
      [event.id]
    );
    const { rows: checkpoints } = await client.query(
      `select id, name from checkpoints where event_id = $1`,
      [event.id]
    );
    const checkpointByName = new Map(checkpoints.map((c) => [c.name, c.id]));

    // Everyone has a ticket; the first ten attendees plus the crew are
    // already on site (staff.html can still check in the rest — aisha, nina,
    // peter, julia stay registered-but-not-checked-in for the scan demo).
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
      if (['attendee@example.com', 'lena@example.com', 'marek@example.com', 'ana@example.com', 'tomas@example.com',
        'priya@example.com', 'jonas@example.com', 'sofi@example.com', 'pedro@example.com', 'klara@example.com',
        'stefan@example.com', 'admin@example.com', 'staff@example.com', 'staff2@example.com',
        'speaker@example.com', 'speaker2@example.com'].includes(person.email)) {
        await client.query(
          `insert into checkins (registration_id, checkpoint_id) values ($1, $2)
           on conflict do nothing`,
          [reg, checkpointByName.get('Entrance')]
        );
        seeded.checkins++;
      }
    }
    // Lunch + workshop checkpoint counts for the staff capacity monitor.
    for (const email of ['attendee@example.com', 'lena@example.com', 'marek@example.com', 'ana@example.com', 'tomas@example.com', 'jonas@example.com']) {
      await client.query(
        `insert into checkins (registration_id, checkpoint_id)
         select r.id, $3 from registrations r
         where r.event_id = $1 and r.user_id = $2
         on conflict do nothing`,
        [event.id, userIds[email], checkpointByName.get('Lunch — BCT2 Platz')]
      );
      seeded.checkins++;
    }
    for (const email of ['klara@example.com', 'pedro@example.com', 'priya@example.com', 'sofi@example.com']) {
      await client.query(
        `insert into checkins (registration_id, checkpoint_id)
         select r.id, $3 from registrations r
         where r.event_id = $1 and r.user_id = $2
         on conflict do nothing`,
        [event.id, userIds[email], checkpointByName.get('Workshop floor W.1')]
      );
      seeded.checkins++;
    }

    // Session signups: b1 is the FULL workshop (12 seats — confirmed + a
    // waitlist the notifications demo can drain), the other optional sessions
    // are partially filled so the capacity meters look alive.
    const signups = [
      // b1 — capacity 12 → 12 confirmed + 2 waiting
      ['b1', 'attendee@example.com', 'confirmed'], ['b1', 'lena@example.com', 'confirmed'],
      ['b1', 'ana@example.com', 'confirmed'], ['b1', 'marek@example.com', 'confirmed'],
      ['b1', 'tomas@example.com', 'confirmed'], ['b1', 'priya@example.com', 'confirmed'],
      ['b1', 'jonas@example.com', 'confirmed'], ['b1', 'sofi@example.com', 'confirmed'],
      ['b1', 'pedro@example.com', 'confirmed'], ['b1', 'klara@example.com', 'confirmed'],
      ['b1', 'stefan@example.com', 'confirmed'], ['b1', 'aisha@example.com', 'confirmed'],
      ['b1', 'nina@example.com', 'waitlist'], ['b1', 'peter@example.com', 'waitlist'],
      // b2 — plenty of space, a handful confirmed
      ['b2', 'marek@example.com', 'confirmed'], ['b2', 'tomas@example.com', 'confirmed'],
      ['b2', 'aisha@example.com', 'confirmed'], ['b2', 'nina@example.com', 'confirmed'],
      ['b2', 'julia@example.com', 'confirmed'], ['b2', 'stefan@example.com', 'confirmed'],
      // w1 / sec1 / cloud2 / prod2 — partially filled workshops
      ['w1', 'jonas@example.com', 'confirmed'], ['w1', 'sofi@example.com', 'confirmed'],
      ['w1', 'priya@example.com', 'confirmed'], ['w1', 'klara@example.com', 'confirmed'],
      ['w1', 'julia@example.com', 'confirmed'], ['w1', 'nina@example.com', 'confirmed'],
      ['w1', 'attendee@example.com', 'confirmed'],
      ['sec1', 'marek@example.com', 'confirmed'], ['sec1', 'aisha@example.com', 'confirmed'],
      ['sec1', 'tomas@example.com', 'confirmed'], ['sec1', 'nina@example.com', 'confirmed'],
      ['sec1', 'julia@example.com', 'confirmed'],
      ['cloud2', 'jonas@example.com', 'confirmed'], ['cloud2', 'stefan@example.com', 'confirmed'],
      ['cloud2', 'pedro@example.com', 'confirmed'],
      ['prod2', 'klara@example.com', 'confirmed'], ['prod2', 'ana@example.com', 'confirmed'],
      ['prod2', 'sofi@example.com', 'confirmed'],
      // vip — invite-only roundtable guests
      ['vip', 'admin@example.com', 'confirmed'], ['vip', 'stefan@example.com', 'confirmed'],
      ['vip', 'pedro@example.com', 'confirmed'],
    ];
    for (const [sessionId, email, status] of signups) {
      await client.query(
        `insert into session_signups (event_id, session_id, user_id, status)
         values ($1, $2, $3, $4) on conflict do nothing`,
        [event.id, sessionId, userIds[email], status]
      );
      seeded.signups++;
    }

    // 4) Personal agendas: the demo attendee carries the classic clash
    //    (both breakouts saved: Plan A / Plan B) plus a full day; Lena has a
    //    smaller plan. These make "My agenda", clash badges and reminders
    //    demonstrable immediately.
    const agendas = [
      [attendee, 'main', 'A', ''],
      [attendee, 'b1', 'A', 'Sit near the stage for the live demo'],
      [attendee, 'b2', 'B', 'Fallback if b1 is full'],
      [attendee, 'w1', 'A', ''],
      [attendee, 'panel2', 'A', 'Upvote my question before 15:25'],
      [attendee, 'closing', 'A', ''],
      [userIds['lena@example.com'], 'main', 'A', ''],
      [userIds['lena@example.com'], 'b1', 'A', ''],
      [userIds['lena@example.com'], 'panel2', 'A', ''],
    ];
    for (const [userId, sessionId, plan, note] of agendas) {
      await client.query(
        `insert into agenda_items (user_id, event_id, session_id, plan, note)
         values ($1, $2, $3, $4, $5) on conflict (user_id, event_id, session_id) do update
           set plan = excluded.plan, note = excluded.note`,
        [userId, event.id, sessionId, plan, note]
      );
      seeded.agenda++;
    }

    // 4b) A live demo quiz AND a live poll (play.html + bigscreen.html) with
    //     real answer rows so the leaderboard/projector view has data.
    const { rows: [quiz] } = await client.query(
      `insert into quizzes (event_id, title, kind, state)
       values ($1, 'Tech Forward warm-up quiz', 'quiz', 'active')
       returning id`,
      [event.id]
    );
    const { rows: [question] } = await client.query(
      `insert into quiz_questions (quiz_id, "text", options, correct, position)
       values ($1, 'When do the breakout sessions start?', $2::jsonb, 2, 0)
       returning id`,
      [quiz.id, JSON.stringify(['09:00', '10:30', '11:00', '12:00'])]
    );
    await client.query(
      `update quizzes set current_question_id = $2, activated_at = now() where id = $1`,
      [quiz.id, question.id]
    );
    const { rows: [poll] } = await client.query(
      `insert into quizzes (event_id, title, kind, state)
       values ($1, 'Which track should get a bigger room next year?', 'poll', 'active')
       returning id`,
      [event.id]
    );
    const { rows: [pollQuestion] } = await client.query(
      `insert into quiz_questions (quiz_id, "text", options, correct, position)
       values ($1, 'Vote for the track that deserves the main hall in 2028', $2::jsonb, null, 0)
       returning id`,
      [poll.id, JSON.stringify(['AI & Data', 'Cloud & Infra', 'Product & Design', 'Security & Trust'])]
    );
    await client.query(
      `update quizzes set current_question_id = $2, activated_at = now() where id = $1`,
      [poll.id, pollQuestion.id]
    );
    const answers = [
      [question.id, 'attendee@example.com', 2], [question.id, 'lena@example.com', 2],
      [question.id, 'ana@example.com', 2], [question.id, 'marek@example.com', 0],
      [question.id, 'tomas@example.com', 2], [question.id, 'priya@example.com', 3],
      [question.id, 'jonas@example.com', 2],
      [pollQuestion.id, 'attendee@example.com', 0], [pollQuestion.id, 'lena@example.com', 0],
      [pollQuestion.id, 'marek@example.com', 3], [pollQuestion.id, 'tomas@example.com', 3],
      [pollQuestion.id, 'priya@example.com', 0], [pollQuestion.id, 'sofi@example.com', 0],
      [pollQuestion.id, 'klara@example.com', 2], [pollQuestion.id, 'stefan@example.com', 1],
    ];
    for (const [questionId, email, choice] of answers) {
      await client.query(
        `insert into quiz_answers (question_id, user_id, choice) values ($1, $2, $3)
         on conflict do nothing`,
        [questionId, userIds[email], choice]
      );
    }

    // 4c) Chat: the event channel, a session channel and the staff-only one.
    const messages = [
      ['general', 'admin@example.com', 'Welcome to Tech Forward 2027! Wi-Fi is TF2027-Guest / forward27 — say hi here.'],
      ['general', 'staff@example.com', 'Registration is open in the BCT1 foyer — the queue is short right now.'],
      ['general', 'lena@example.com', 'Just arrived — the badge printer at BCT1 is quick.'],
      ['general', 'attendee@example.com', 'Anyone up for the AI & Cloud table at lunch?'],
      ['general', 'sofi@example.com', 'Is the Level 1 elevator step-free? Bringing a prototype box on wheels.'],
      ['general', 'marek@example.com', 'Room pulse says Congress Hall is at 90% for the agent workshop — waitlist people, watch your notifications.'],
      ['session-b1', 'lena@example.com', 'Row 2, laptop open — ready for the build.'],
      ['session-b1', 'attendee@example.com', 'Is the sandbox link already in the materials?'],
      ['session-b1', 'speaker2@example.com', 'Yes — guardrail checklist and sandbox link are under Materials. Slides unlock after the session.'],
      ['staff', 'staff2@example.com', 'Badge printer ribbon swapped, two spares left in the desk drawer.'],
      ['staff', 'staff@example.com', 'Copy. Four attendees still to arrive — will re-check the roster at 10:00.'],
      ['staff', 'admin@example.com', 'Speaker ready room is W.1.02-adjacent; walk speakers up via the elevator, not the stairs.'],
    ];
    for (const [channel, email, text] of messages) {
      await client.query(
        `insert into messages (event_id, channel, user_id, "text") values ($1, $2, $3, $4)`,
        [event.id, channel, userIds[email], text]
      );
      seeded.messages++;
    }

    // 4d) Link the three demo speaker accounts to their config profiles so
    //     /speaker.html has data (task 20 speaker links). Re-assert the
    //     mapping on every refresh (tests may have moved the links).
    await client.query(
      `delete from speaker_users where event_id = $1 and user_id = any($2)`,
      [event.id, [speaker, speaker2, speaker3]]
    );
    for (const [speakerId, email] of SPEAKER_LINKS) {
      await client.query(
        `insert into speaker_users (event_id, speaker_id, user_id)
         values ($1, $2, $3)
         on conflict (event_id, speaker_id) do update set user_id = excluded.user_id`,
        [event.id, speakerId, userIds[email]]
      );
    }

    // 5) Meetups (networking page) with members.
    const meetups = [
      { title: 'AI & Cloud table', topic: 'ai, cloud', kind: 'interest', room_id: 'canteen', starts: '12:05', capacity: 8, members: ['lena@example.com', 'attendee@example.com', 'ana@example.com', 'sofi@example.com'] },
      { title: 'Security lunch table', topic: 'security', kind: 'lunch', room_id: 'canteen', starts: '12:10', capacity: 8, members: ['marek@example.com', 'tomas@example.com', 'aisha@example.com'] },
      { title: 'DE-Spisstisch / German table', topic: 'cloud', kind: 'lunch', room_id: 'canteen', starts: '12:15', capacity: 8, members: ['stefan@example.com', 'jonas@example.com', 'julia@example.com', 'klara@example.com'] },
      { title: 'Product & design corner', topic: 'product', kind: 'interest', room_id: 'lounge', starts: '15:00', capacity: 10, members: ['klara@example.com', 'ana@example.com', 'pedro@example.com'] },
      { title: 'Photo walk after closing', topic: 'people', kind: 'networking', room_id: 'lounge', starts: '18:15', capacity: 20, members: ['priya@example.com', 'attendee@example.com', 'nina@example.com'] },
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

    // 6) Session ratings with comments + post-event survey answers.
    const ratings = [
      ['main', 'attendee@example.com', 5, 'Strong opening — the three-numbers dashboard is going straight into our review.'],
      ['main', 'lena@example.com', 4, null],
      ['b1', 'lena@example.com', 4, 'Good use cases, wanted more architecture depth.'],
      ['b1', 'ana@example.com', 5, 'The live guardrail demo sold it.'],
      ['b2', 'marek@example.com', 4, null],
      ['w1', 'klara@example.com', 5, 'Best workshop of the day — the refusal-line pattern is gold.'],
      ['ai2', 'stefan@example.com', 5, 'Offline-on-a-tablet beats every slide deck I have seen this year.'],
      ['panel2', 'aisha@example.com', 4, 'Panel was candid; audience questions via Q&A worked well.'],
      ['prod1', 'pedro@example.com', 4, null],
      ['sk1', 'nina@example.com', 5, 'Konečne praktická bezpečnostná prednáška bez marketingu.'],
    ];
    for (const [sessionId, email, stars, comment] of ratings) {
      await client.query(
        `insert into ratings (event_id, session_id, user_id, stars, comment)
         values ($1, $2, $3, $4, $5) on conflict do nothing`,
        [event.id, sessionId, userIds[email], stars, comment]
      );
      seeded.ratings++;
    }
    const surveys = [
      ['attendee@example.com', { nps: 9, liked: 'The hands-on agent workshop and the room pulse.', improve: 'More power strips in the workshop rooms.', return: true }],
      ['lena@example.com', { nps: 8, liked: 'German FinOps session.', improve: 'Longer lunch break.', return: true }],
      ['marek@example.com', { nps: 7, liked: 'Live red team.', improve: 'More security track slots.', return: true }],
      ['ana@example.com', { nps: 10, liked: 'Keynote + product design combo.', improve: '', return: true }],
      ['tomas@example.com', { nps: 6, liked: 'Zero-trust migration walkthrough.', improve: 'Workshops should not clash.', return: false }],
      ['sofi@example.com', { nps: 9, liked: '3D map found the elevator route instantly.', improve: 'More SK-language sessions.', return: true }],
      ['stefan@example.com', { nps: 8, liked: 'FinOps ohne Theater.', improve: '', return: true }],
      ['nina@example.com', { nps: 7, liked: 'Data contracts talk.', improve: 'Aircon on Level 1.', return: true }],
    ];
    for (const [email, answer] of surveys) {
      await client.query(
        `insert into survey_responses (event_id, user_id, answers) values ($1, $2, $3)
         on conflict (event_id, user_id) do update set answers = excluded.answers`,
        [event.id, userIds[email], JSON.stringify(answer)]
      );
      seeded.surveys++;
    }

    // 7) Q&A: upvoted, answered, pending (the moderation demo) and keynote
    //     questions across several sessions.
    const questions = [
      ['b1', 'lena@example.com', 'Will the latency benchmarks be in the slides?', 'approved', null, null, 3],
      ['b1', 'marek@example.com', 'How does this compare to last year’s setup?', 'answered', 'Yes — slide 12 of the deck has the side-by-side. Slides unlock right after the session.', speaker2, 1],
      ['b2', 'tomas@example.com', 'Can you share the threat model afterwards?', 'pending', null, null, 0],
      ['main', 'ana@example.com', 'Where can we find the referenced study?', 'approved', null, null, 2],
      ['main', 'priya@example.com', 'How do you keep 400 engineers from drifting off the platform?', 'approved', null, null, 5],
      ['w1', 'jonas@example.com', 'Does the prompt sandbox stay open after the conference?', 'approved', null, null, 1],
      ['panel2', 'aisha@example.com', 'Which AI Act article hurts the most in day-to-day practice?', 'pending', null, null, 4],
      ['closing', 'pedro@example.com', 'How do we nominate someone for the community awards?', 'approved', null, null, 2],
    ];
    for (const [sessionId, email, text, status, answer, answeredBy, votes] of questions) {
      await client.query(
        `insert into questions (event_id, user_id, session_id, "text", status, answer, answered_by, votes)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [event.id, userIds[email], sessionId, text, status, answer, answeredBy, votes]
      );
      seeded.questions++;
    }

    // 8) Ops: one open issue for triage, one acknowledged + one resolved,
    //    staff duties across both staff accounts.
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
    await client.query(
      `insert into issues (event_id, user_id, kind, room_id, "text", status, assigned_to)
       values ($1, $2, 'other', 'lounge', 'Skyline Lounge terrace door stuck after the wind gust — venue fixed it.', 'resolved', $3)`,
      [event.id, userIds['nina@example.com'], staff2]
    );
    seeded.issues = 3;
    const duties = [
      [staff, 'Registration desk BCT1', 'foyer', 'Open from 08:00 — badge printer is behind the counter.'],
      [staff, 'Room captain — Congress Hall', 'congress', 'Radio channel 2. Watch the workshop waitlist between 11:00 and 12:00.'],
      [staff2, 'Workshop floor — Level 1', 'w101', 'Elevator for step-free guests; stairs only for the quick.'],
      [staff2, 'Info point — main entrance', null, 'Hand out the printed agenda to international guests.'],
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

    // 8b) Live announcements with audience targeting + personal
    //     notifications (schedule change, waitlist update, ops, general).
    const liveAnnouncements = [
      ['Photos from the keynote are in the gallery', 'Open your recap to see them and add your own — staff approve uploads hourly.', 'all'],
      ['Speaker ready room is open', 'BCT1 Level 1, next to W.1.02. A staff member can walk you up via the elevator.', 'speakers'],
      ['Badge printer ribbon replaced', 'Two spares left at the info point. Scanner offline mode unaffected.', 'staff'],
      ['Lunch interest tables are live', 'AI & Cloud, Security and the German table — join from the Networking page.', 'checked_in'],
    ];
    for (const [title, body, audience] of liveAnnouncements) {
      await client.query(
        `insert into announcements (event_id, title, body, audience) values ($1, $2, $3, $4)`,
        [event.id, title, body, audience]
      );
      seeded.announcements++;
    }
    const notifications = [
      [attendee, 'reminder', 'Your workshop starts in 10 minutes', 'AI agents that don’t break — Congress Hall, ~2 min walk. Show route from the session page.', '/?s=b1'],
      [userIds['nina@example.com'], 'workshop', 'Waitlist update', 'You are #2 on the waitlist for “AI agents that don’t break”. We will notify you if a seat opens.', '/?s=b1'],
      [staff, 'ops', 'Issue assigned to you', 'Room G.0.31 running low on water carafes.', '/staff-portal.html'],
      [speaker, 'general', 'Slides unlock after your session', 'Upload slides any time on your speaker page — attendees see them in Materials once the keynote ends.', '/speaker.html'],
      [userIds['aisha@example.com'], 'schedule', 'Panel starts 5 minutes late', 'The EU AI Act panel now starts at 15:35 in Aurel Main Hall.', '/?s=panel2'],
    ];
    for (const [userId, kind, title, body, link] of notifications) {
      await client.query(
        `insert into notifications (user_id, event_id, kind, title, body, link)
         values ($1, $2, $3, $4, $5, $6)`,
        [userId, event.id, kind, title, body, link]
      );
      seeded.notifications++;
    }

    // 9) Speaker materials (link kind — externally hosted decks) so the
    //     Materials tab and recap show real entries.
    const materials = [
      ['main', 'speaker@example.com', 'Keynote slides — Intelligence, everywhere', 'https://example.com/tf27/keynote-slides', 'now'],
      ['b1', 'speaker2@example.com', 'Agent guardrail checklist + sandbox link', 'https://example.com/tf27/agent-guardrails', 'after_session'],
      ['b2', 'speaker3@example.com', 'Zero-trust migration diagram', 'https://example.com/tf27/zero-trust-mesh', 'now'],
      ['w1', 'speaker2@example.com', 'Prompt pattern catalogue', 'https://example.com/tf27/prompt-patterns', 'now'],
      ['cloud1', 'speaker2@example.com', 'FinOps-Folien (DE)', 'https://example.com/tf27/finops-de', 'now'],
    ];
    for (const [sessionId, byEmail, title, url, visibleFrom] of materials) {
      await client.query(
        `insert into materials (event_id, session_id, speaker_id, title, kind, url, visible_from, created_by)
         values ($1, $2, $3, $4, 'link', $5, $6, $7)`,
        [event.id, sessionId, null, title, url, visibleFrom, userIds[byEmail]]
      );
      seeded.materials++;
    }

    // 10) Custom pages: FAQ + sponsors + getting-there (public) and the
    //     staff instructions (staff-only).
    const pages = [
      {
        slug: 'faq',
        title: 'FAQ — Tech Forward 2027',
        staffOnly: false,
        blocks: [
          { type: 'heading', text: 'Good to know' },
          { type: 'list', items: [
            'Doors open 08:30, keynote starts 09:00 in Aurel Main Hall (BCT1, ground floor).',
            'Wi-Fi: TF2027-Guest, password forward27 — free in both buildings.',
            'Lunch 12:00–13:00 on the BCT2 Platz; evening networking until 20:00 in the Skyline Lounge.',
            'Lost something? The info point at the main entrance keeps the lost & found box.',
            'Helpdesk: +421 2 3301 2299 (staffed 08:00–20:00).',
          ] },
          { type: 'faq', items: [
            { q: 'Where do I get my ticket?', a: 'Register on the Registration page — your QR ticket is shown right away and mailed to you.' },
            { q: 'Are the workshops free?', a: 'Hands-on sessions are optional with limited seats — sign up early from the agenda. Full sessions put you on the waitlist automatically.' },
            { q: 'Can I switch workshops?', a: 'Yes, as long as the other room has free seats. The room pulse on the map shows how full each room is.' },
            { q: 'Is the venue step-free?', a: 'Yes — the elevator next to the main stairs reaches Level 1 (the 3D map shows the step-free route). Both buildings are step-free.' },
            { q: 'In which languages is the program?', a: 'Sessions run in English, Slovak and German — each session page shows its language. Captions translate live between all three.' },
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
            { name: 'Nordwind Mobility', tier: 'Main partner', url: 'https://example.com', logo: sponsorLogo('Nordwind', '#1F4E5F') },
            { name: 'BCT Forum', tier: 'Venue', url: 'https://example.com', logo: sponsorLogo('BCT Forum', '#17171F') },
            { name: 'Alpenwerk IT', tier: 'Gold', url: 'https://example.com', logo: sponsorLogo('Alpenwerk', '#0084C7') },
            { name: 'Bluetower Security', tier: 'Gold', url: 'https://example.com', logo: sponsorLogo('Bluetower', '#0E9F6E') },
            { name: 'Loopline', tier: 'Gold', url: 'https://example.com', logo: sponsorLogo('Loopline', '#7A5AF8') },
            { name: 'Cartwheel Logistics', tier: 'Silver', url: 'https://example.com', logo: sponsorLogo('Cartwheel', '#5B5B6B') },
            { name: 'Helio Systems', tier: 'Silver', url: 'https://example.com', logo: sponsorLogo('Helio', '#B3541E') },
          ] },
          { type: 'text', text: 'Exhibitor booths are in the Expo (BCT2 Platz) — open 08:30–17:00. Stamp cards for the 16:50 prize draw at the info point.' },
        ],
      },
      {
        slug: 'venue',
        title: 'Getting there & the venue',
        staffOnly: false,
        blocks: [
          { type: 'heading', text: 'BCT Forum Bratislava — two buildings, one campus' },
          { type: 'text', text: 'The forum has two buildings: BCT1 (main hall, congress hall, workshops on Level 1) and BCT2 across the yard (Canteen Platz, Skyline Lounge, Expo). The indoor map routes between buildings and floors — including a step-free elevator route to Level 1.' },
          { type: 'list', items: [
            'Tram 4/8 from the main station to Prievozska (6 min) — the trip planner times it for you.',
            'Parking: 120 spaces under BCT2, charged; 8 e-chargers at the entrance.',
            'Bike racks at both entrances; the trip planner links the cycle routes.',
            'Shuttle to the main station after closing: 20:15 from the main entrance.',
          ] },
          { type: 'button', label: 'Open the venue map', href: '/map.html' },
          { type: 'button', label: 'Walk the route in 3D', href: '/map3d.html' },
          { type: 'faq', items: [
            { q: 'Where is the speaker ready room?', a: 'BCT1 Level 1, next to Workshop W.1.02 — take the elevator, staff will walk you up.' },
            { q: 'Is there a quiet room?', a: 'Yes — the small meeting box next to the Skyline Lounge is open all day.' },
          ] },
        ],
      },
      {
        slug: 'staff-instructions',
        title: 'Staff instructions — Tech Forward 2027',
        staffOnly: true,
        blocks: [
          { type: 'heading', text: 'Operational basics' },
          { type: 'list', items: ['Shift handover 15 min before doors, at the info point.', 'Escalate medical/safety issues to the venue hotline first, then report here.', 'Scanner offline mode: keep scanning — it syncs when Wi-Fi returns.', 'Workshop waitlist: release seats 5 minutes after start, in waitlist order — notifications go out automatically.'] },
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

    // 11) Approved demo photos — generated SVG placeholders (clearly demo
    //     content) written into the uploads volume the gallery serves from.
    //     One stays pending so the moderation queue has something to do.
    const dir = uploadDir();
    await mkdir(dir, { recursive: true });
    const photos = [
      ['evvy-demo-keynote.svg', 'Keynote, full house in Aurel Main Hall', ['KEYNOTE', 'Aurel Main Hall · 09:00'], 'approved'],
      ['evvy-demo-breakout.svg', 'Hands-on agent workshop — live guardrail demo', ['WORKSHOP', 'Congress Hall · 11:00'], 'approved'],
      ['evvy-demo-lunch.svg', 'Networking lunch on the BCT2 Platz', ['LUNCH', 'Canteen Platz · 12:00'], 'approved'],
      ['evvy-demo-crew.svg', 'The crew at the info point', ['INFO POINT', 'Main entrance'], 'approved'],
      ['evvy-demo-expo.svg', 'Partner booths at the morning coffee', ['EXPO', 'BCT2 Platz · 10:15'], 'approved'],
      ['evvy-demo-rooftop.svg', 'Evening networking on the Skyline terrace', ['NETWORKING', 'Skyline Lounge · 18:00'], 'approved'],
      ['evvy-demo-audience.svg', 'Audience during the red-team demo (faces blurred)', ['RED TEAM', 'G.0.31 · 13:00'], 'pending'],
    ];
    for (const [file, caption, lines, status] of photos) {
      await writeFile(join(dir, file), svgPhoto(lines), 'utf8');
      await client.query(
        `insert into photos (event_id, user_id, file_path, caption, status)
         values ($1, $2, $3, $4, $5)`,
        [event.id, attendee, join(dir, file), caption, status]
      );
      seeded.photos++;
    }

    // 12) AI usage rows: a plausible, clearly-labelled metering history so
    //     the platform/AI dashboards are not empty (rows were cleared above).
    const aiRows = [
      ['assistant', attendee, true], ['assistant', attendee, true], ['assistant', attendee, true],
      ['assistant', userIds['lena@example.com'], true], ['assistant', userIds['stefan@example.com'], true],
      ['recommendations', attendee, true], ['recommendations', userIds['sofi@example.com'], true],
      ['studio.description', admin, true], ['studio.translate', admin, false],
    ];
    for (const [feature, userId, ok] of aiRows) {
      await client.query(
        `insert into ai_usage (event_id, user_id, feature, model, prompt_tokens, completion_tokens, ok)
         values ($1, $2, $3, 'demo-mock', 320, 180, $4)`,
        [event.id, userId, feature, ok]
      );
      seeded.aiRows++;
    }

    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    client.release();
    throw err;
  }
  client.release();

  // 13) 3D demo floors + the demo replay (both idempotent, own guards).
  const m3 = await seedMap3d(pool, { slug });
  const replay = await seedDemoReplay(pool, { slug });

  // 14) A saved trip for the demo attendee (task 29), generated by the same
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

// CLI entry: `npm run seed:demo` / `npm run demo:reset` (DATABASE_URL must
// point at the db — in Docker: `docker compose exec app npm run demo:reset`).
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { createPool } = await import('./db.js');
  const pool = createPool(config.databaseUrl);
  try {
    const result = await refreshDemoData(pool);
    console.log(
      `[evvy] demo refresh: ${result.seeded ? 'done' : result.reason}` +
      (result.counts ? ` (users ${result.counts.users}, registrations ${result.counts.registrations}, photos ${result.counts.photos}, replay ${result.replay ? '✓' : 'kept'}, trip ${result.trip ? '✓' : '—'})` : '')
    );
  } catch (err) {
    console.error('[evvy] demo refresh failed:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
