// Demo replay seed (task 30): makes the replay page demonstrable out of the
// box. If the default event's breakout session b1 has no ready recording yet,
// it registers a small demo replay (fixture webm + a 10-line demo transcript
// with real start_ms/end_ms offsets + seeded AI summary/chapters/quotes).
// Runs on every start but is idempotent: it never touches events that already
// have a recording for that session. The demo media is the committed fixture
// server/test/fixtures/demo-talk.webm (generated once with ffmpeg — no
// transcoding happens at runtime).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { DEFAULT_SEED_SLUG } from './seed.js';
import { uploadDir } from './routes/maps.js';

const DEMO_SESSION_ID = 'b1';
const FIXTURE_PATH = fileURLToPath(new URL('./test/fixtures/demo-talk.webm', import.meta.url));

const SEED_LOCK_ID = 300030; // task 30 — advisory lock against start races

// Demo transcript (fixture tone audio carries no speech — the lines are demo
// content, clearly part of the seeded replay). Timings fit the 21 s fixture.
const DEMO_LINES = [
  { start_ms: 300, end_ms: 2100, text: 'Welcome everyone, let us get started.' },
  { start_ms: 2160, end_ms: 3960, text: 'Today we look at what 5G means for everyday apps.' },
  { start_ms: 4080, end_ms: 5880, text: 'First, a quick story from last year.' },
  { start_ms: 6000, end_ms: 7800, text: 'Our network now handles ten times more devices.' },
  { start_ms: 7920, end_ms: 9720, text: 'Latency dropped below ten milliseconds.' },
  { start_ms: 9840, end_ms: 11640, text: 'That changes how factories schedule their machines.' },
  { start_ms: 11760, end_ms: 13560, text: 'Here is a live demo of the dashboard.' },
  { start_ms: 13680, end_ms: 15480, text: 'Notice the numbers updating in real time.' },
  { start_ms: 15600, end_ms: 17400, text: 'Security was part of the design from day one.' },
  { start_ms: 17520, end_ms: 19320, text: 'To sum up: build small, measure everything. Thank you.' },
];

// Seeded AI output for the demo replay (the real path uses the LLM post-pass
// on finish; failures there simply leave the replay without AI).
const DEMO_AI = {
  summary: [
    'Opening story: why mobile networks became platforms.',
    'Ten times more devices per cell than the previous generation.',
    'Sub-10 ms latency unlocks factory automation.',
    'Live dashboard demo with real-time telemetry.',
    'Security was designed in from day one, not bolted on.',
  ],
  chapters: [
    { t_ms: 0, title: 'Welcome' },
    { t_ms: 2160, title: '5G for everyday apps' },
    { t_ms: 6000, title: 'Capacity and latency' },
    { t_ms: 11760, title: 'Live demo' },
    { t_ms: 17520, title: 'Wrap-up' },
  ],
  quotes: [
    'The network becomes a platform, not just a pipe.',
    'Ten milliseconds changes how factories schedule their machines.',
  ],
};

function vttTimestamp(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const h = Math.floor(clamped / 3_600_000);
  const m = Math.floor((clamped % 3_600_000) / 60_000);
  const s = Math.floor((clamped % 60_000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(clamped % 1000).padStart(3, '0')}`;
}

export async function seedDemoReplay(pool, { slug = DEFAULT_SEED_SLUG } = {}) {
  const { rows: [{ ok }] } = await pool.query(
    `select to_regclass('public.rec_sessions') is not null
          and to_regclass('public.rec_chunks') is not null
          and to_regclass('public.recording_ai') is not null as ok`
  );
  if (!ok) return { seeded: false, reason: 'transcription tables missing' };

  const { rows: [event] } = await pool.query(
    'select id, slug, name from events where slug = $1 limit 1',
    [slug]
  );
  if (!event) return { seeded: false, reason: `event ${slug} not found` };

  const { rows: [session] } = await pool.query(
    'select id, title from sessions where event_id = $1 and id = $2 limit 1',
    [event.id, DEMO_SESSION_ID]
  );
  if (!session) return { seeded: false, reason: `session ${DEMO_SESSION_ID} not found` };

  const { rows: existing } = await pool.query(
    `select id from rec_sessions
      where event_id = $1 and session_id = $2 and status = 'ready' limit 1`,
    [event.id, DEMO_SESSION_ID]
  );
  if (existing[0]) return { seeded: false, reason: 'demo replay already present' };

  let media;
  try {
    media = await readFile(FIXTURE_PATH);
  } catch {
    return { seeded: false, reason: 'demo fixture missing' };
  }

  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [SEED_LOCK_ID]);
    try {
      const { rows: [rec] } = await client.query(
        `insert into rec_sessions (event_id, session_id, started_by, started_at, finished_at, mime, has_video, status)
         values ($1, $2, null, now() - interval '21 seconds', now(), 'audio/webm', false, 'ready')
         returning id`,
        [event.id, DEMO_SESSION_ID]
      );

      const dir = join(uploadDir(), 'recordings', event.slug, DEMO_SESSION_ID, rec.id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'full.webm'), media);

      const vtt = ['WEBVTT', ''];
      for (const line of DEMO_LINES) {
        vtt.push(`${vttTimestamp(line.start_ms)} --> ${vttTimestamp(line.end_ms)}`, line.text, '');
      }
      await writeFile(join(dir, 'transcript.vtt'), vtt.join('\n'), 'utf8');
      const stamp = (ms) => {
        const total = Math.floor(ms / 1000);
        return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
      };
      await writeFile(
        join(dir, 'transcript.txt'),
        DEMO_LINES.map((l) => `[${stamp(l.start_ms)}] ${l.text}`).join('\n') + '\n',
        'utf8'
      );

      await client.query(
        `insert into rec_chunks (rec_id, seq, path, bytes, transcribed)
         values ($1, 0, $2, $3, true)`,
        [rec.id, join(dir, 'full.webm'), media.length]
      );
      for (const line of DEMO_LINES) {
        await client.query(
          `insert into captions (event_id, session_id, lang, "text", seq, start_ms, end_ms, rec_id)
           values ($1, $2, 'en', $3,
                   coalesce((select max(seq) from captions
                              where event_id = $1 and session_id = $2), 0) + 1,
                   $4, $5, $6)`,
          [event.id, DEMO_SESSION_ID, line.text, line.start_ms, line.end_ms, rec.id]
        );
      }
      const url = `/uploads/recordings/${encodeURIComponent(event.slug)}/${DEMO_SESSION_ID}/${rec.id}/full.webm`;
      await client.query(
        `insert into recordings (event_id, session_id, url, title)
         values ($1, $2, $3, $4)
         on conflict do nothing`,
        [event.id, DEMO_SESSION_ID, url, `${session.title} — recording`]
      );
      await client.query(
        `insert into recording_ai (rec_id, summary, chapters, quotes)
         values ($1, $2::jsonb, $3::jsonb, $4::jsonb)`,
        [rec.id, JSON.stringify(DEMO_AI.summary), JSON.stringify(DEMO_AI.chapters), JSON.stringify(DEMO_AI.quotes)]
      );
      return { seeded: true, slug: event.slug, recId: rec.id };    } finally {
      await client.query('select pg_advisory_unlock($1)', [SEED_LOCK_ID]);
    }
  } finally {
    client.release();
  }
}
