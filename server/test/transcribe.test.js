// Transcription + replay tests (task 30): chunk upload roles (401/403),
// chunk -> captions with start_ms + WS caption broadcast (STT mocked via a
// fetch stub), finish -> assembled replay (status ready, transcript.vtt with
// WEBVTT, Range 206 on the media URL), recordings table row, AI post-pass
// (summary/chapters/quotes, LLM mocked), translated VTT via the caption
// translation cache, degraded mode when STT is unavailable, and the admin
// /api/stt/status endpoint. Runs against the evvy_test DB.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { attachWs } from '../ws.js';
import { loadEventConfigFile } from '../seed.js';
import { importEventConfig } from '../services/eventConfig.js';
import { setSttProbeOverride } from '../services/stt.js';
import { resolveTestDbUrl } from './db-url.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';
// The mocked STT endpoint (fetch stub below) needs a model name; without one
// the router correctly answers stt:'unconfigured' and skips transcription.
process.env.STT_MODEL ||= 'whisper-test';
// Chunk/replay files go to a throwaway dir so tests never touch ./uploads.
process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'evvy-transcribe-'));

const pool = createPool();
await runMigrations(pool);

const rand = randomUUID().slice(0, 8);
const slug = `tr-${rand}`;
const ADMIN = `admin-${rand}@tr.test`;
const ATT1 = `att1-${rand}@tr.test`;
const STAFF = `staff-${rand}@tr.test`;
const config = loadEventConfigFile();
await importEventConfig(pool, config, { slug, status: 'published' });

// ~10 KB webm/opus fixture (2 s sine tone), committed per the task spec.
const FIXTURE = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tone.webm'));

function jar() {
  return { cookie: '' };
}

async function call(base, path, { method = 'GET', body, jar: j, form, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (j?.cookie) h.cookie = j.cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: h,
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  if (j) {
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      if (name === 'evvy_sid') j.cookie = `evvy_sid=${pair.slice(eq + 1)}`;
    }
  }
  return res;
}

function chunkForm({ seq = 0, recId, offsetMs = 0, lang = 'en', content = FIXTURE } = {}) {
  const form = new FormData();
  form.append('chunk', new Blob([content], { type: 'audio/webm' }), `chunk-${seq}.webm`);
  form.append('seq', String(seq));
  form.append('offsetMs', String(offsetMs));
  form.append('lang', lang);
  if (recId) form.append('recId', recId);
  return form;
}

async function withServer(fn) {
  const app = createApp({ pool });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const wss = attachWs(server, { pool });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    for (const client of wss.clients) client.terminate();
    server.close();
    server.closeAllConnections?.();
  }
}

async function devLogin(base, email, role, j) {
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200, `dev-login for ${email} succeeded`);
  return (await res.json()).user;
}

function wsConnect(base, cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws', { headers: { cookie } });
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    ws.waitFor = (predicate, timeoutMs = 5000) =>
      new Promise((res, rej) => {
        const found = messages.find(predicate);
        if (found) return res(found);
        const timer = setTimeout(() => rej(new Error('ws waitFor timeout')), timeoutMs);
        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw));
          if (predicate(msg)) {
            clearTimeout(timer);
            res(msg);
          }
        });
      });
  });
}

// Stub every outbound HTTP call: the STT endpoint (verbose_json with two
// segments) and the LLM (chat completions: JSON answers for the AI post-pass,
// plain text for caption translations).
function stubAiFetch({ segments = true } = {}) {
  const realFetch = globalThis.fetch;
  const calls = { stt: 0, llm: 0 };
  globalThis.fetch = async (url, options) => {
    const u = String(url);
    if (u.includes('/audio/transcriptions')) {
      calls.stt++;
      // Both the probe (tiny wav) and real chunks answer 200; real chunks
      // come back as verbose_json with two segments.
      const body = segments
        ? {
            text: 'Hello from the test tone. Second segment here.',
            segments: [
              { start: 0, end: 1.4, text: ' Hello from the test tone.' },
              { start: 1.5, end: 2.0, text: ' Second segment here.' },
            ],
          }
        : { text: 'Plain answer without segments.' };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/chat/completions')) {
      calls.llm++;
      const reqBody = JSON.parse(String(options?.body ?? '{}'));
      const wantsJson = reqBody?.response_format?.type === 'json_object';
      const content = wantsJson
        ? JSON.stringify({
            summary: ['Tone opened the session.', 'Everything is a sine wave.', 'Two segments per chunk.', 'Captions carry timings.', 'Replays make sessions reusable.'],
            chapters: [{ t_ms: 0, title: 'Intro' }, { t_ms: 1500, title: 'Second segment' }],
            quotes: ['Hello from the test tone.'],
          })
        : 'Hola desde el tono de prueba';
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return realFetch(url, options);
  };
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

after(async () => {
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, ATT1, STAFF]]);
  await pool.end();
  await rm(process.env.UPLOAD_DIR, { recursive: true, force: true });
});

