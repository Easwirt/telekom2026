// Stats tests (task 10): admin-only JSON + CSV endpoints over realistic PoC
// data (registrations, check-ins, quiz answers, Q&A, chat) and the stats
// page assets being served.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { loadEventConfigFile } from '../seed.js';
import { importEventConfig } from '../services/eventConfig.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

const pool = createPool();
await runMigrations(pool);

const rand = randomUUID().slice(0, 8);
const slug = `stats-${rand}`;
const ADMIN = `admin-${rand}@stats.test`;
const ATT = `att-${rand}@stats.test`;
const config = loadEventConfigFile();
await importEventConfig(pool, config, { slug, status: 'published' });

function jar() {
  return { cookie: '' };
}

async function call(base, path, { method = 'GET', body, jar: j } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (j?.cookie) headers.cookie = j.cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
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

async function devLogin(base, email, role, j) {
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body: { email, role }, jar: j });
  assert.equal(res.status, 200, `dev-login for ${email} succeeded`);
  return (await res.json()).user;
}

async function withServer(fn) {
  const server = createApp({ pool }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}

after(async () => {
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, ATT]]);
  await pool.end();
});

test('stats reflect registrations, check-ins, quiz, Q&A and chat', async () => {
  await withServer(async (base) => {
    const admin = jar();
    const att = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    await devLogin(base, ATT, 'attendee', att);

    // Two registrations (admin + attendee), attendee checked in twice.
    const regAtt = await call(base, `/api/events/${slug}/register`, { method: 'POST', jar: att });
    assert.equal(regAtt.status, 201);
    const ticketAtt = (await regAtt.json()).ticket_code;
    await call(base, `/api/events/${slug}/register`, { method: 'POST', jar: admin });

    const checkpoints = await (await call(base, `/api/events/${slug}/checkpoints`, { jar: admin })).json();
    const entrance = checkpoints.find((c) => c.kind === 'entrance');
    assert.ok(entrance, 'entrance checkpoint exists');
    const merch = await call(base, `/api/events/${slug}/checkpoints`, {
      method: 'POST',
      body: { name: 'Merch desk' },
      jar: admin,
    });
    assert.equal(merch.status, 201);

    const scan = (checkpointId, ticketCode) =>
      call(base, `/api/events/${slug}/checkins`, {
        method: 'POST',
        body: { checkpoint_id: checkpointId, ticket_code: ticketCode },
        jar: admin,
      });
    assert.equal((await scan(entrance.id, ticketAtt)).status, 200);
    assert.equal((await scan((await merch.json()).id, ticketAtt)).status, 200);

    // Quiz: attendee answers one question right, one wrong -> score 1.
    const quiz = await (
      await call(base, `/api/events/${slug}/quizzes`, {
        method: 'POST',
        body: {
          title: 'Wrap-up quiz',
          kind: 'quiz',
          questions: [
            { text: '2+2', options: ['3', '4'], correct: 1 },
            { text: '1+1', options: ['2', '3'], correct: 0 },
          ],
        },
        jar: admin,
      })
    ).json();
    for (const [i, q] of quiz.questions.entries()) {
      await call(base, `/api/events/${slug}/quizzes/${quiz.id}/activate`, {
        method: 'POST',
        body: { question_id: q.id },
        jar: admin,
      });
      await call(base, `/api/events/${slug}/quizzes/${quiz.id}/answers`, {
        method: 'POST',
        body: { question_id: q.id, choice: i === 0 ? q.correct : (q.correct + 1) % 2 },
        jar: att,
      });
    }

    // One Q&A question and one chat message.
    assert.equal(
      (await call(base, `/api/events/${slug}/questions`, { method: 'POST', body: { text: 'When is lunch?' }, jar: att })).status,
      201
    );
    assert.equal(
      (await call(base, `/api/events/${slug}/channels/general/messages`, { method: 'POST', body: { text: 'hi all' }, jar: att })).status,
      201
    );

    // ---- The endpoint under test ----------------------------------------
    const res = await call(base, `/api/events/${slug}/stats`, { jar: admin });
    assert.equal(res.status, 200);
    const stats = await res.json();
    assert.equal(stats.registered, 2);
    assert.equal(stats.checkedIn, 1);
    assert.ok(Array.isArray(stats.perCheckpoint));
    const entranceRow = stats.perCheckpoint.find((c) => c.kind === 'entrance');
    assert.equal(entranceRow.count, 1);
    assert.equal(stats.perCheckpoint.find((c) => c.name === 'Merch desk').count, 1);
    assert.deepEqual(stats.quiz, { participants: 1, avgScore: 1 });
    assert.equal(stats.questions, 1);
    assert.equal(stats.messages, 1);

    // Role enforcement: attendee 403, anonymous 401.
    const attRes = await call(base, `/api/events/${slug}/stats`, { jar: att });
    assert.equal(attRes.status, 403);
    const anonRes = await fetch(`${base}/api/events/${slug}/stats`);
    assert.equal(anonRes.status, 401);

    // Unknown event -> 404 for an admin.
    const missing = await call(base, '/api/events/nope-404/stats', { jar: admin });
    assert.equal(missing.status, 404);
  });
});

test('stats.csv serves a header line and checkpoint rows', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);

    const res = await call(base, `/api/events/${slug}/stats.csv`, { jar: admin });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/csv/);
    const text = await res.text();
    const lines = text.split(/\r?\n/).filter(Boolean);
    assert.equal(lines[0], 'section,item,value');
    assert.ok(lines.some((l) => l.startsWith('event,registered,')));
    assert.ok(lines.some((l) => l.startsWith('quiz,participants,')));
    assert.ok(lines.some((l) => l.startsWith('checkpoint,')), 'per-checkpoint rows present');

    // Role enforcement applies to the CSV as well.
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    assert.equal((await call(base, `/api/events/${slug}/stats.csv`, { jar: att })).status, 403);
  });
});

test('stats page and assets are served', async () => {
  await withServer(async (base) => {
    for (const page of ['/stats.html', '/js/stats.js']) {
      const res = await fetch(`${base}${page}`);
      assert.equal(res.status, 200, `${page} served`);
    }
  });
});
