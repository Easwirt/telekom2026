// Engagement tests (task 07): quiz create/activate/answer/results/leaderboard
// with role enforcement, chat channels (#general + per-session) with WS
// broadcast, and the PoC pages being served.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { attachWs } from '../ws.js';
import { loadEventConfigFile, DEFAULT_SEED_SLUG } from '../seed.js';
import { importEventConfig } from '../services/eventConfig.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

const pool = createPool();
await runMigrations(pool);

const rand = randomUUID().slice(0, 8);
const slug = `engage-${rand}`;
const ADMIN = `admin-${rand}@engage.test`;
const ATT = `att-${rand}@engage.test`;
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

async function withServer(app, fn) {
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

after(async () => {
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, ATT]]);
  await pool.end();
});

test('quizzes: admin creates with inline questions and gets ids back', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const ok = await call(base, `/api/events/${slug}/quizzes`, {
      method: 'POST',
      body: { title: 'Warm-up', kind: 'quiz', questions: [{ text: '2+2', options: ['3', '4'], correct: 1 }] },
      jar: admin,
    });
    assert.equal(ok.status, 201);
    const quiz = await ok.json();
    assert.ok(quiz.id, 'quiz id returned');
    assert.equal(quiz.state, 'draft');
    assert.equal(quiz.questions.length, 1);
    assert.ok(quiz.questions[0].id, 'question id returned');
    assert.equal(quiz.questions[0].correct, 1);

    // Role enforcement: attendee cannot create.
    const denied = await call(base, `/api/events/${slug}/quizzes`, {
      method: 'POST',
      body: { title: 'Nope', kind: 'quiz', questions: [{ text: 'x', options: ['a', 'b'], correct: 0 }] },
      jar: att,
    });
    assert.equal(denied.status, 403);

    // Validation errors.
    const badKind = await call(base, `/api/events/${slug}/quizzes`, {
      method: 'POST',
      body: { title: 'x', kind: 'trivia', questions: [] },
      jar: admin,
    });
    assert.equal(badKind.status, 400);
    const badCorrect = await call(base, `/api/events/${slug}/quizzes`, {
      method: 'POST',
      body: { title: 'x', kind: 'quiz', questions: [{ text: 'x', options: ['a', 'b'], correct: 5 }] },
      jar: admin,
    });
    assert.equal(badCorrect.status, 400);
    const poll = await call(base, `/api/events/${slug}/quizzes`, {
      method: 'POST',
      body: { title: 'Lunch?', kind: 'poll', questions: [{ text: 'Pizza or pasta?', options: ['Pizza', 'Pasta'] }] },
      jar: admin,
    });
    assert.equal(poll.status, 201);
  });
});

test('activate broadcasts and GET /active exposes the question text', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const quiz = await (
      await call(base, `/api/events/${slug}/quizzes`, {
        method: 'POST',
        body: {
          title: 'T',
          kind: 'quiz',
          questions: [
            { text: '2+2', options: ['3', '4'], correct: 1 },
            { text: '3+3', options: ['6', '9'], correct: 0 },
          ],
        },
        jar: admin,
      })
    ).json();

    const ws = await wsConnect(base, att.cookie);
    try {
      ws.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
      await ws.waitFor((m) => m.type === 'joined');

      const activate = await call(base, `/api/events/${slug}/quizzes/${quiz.id}/activate`, {
        method: 'POST',
        body: { question_id: quiz.questions[0].id },
        jar: admin,
      });
      assert.equal(activate.status, 200);

      const pushed = await ws.waitFor((m) => m.type === 'quiz:question');
      assert.equal(pushed.payload.question.text, '2+2');
      assert.equal(pushed.payload.question.correct, null, 'correct answer is not broadcast');

      // Public read: no cookie needed (big screen).
      const anon = await fetch(`${base}/api/events/${slug}/quizzes/active`);
      assert.equal(anon.status, 200);
      const active = await anon.json();
      assert.equal(active.question.text, '2+2');
      assert.equal(active.question.correct, null);
      assert.equal(active.quiz.state, 'active');

      const attActive = await (await call(base, `/api/events/${slug}/quizzes/active`, { jar: att })).json();
      assert.equal(attActive.answered, false);

      const unknownQuestion = await call(base, `/api/events/${slug}/quizzes/${quiz.id}/activate`, {
        method: 'POST',
        body: { question_id: '00000000-0000-0000-0000-000000000000' },
        jar: admin,
      });
      assert.equal(unknownQuestion.status, 404);

      const attActivate = await call(base, `/api/events/${slug}/quizzes/${quiz.id}/activate`, {
        method: 'POST',
        body: { question_id: quiz.questions[0].id },
        jar: att,
      });
      assert.equal(attActivate.status, 403);
    } finally {
      ws.close();
    }
  });
});