test('stt status: admin only, anon 401, attendee 403', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT1, 'attendee', att);

    setSttProbeOverride(false); // never touch the network from this test
    try {
      const anon = await call(base, '/api/stt/status');
      assert.equal(anon.status, 401);
      const denied = await call(base, '/api/stt/status', { jar: att });
      assert.equal(denied.status, 403);
      const ok = await call(base, '/api/stt/status', { jar: admin });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.server, false);
      assert.equal(typeof body.configured, 'boolean');
    } finally {
      setSttProbeOverride(null);
    }
  });
});

test('audio-chunk: anon 401, attendee 403, staff 400 on junk', async () => {
  await withServer(async (base) => {
    const att = jar();
    await devLogin(base, ATT1, 'attendee', att);
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);

    const anon = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, { method: 'POST', form: chunkForm() });
    assert.equal(anon.status, 401);

    const denied = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, { method: 'POST', form: chunkForm(), jar: att });
    assert.equal(denied.status, 403);

    const badSession = await call(base, `/api/events/${slug}/sessions/ghost/audio-chunk`, { method: 'POST', form: chunkForm(), jar: staff });
    assert.equal(badSession.status, 400);

    const junk = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, {
      method: 'POST',
      form: chunkForm({ content: Buffer.from('definitely not media') }),
      jar: staff,
    });
    assert.equal(junk.status, 400, 'non-media payloads are rejected by magic bytes');

    const tooBig = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, {
      method: 'POST',
      form: chunkForm({ content: Buffer.alloc(2 * 1024 * 1024 + 1, 0x1a) }),
      jar: staff,
    });
    assert.equal(tooBig.status, 400, 'chunks over 2 MB are rejected');
  });
});

test('audio-chunk with mocked STT: 201, captions with start_ms, WS caption broadcast', async () => {
  await withServer(async (base) => {
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);
    const att = jar();
    await devLogin(base, ATT1, 'attendee', att);

    const stub = stubAiFetch();
    let ws;
    try {
      ws = await wsConnect(base, att.cookie);
      await ws.waitFor((m) => m.type === 'hello');
      ws.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
      await ws.waitFor((m) => m.type === 'joined' && m.payload.room === `event:${slug}`);

      // First chunk opens the recording session.
      const first = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, { method: 'POST', form: chunkForm({ seq: 0, offsetMs: 0 }), jar: staff });
      assert.equal(first.status, 201);
      const firstBody = await first.json();
      assert.equal(firstBody.seq, 0);
      assert.equal(firstBody.transcribed, true, 'server STT (mocked) transcribed the chunk');
      assert.ok(UUID_RE.test(firstBody.recId), 'response carries the rec id');
      assert.ok(Array.isArray(firstBody.captions) && firstBody.captions.length === 2);

      // Captions carry timing offsets relative to the recording start and
      // belong to the recording.
      const { rows } = await pool.query(
        `select "text", start_ms, end_ms, rec_id from captions
          where event_id = (select id from events where slug = $1) and session_id = 'b1' order by seq`,
        [slug]
      );
      assert.equal(rows.length, 2);
      assert.equal(rows[0].start_ms, 0);
      assert.equal(rows[0].end_ms, 1400);
      assert.equal(rows[0].rec_id, firstBody.recId);
      assert.equal(rows[0].text, 'Hello from the test tone.');

      // WS broadcast reached the event room.
      const msg = await ws.waitFor((m) => m.type === 'caption', 5000);
      assert.equal(msg.payload.caption.session_id, 'b1');
      assert.equal(msg.payload.caption.start_ms, 0);

      // Second chunk appends with its own offset.
      const second = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, {
        method: 'POST',
        form: chunkForm({ seq: 1, recId: firstBody.recId, offsetMs: 5000 }),
        jar: staff,
      });
      assert.equal(second.status, 201);
      const secondBody = await second.json();
      assert.equal(secondBody.recId, firstBody.recId);
      const { rows: after } = await pool.query(
        `select start_ms from captions where event_id = (select id from events where slug = $1) and session_id = 'b1' order by seq`,
        [slug]
      );
      assert.equal(after.length, 4);
      assert.equal(after[2].start_ms, 5000, 'offset from the second chunk shifts the segment timings');
      assert.equal(after[3].start_ms, 6500);

      // seq reuse is a conflict
      const dup = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, {
        method: 'POST',
        form: chunkForm({ seq: 1, recId: firstBody.recId }),
        jar: staff,
      });
      assert.equal(dup.status, 409);
      return firstBody.recId;
    } finally {
      stub.restore();
      ws?.close();
    }
  });
});

test('finish: status ready, transcript.vtt with WEBVTT, Range 206, recordings row, AI payload', async () => {
  await withServer(async (base) => {
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);
    const att = jar();
    await devLogin(base, ATT1, 'attendee', att);

    // Roles first: anon and attendee cannot finish.
    const anon = await call(base, `/api/events/${slug}/sessions/b1/recordings/${randomUUID()}/finish`, { method: 'POST', body: {} });
    assert.equal(anon.status, 401);
    const denied = await call(base, `/api/events/${slug}/sessions/b1/recordings/${randomUUID()}/finish`, { method: 'POST', body: {}, jar: att });
    assert.equal(denied.status, 403);
    const unknown = await call(base, `/api/events/${slug}/sessions/b1/recordings/${randomUUID()}/finish`, { method: 'POST', body: {}, jar: staff });
    assert.equal(unknown.status, 404);

    const stub = stubAiFetch();
    let recId;
    try {
      const first = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, { method: 'POST', form: chunkForm({ seq: 0 }), jar: staff });
      recId = (await first.json()).recId;
      await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, { method: 'POST', form: chunkForm({ seq: 1, recId, offsetMs: 5000 }), jar: staff });

      const finished = await call(base, `/api/events/${slug}/sessions/b1/recordings/${recId}/finish`, { method: 'POST', body: {}, jar: staff });
      assert.equal(finished.status, 200);
      const body = await finished.json();
      assert.equal(body.status, 'ready');
      assert.equal(body.recId, recId);
      assert.match(body.recordingUrl, /\/uploads\/recordings\/.+\/b1\/.+\/full\.webm$/);
      assert.ok(body.chunks >= 2);
      assert.ok(body.ai, 'AI post-pass produced output');

      const { rows: [rec] } = await pool.query('select status, finished_at from rec_sessions where id = $1', [recId]);
      assert.equal(rec.status, 'ready');
      assert.ok(rec.finished_at);

      const { rows: [inRecordings] } = await pool.query('select url, title from recordings where url = $1', [body.recordingUrl]);
      assert.ok(inRecordings, 'replay registered in task 24 recordings table');

      // transcript.vtt (public) starts with WEBVTT and has cues.
      const vtt = await call(base, `/api/events/${slug}/recordings/${recId}/transcript.vtt`);
      assert.equal(vtt.status, 200);
      const vttText = await vtt.text();
      assert.ok(vttText.startsWith('WEBVTT'));
      assert.ok(vttText.includes('-->'));
      assert.ok(vttText.includes('Hello from the test tone.'));

      // Media URL supports Range requests (seeking).
      const range = await fetch(`${base}${body.recordingUrl}`, { headers: { range: 'bytes=0-99' } });
      assert.equal(range.status, 206);
      assert.equal(range.headers.get('accept-ranges'), 'bytes');
      assert.match(range.headers.get('content-range') ?? '', /^bytes 0-99\//);
      assert.equal((await range.arrayBuffer()).byteLength, 100);
      const full = await fetch(`${base}${body.recordingUrl}`);
      assert.equal(full.status, 200);
      assert.ok(Number(full.headers.get('content-length')) > 1000);

      // Replay payload (public) drives the replay page.
      const replay = await call(base, `/api/events/${slug}/recordings/${recId}/replay?lang=en`);
      assert.equal(replay.status, 200);
      const payload = await replay.json();
      assert.equal(payload.rec.status, 'ready');
      assert.equal(payload.session.id, 'b1');
      assert.ok(payload.transcript.length >= 4);
      assert.ok(payload.transcript[0].start_ms === 0);
      assert.ok(Array.isArray(payload.ai.chapters) && payload.ai.chapters.length === 2);
      assert.ok(Array.isArray(payload.ai.summary) && payload.ai.summary.length === 5);

      // transcript.txt download.
      const txt = await call(base, `/api/events/${slug}/recordings/${recId}/transcript.txt`);
      assert.equal(txt.status, 200);
      assert.match(await txt.text(), /^\[00:00\]/);
      return recId;
    } finally {
      stub.restore();
    }
  });
});