test('answers: one per user (409 on replay), results count per option', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const quiz = await (
      await call(base, `/api/events/${slug}/quizzes`, {
        method: 'POST',
        body: { title: 'Q', kind: 'quiz', questions: [{ text: '2+2', options: ['3', '4'], correct: 1 }] },
        jar: admin,
      })
    ).json();
    await call(base, `/api/events/${slug}/quizzes/${quiz.id}/activate`, {
      method: 'POST',
      body: { question_id: quiz.questions[0].id },
      jar: admin,
    });

    const first = await call(base, `/api/events/${slug}/quizzes/${quiz.id}/answers`, {
      method: 'POST',
      body: { question_id: quiz.questions[0].id, choice: 1 },
      jar: att,
    });
    assert.equal(first.status, 201);
    const answer = await first.json();
    assert.equal(answer.is_correct, true);
    assert.equal(answer.correct_choice, 1);

    const second = await call(base, `/api/events/${slug}/quizzes/${quiz.id}/answers`, {
      method: 'POST',
      body: { question_id: quiz.questions[0].id, choice: 0 },
      jar: att,
    });
    assert.equal(second.status, 409);

    const anon = await fetch(`${base}/api/events/${slug}/quizzes/${quiz.id}/results`);
    assert.equal(anon.status, 200);
    const results = await anon.json();
    assert.deepEqual(results.counts, [0, 1]);
    assert.equal(results.total, 1);
    assert.equal(results.question.correct, 1);

    // Results for a specific question id and invalid choice handling.
    const badChoice = await call(base, `/api/events/${slug}/quizzes/${quiz.id}/answers`, {
      method: 'POST',
      body: { question_id: quiz.questions[0].id, choice: 9 },
      jar: admin,
    });
    assert.equal(badChoice.status, 400);
  });
});

test('leaderboard scores correct answers; attendee cannot create quizzes', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    const attUser = await devLogin(base, ATT, 'attendee', att);

    const quiz = await (
      await call(base, `/api/events/${slug}/quizzes`, {
        method: 'POST',
        body: {
          title: 'LB',
          kind: 'quiz',
          questions: [
            { text: '2+2', options: ['3', '4'], correct: 1 },
            { text: '1+1', options: ['2', '3'], correct: 0 },
          ],
        },
        jar: admin,
      })
    ).json();
    // One correct answer, one wrong -> score must be exactly 1.
    await call(base, `/api/events/${slug}/quizzes/${quiz.id}/activate`, {
      method: 'POST',
      body: { question_id: quiz.questions[0].id },
      jar: admin,
    });
    await call(base, `/api/events/${slug}/quizzes/${quiz.id}/answers`, {
      method: 'POST',
      body: { question_id: quiz.questions[0].id, choice: quiz.questions[0].correct },
      jar: att,
    });
    await call(base, `/api/events/${slug}/quizzes/${quiz.id}/activate`, {
      method: 'POST',
      body: { question_id: quiz.questions[1].id },
      jar: admin,
    });
    await call(base, `/api/events/${slug}/quizzes/${quiz.id}/answers`, {
      method: 'POST',
      body: { question_id: quiz.questions[1].id, choice: (quiz.questions[1].correct + 1) % 2 },
      jar: att,
    });

    const anon = await fetch(`${base}/api/events/${slug}/quizzes/${quiz.id}/leaderboard`);
    assert.equal(anon.status, 200);
    const board = await anon.json();
    const mine = board.find((e) => e.user_id === attUser.id);
    assert.ok(mine, 'attendee is on the leaderboard');
    assert.equal(mine.score, 1);

    const denied = await call(base, `/api/events/${slug}/quizzes`, {
      method: 'POST',
      body: { title: 'x', kind: 'quiz', questions: [{ text: 'x', options: ['a', 'b'], correct: 0 }] },
      jar: att,
    });
    assert.equal(denied.status, 403);
  });
});

test('chat: #general and session channels work and broadcast over WS', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const att = jar();
    const attUser = await devLogin(base, ATT, 'attendee', att);

    const ws = await wsConnect(base, att.cookie);
    try {
      ws.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
      await ws.waitFor((m) => m.type === 'joined');

      const post = await call(base, `/api/events/${slug}/channels/general/messages`, {
        method: 'POST',
        body: { text: 'hello' },
        jar: att,
      });
      assert.equal(post.status, 201);
      const msg = await post.json();
      assert.equal(msg.text, 'hello');
      assert.equal(msg.author, attUser.name || attUser.email.split('@')[0]);

      const broadcastMsg = await ws.waitFor((m) => m.type === 'chat:message');
      assert.equal(broadcastMsg.payload.message.id, msg.id);

      const sessionPost = await call(base, `/api/events/${slug}/channels/session-s1/messages`, {
        method: 'POST',
        body: { text: 'room question' },
        jar: att,
      });
      assert.equal(sessionPost.status, 201);

      const generalList = await (await call(base, `/api/events/${slug}/channels/general/messages`, { jar: att })).json();
      assert.ok(generalList.some((m) => m.id === msg.id));
      assert.ok(!generalList.some((m) => m.channel !== 'general'));

      const sessionList = await (
        await call(base, `/api/events/${slug}/channels/session-s1/messages`, { jar: att })
      ).json();
      assert.ok(sessionList.some((m) => m.text === 'room question'));

      const badChannel = await call(base, `/api/events/${slug}/channels/lobby/messages`, {
        method: 'POST',
        body: { text: 'x' },
        jar: att,
      });
      assert.equal(badChannel.status, 400);

      // Channels are shape-validated only: an unused session channel is
      // created on demand and returns an empty history.
      const unused = await call(base, `/api/events/${slug}/channels/session-nope/messages`, {
        method: 'POST',
        body: { text: 'first!' },
        jar: att,
      });
      assert.equal(unused.status, 201);
      const unusedList = await (
        await call(base, `/api/events/${slug}/channels/session-nope/messages`, { jar: att })
      ).json();
      assert.equal(unusedList.length, 1);
      assert.equal(unusedList[0].text, 'first!');

      const anon = await fetch(`${base}/api/events/${slug}/channels/general/messages`);
      assert.equal(anon.status, 401);

      const blank = await call(base, `/api/events/${slug}/channels/general/messages`, {
        method: 'POST',
        body: { text: '  ' },
        jar: att,
      });
      assert.equal(blank.status, 400);
    } finally {
      ws.close();
    }
  });
});

test('poc pages are served without auth', async () => {
  await withServer(createApp({ pool }), async (base) => {
    for (const page of ['/play.html', '/bigscreen.html', '/chat.html', '/js/quiz.js', '/js/chat.js']) {
      const res = await fetch(`${base}${page}`);
      assert.equal(res.status, 200, `${page} served`);
    }
  });
});