test('translated transcript.vtt uses the caption translation cache (LLM mocked)', async () => {
  await withServer(async (base) => {
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);

    const stub = stubAiFetch();
    try {
      const first = await call(base, `/api/events/${slug}/sessions/b2/audio-chunk`, { method: 'POST', form: chunkForm({ seq: 0 }), jar: staff });
      const recId = (await first.json()).recId;

      const es = await call(base, `/api/events/${slug}/recordings/${recId}/transcript.vtt?lang=es`);
      assert.equal(es.status, 200);
      assert.ok((await es.text()).includes('Hello from the test tone.'), 'unknown viewer languages fall back to the source text');

      const sk = await call(base, `/api/events/${slug}/recordings/${recId}/transcript.vtt?lang=sk`);
      assert.equal(sk.status, 200);
      const text = await sk.text();
      assert.ok(text.startsWith('WEBVTT'));
      assert.ok(text.includes('Hola desde el tono de prueba'), 'first cue translated');
      const { rows } = await pool.query(
        'select count(*)::int as n from caption_translations ct join captions c on c.id = ct.caption_id where ct.lang = $1 and c.rec_id = $2',
        ['sk', recId]
      );
      assert.ok(rows[0].n >= 2, 'translations cached for the replay captions');

      const again = await call(base, `/api/events/${slug}/recordings/${recId}/transcript.vtt?lang=sk`);
      assert.equal((await again.text()).includes('Hola desde el tono de prueba'), true, 'cached translation served');
      assert.equal(stub.calls.llm >= 2, true);
    } finally {
      stub.restore();
    }
  });
});

test('degraded mode: STT unavailable -> chunk stored (transcribed:false), no captions, finish still works', async () => {
  await withServer(async (base) => {
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);
    setSttProbeOverride(false); // server STT down / unconfigured
    try {
      const first = await call(base, `/api/events/${slug}/sessions/lunch/audio-chunk`, { method: 'POST', form: chunkForm({ seq: 0 }), jar: staff });
      assert.equal(first.status, 201, 'the chunk is still stored');
      const body = await first.json();
      assert.equal(body.transcribed, false);
      assert.deepEqual(body.captions, []);

      const { rows: captions } = await pool.query(
        `select 1 from captions where event_id = (select id from events where slug = $1) and session_id = 'lunch'`,
        [slug]
      );
      assert.equal(captions.length, 0, 'no captions without STT');

      const finished = await call(base, `/api/events/${slug}/sessions/lunch/recordings/${body.recId}/finish`, { method: 'POST', body: {}, jar: staff });
      assert.equal(finished.status, 200);
      const done = await finished.json();
      assert.equal(done.status, 'ready', 'replay works without AI/STT');
      const vtt = await call(base, `/api/events/${slug}/recordings/${body.recId}/transcript.vtt`);
      assert.equal((await vtt.text()).startsWith('WEBVTT'), true, 'empty VTT is still valid WebVTT');
    } finally {
      setSttProbeOverride(null);
    }
  });
});


test('recording caption route: rec_id + timings land in the replay VTT; closed recordings refuse lines', async () => {
  await withServer(async (base) => {
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);
    const att = jar();
    await devLogin(base, ATT1, 'attendee', att);
    setSttProbeOverride(false); // Web Speech path: no server captions
    const stub = stubAiFetch();
    try {
      const route = (recId, action) => `/api/events/${slug}/sessions/b1/recordings/${recId}/${action}`;
      const opened = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, { method: 'POST', form: chunkForm({ seq: 0 }), jar: staff });
      assert.equal(opened.status, 201);
      const { recId } = await opened.json();

      const anon = await call(base, route(recId, 'caption'), { method: 'POST', body: { text: 'x', startMs: 0 } });
      assert.equal(anon.status, 401);
      const denied = await call(base, route(recId, 'caption'), { method: 'POST', body: { text: 'x', startMs: 0 }, jar: att });
      assert.equal(denied.status, 403);
      const noText = await call(base, route(recId, 'caption'), { method: 'POST', body: { text: '  ', startMs: 0 }, jar: staff });
      assert.equal(noText.status, 400);
      const noTime = await call(base, route(recId, 'caption'), { method: 'POST', body: { text: 'hi' }, jar: staff });
      assert.equal(noTime.status, 400);
      const unknown = await call(base, route(randomUUID(), 'caption'), { method: 'POST', body: { text: 'hi', startMs: 0 }, jar: staff });
      assert.equal(unknown.status, 404);

      const line1 = await call(base, route(recId, 'caption'), {
        method: 'POST', body: { text: 'Fallback line one.', lang: 'en', startMs: 0, endMs: 1500 }, jar: staff,
      });
      assert.equal(line1.status, 201);
      const line2 = await call(base, route(recId, 'caption'), {
        method: 'POST', body: { text: 'Fallback line two.', lang: 'en', startMs: 1500, endMs: 3200 }, jar: staff,
      });
      assert.equal(line2.status, 201);
      const { rows } = await pool.query(
        `select "text", start_ms, end_ms, rec_id from captions where rec_id = $1 order by seq`,
        [recId]
      );
      assert.equal(rows.length, 2);
      assert.equal(rows[0].start_ms, 0);
      assert.equal(rows[1].end_ms, 3200);

      const finished = await call(base, `/api/events/${slug}/sessions/b1/recordings/${recId}/finish`, { method: 'POST', body: {}, jar: staff });
      assert.equal(finished.status, 200);
      const vtt = await (await call(base, `/api/events/${slug}/recordings/${recId}/transcript.vtt`)).text();
      assert.ok(vtt.includes('00:00:00.000 --> 00:00:01.500'), 'VTT cue carries the start/end from the line');
      assert.ok(vtt.includes('Fallback line one.') && vtt.includes('Fallback line two.'), 'both lines are in the replay transcript');
      const replay = await (await call(base, `/api/events/${slug}/recordings/${recId}/replay`)).json();
      assert.equal(replay.transcript.length, 2, 'replay payload carries the transcript');
      assert.ok(replay.ai, 'AI post-pass ran on the captions');

      const late = await call(base, route(recId, 'caption'), { method: 'POST', body: { text: 'late', startMs: 4000 }, jar: staff });
      assert.equal(late.status, 409, 'lines after finish are refused');
    } finally {
      stub.restore();
      setSttProbeOverride(null);
    }
  });
});

test('chunk ordering: out-of-order seq uploads are assembled by seq on finish', async () => {
  await withServer(async (base) => {
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);
    setSttProbeOverride(false);
    try {
      const first = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, { method: 'POST', form: chunkForm({ seq: 0 }), jar: staff });
      const { recId } = await first.json();
      // seq 2 arrives before seq 1 (retried queue after an offline period)
      for (const seq of [2, 1]) {
        const res = await call(base, `/api/events/${slug}/sessions/b1/audio-chunk`, { method: 'POST', form: chunkForm({ seq, recId, offsetMs: seq * 5000 }), jar: staff });
        assert.equal(res.status, 201, `seq ${seq} accepted out of order`);
      }
      const finished = await call(base, `/api/events/${slug}/sessions/b1/recordings/${recId}/finish`, { method: 'POST', body: {}, jar: staff });
      assert.equal(finished.status, 200);
      const body = await finished.json();
      assert.equal(body.chunks, 3);
      const media = await fetch(`${base}${body.recordingUrl}`);
      assert.equal(media.status, 200);
      assert.equal(Number(media.headers.get('content-length')), 3 * FIXTURE.length, 'all three chunks are in full.webm');
    } finally {
      setSttProbeOverride(null);
    }
  });
});
