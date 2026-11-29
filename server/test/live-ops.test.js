// Live operations tests (task 22): Q&A moderation (pending/hidden/answered,
// speaker-less moderation gate, moderation switch), the staff-only chat
// channel, issue reports with ops notifications, the staff dashboard,
// staff assignments and the staff-only instructions page.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { attachWs } from '../ws.js';
import { loadEventConfigFile } from '../seed.js';
import { importEventConfig } from '../services/eventConfig.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

const pool = createPool();
await runMigrations(pool);

const rand = randomUUID().slice(0, 8);
const slug = `liveops-${rand}`;
const ADMIN = `admin-${rand}@liveops.test`;
const STAFF1 = `staff1-${rand}@liveops.test`;
const STAFF2 = `staff2-${rand}@liveops.test`;
const ATT = `att-${rand}@liveops.test`;
const SPK = `spk-${rand}@liveops.test`;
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

const admin = jar();
const staff1 = jar();
const staff2 = jar();
const att = jar();
const spk = jar();

after(async () => {
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, STAFF1, STAFF2, ATT, SPK]]);
  await pool.end();
});

test('setup: roles are created', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const a = await devLogin(base, ADMIN, 'admin', admin);
    assert.equal(a.role, 'admin');
    assert.equal((await devLogin(base, STAFF1, 'staff', staff1)).role, 'staff');
    assert.equal((await devLogin(base, STAFF2, 'staff', staff2)).role, 'staff');
    assert.equal((await devLogin(base, ATT, 'attendee', att)).role, 'attendee');
    assert.equal((await devLogin(base, SPK, 'speaker', spk)).role, 'speaker');
  });
});

test('questions: default moderation off -> attendee question is approved and public', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const created = await call(base, `/api/events/${slug}/questions`, {
      method: 'POST', body: { text: 'Public question?', session_id: 'b1' }, jar: att,
    });
    assert.equal(created.status, 201);
    const q = await created.json();
    assert.equal(q.status, 'approved');

    const anonList = await fetch(`${base}/api/events/${slug}/questions`);
    assert.equal(anonList.status, 401, 'questions list requires sign-in');
  });
});

test('moderation switch: attendee cannot toggle, admin can, and pending questions start hidden', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const state = await call(base, `/api/events/${slug}/moderation`, { jar: staff1 });
    assert.equal(state.status, 200);
    assert.deepEqual(await state.json(), { enabled: false });

    const denied = await call(base, `/api/events/${slug}/moderation`, {
      method: 'PUT', body: { enabled: true }, jar: att,
    });
    assert.equal(denied.status, 403);

    const bad = await call(base, `/api/events/${slug}/moderation`, {
      method: 'PUT', body: { enabled: 'yes' }, jar: admin,
    });
    assert.equal(bad.status, 400);

    const on = await call(base, `/api/events/${slug}/moderation`, {
      method: 'PUT', body: { enabled: true }, jar: admin,
    });
    assert.equal(on.status, 200);
    assert.deepEqual(await on.json(), { enabled: true });

    // New questions now start pending.
    const created = await call(base, `/api/events/${slug}/questions`, {
      method: 'POST', body: { text: 'Moderated question?', session_id: 'b1' }, jar: att,
    });
    assert.equal(created.status, 201);
    const q = await created.json();
    assert.equal(q.status, 'pending');
    assert.equal(q.text, 'Moderated question?');

    // The public list hides it from attendees and speakers...
    const attList = await (await call(base, `/api/events/${slug}/questions`, { jar: att })).json();
    assert.ok(!attList.some((item) => item.id === q.id), 'pending question hidden from attendees');
    const spkList = await (await call(base, `/api/events/${slug}/questions`, { jar: spk })).json();
    assert.ok(!spkList.some((item) => item.id === q.id), 'pending question hidden from speakers');
    // ...but staff and admin see it.
    const staffList = await (await call(base, `/api/events/${slug}/questions`, { jar: staff1 })).json();
    const stored = staffList.find((item) => item.id === q.id);
    assert.ok(stored, 'pending question visible to staff');
    assert.equal(stored.status, 'pending');

    // Authors still see their own pending question in /questions/mine.
    const mine = await (await call(base, `/api/events/${slug}/questions/mine`, { jar: att })).json();
    assert.ok(mine.some((item) => item.id === q.id), 'own pending question in /mine');
    const spkMine = await (await call(base, `/api/events/${slug}/questions/mine`, { jar: spk })).json();
    assert.deepEqual(spkMine, []);

    // WS: the event room hears only a content-free moderation signal.
    const wsAtt = await wsConnect(base, att.cookie);
    try {
      wsAtt.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
      await wsAtt.waitFor((m) => m.type === 'joined');
      const second = await call(base, `/api/events/${slug}/questions`, {
        method: 'POST', body: { text: 'Second moderated?' }, jar: att,
      });
      assert.equal(second.status, 201);
      const signal = await wsAtt.waitFor((m) => m.type === 'question:moderation');
      assert.ok(signal.payload.id, 'moderation signal carries the id');
      assert.equal(signal.payload.text, undefined, 'moderation signal leaks no text');
    } finally {
      wsAtt.close();
    }
  });
});

test('patch question: staff approves/answers; attendee gets 403; validation enforced', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const list = await (await call(base, `/api/events/${slug}/questions`, { jar: staff1 })).json();
    const pending = list.find((q) => q.status === 'pending');
    assert.ok(pending, 'pending question from the previous test');

    // Wrong role first.
    const denied = await call(base, `/api/events/${slug}/questions/${pending.id}`, {
      method: 'PATCH', body: { status: 'hidden' }, jar: att,
    });
    assert.equal(denied.status, 403);
    const anon = await fetch(`${base}/api/events/${slug}/questions/${pending.id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'hidden' }),
    });
    assert.equal(anon.status, 401);

    // Bad requests.
    const badStatus = await call(base, `/api/events/${slug}/questions/${pending.id}`, {
      method: 'PATCH', body: { status: 'nope' }, jar: admin,
    });
    assert.equal(badStatus.status, 400);
    const badId = await call(base, `/api/events/${slug}/questions/not-a-uuid`, {
      method: 'PATCH', body: { status: 'hidden' }, jar: admin,
    });
    assert.equal(badId.status, 400);
    const empty = await call(base, `/api/events/${slug}/questions/${pending.id}`, {
      method: 'PATCH', body: {}, jar: admin,
    });
    assert.equal(empty.status, 400);
    const missing = await call(base, `/api/events/${slug}/questions/${randomUUID()}`, {
      method: 'PATCH', body: { status: 'approved' }, jar: admin,
    });
    assert.equal(missing.status, 404);

    // Approve, then answer.
    const approved = await call(base, `/api/events/${slug}/questions/${pending.id}`, {
      method: 'PATCH', body: { status: 'approved' }, jar: staff1,
    });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json()).status, 'approved');

    const answered = await call(base, `/api/events/${slug}/questions/${pending.id}`, {
      method: 'PATCH', body: { status: 'answered', answer: 'Yes, at noon.' }, jar: admin,
    });
    assert.equal(answered.status, 200);
    const answeredBody = await answered.json();
    assert.equal(answeredBody.status, 'answered');
    assert.equal(answeredBody.answer, 'Yes, at noon.');

    // Answered questions are public again (with the answer).
    const attList = await (await call(base, `/api/events/${slug}/questions`, { jar: att })).json();
    const pub = attList.find((item) => item.id === pending.id);
    assert.ok(pub, 'answered question visible to attendees');
    assert.equal(pub.answer, 'Yes, at noon.');

    // Hide: staff sees it, attendees do not.
    const hidden = await call(base, `/api/events/${slug}/questions/${pending.id}`, {
      method: 'PATCH', body: { status: 'hidden' }, jar: staff1,
    });
    assert.equal(hidden.status, 200);
    const attList2 = await (await call(base, `/api/events/${slug}/questions`, { jar: att })).json();
    assert.ok(!attList2.some((item) => item.id === pending.id), 'hidden question gone for attendees');
    const staffList2 = await (await call(base, `/api/events/${slug}/questions`, { jar: staff1 })).json();
    assert.equal(staffList2.find((item) => item.id === pending.id)?.status, 'hidden');
  });
});

test('WebSocket: attendees receive question:update with the answer when staff answers', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const q = await (await call(base, `/api/events/${slug}/questions`, {
      method: 'POST', body: { text: 'WS answered?' }, jar: att,
    })).json(); // still pending (moderation on)
    const staffList = await (await call(base, `/api/events/${slug}/questions`, { jar: admin })).json();
    const pending = staffList.find((item) => item.id === q.id);
    assert.ok(pending);

    const wsAtt = await wsConnect(base, att.cookie);
    try {
      wsAtt.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
      await wsAtt.waitFor((m) => m.type === 'joined');
      const res = await call(base, `/api/events/${slug}/questions/${pending.id}`, {
        method: 'PATCH', body: { status: 'approved' }, jar: admin,
      });
      assert.equal(res.status, 200);
      const msg = await wsAtt.waitFor((m) => m.type === 'question:update');
      assert.equal(msg.payload.question.id, pending.id);
      assert.equal(msg.payload.question.status, 'approved');
    } finally {
      wsAtt.close();
    }
  });
});

test('chat: staff channel is staff/admin only', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const attRead = await call(base, `/api/events/${slug}/channels/staff/messages`, { jar: att });
    assert.equal(attRead.status, 403);
    const spkWrite = await call(base, `/api/events/${slug}/channels/staff/messages`, {
      method: 'POST', body: { text: 'let me in' }, jar: spk,
    });
    assert.equal(spkWrite.status, 403);
    const anon = await fetch(`${base}/api/events/${slug}/channels/staff/messages`);
    assert.equal(anon.status, 401);

    const ok = await call(base, `/api/events/${slug}/channels/staff/messages`, {
      method: 'POST', body: { text: 'Doors B at 10:00' }, jar: staff1,
    });
    assert.equal(ok.status, 201);
    const list = await (await call(base, `/api/events/${slug}/channels/staff/messages`, { jar: admin })).json();
    assert.ok(list.some((m) => m.text === 'Doors B at 10:00'));

    // Existing channels stay untouched.
    const general = await call(base, `/api/events/${slug}/channels/general/messages`, {
      method: 'POST', body: { text: 'hello everyone' }, jar: att,
    });
    assert.equal(general.status, 201);
  });
});

test('issues: anyone reports, only staff/admin read and triage; assignment notifies', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const created = await call(base, `/api/events/${slug}/issues`, {
      method: 'POST', body: { kind: 'room', room_id: 'a', text: 'Projector dead' }, jar: att,
    });
    assert.equal(created.status, 201);
    const issue = await created.json();
    assert.equal(issue.status, 'open');
    assert.equal(issue.kind, 'room');

    const badKind = await call(base, `/api/events/${slug}/issues`, {
      method: 'POST', body: { kind: 'catering', text: 'x' }, jar: att,
    });
    assert.equal(badKind.status, 400);
    const noText = await call(base, `/api/events/${slug}/issues`, {
      method: 'POST', body: { kind: 'tech' }, jar: att,
    });
    assert.equal(noText.status, 400);
    const anonPost = await fetch(`${base}/api/events/${slug}/issues`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'tech', text: 'x' }),
    });
    assert.equal(anonPost.status, 401);

    // Reading is staff/admin only.
    const attList = await call(base, `/api/events/${slug}/issues`, { jar: att });
    assert.equal(attList.status, 403);
    const anonList = await fetch(`${base}/api/events/${slug}/issues`);
    assert.equal(anonList.status, 401);

    const staffList = await call(base, `/api/events/${slug}/issues`, { jar: staff1 });
    assert.equal(staffList.status, 200);
    const rows = await staffList.json();
    const stored = rows.find((r) => r.id === issue.id);
    assert.ok(stored, 'staff sees the reported issue');
    assert.equal(stored.reporter, ATT.split('@')[0]);

    // Triage: acknowledge + assign -> 'ops' notification for the assignee.
    const patch = await call(base, `/api/events/${slug}/issues/${issue.id}`, {
      method: 'PATCH', body: { status: 'ack', assigned_to: null }, jar: staff1,
    });
    assert.equal(patch.status, 200);

    const { rows: staffRows } = await pool.query('select id from users where email = $1', [STAFF2]);
    const staff2Id = staffRows[0].id;
    const assign = await call(base, `/api/events/${slug}/issues/${issue.id}`, {
      method: 'PATCH', body: { assigned_to: staff2Id }, jar: admin,
    });
    assert.equal(assign.status, 200);
    assert.equal((await assign.json()).assigned_to, staff2Id);
    const { rows: notifs } = await pool.query(
      `select kind, title from notifications where user_id = $1 and event_id = (select id from events where slug = $2)`,
      [staff2Id, slug]
    );
    assert.ok(notifs.some((n) => n.kind === 'ops' && /assigned/i.test(n.title)), 'ops notification on assignment');

    const badAssignee = await call(base, `/api/events/${slug}/issues/${issue.id}`, {
      method: 'PATCH', body: { assigned_to: randomUUID() }, jar: admin,
    });
    assert.equal(badAssignee.status, 400);
    const attPatch = await call(base, `/api/events/${slug}/issues/${issue.id}`, {
      method: 'PATCH', body: { status: 'resolved' }, jar: att,
    });
    assert.equal(attPatch.status, 403);
  });
});

test('staff dashboard: staff/admin only, carries now/next, issues, checkpoints', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const denied = await call(base, `/api/events/${slug}/staff/dashboard`, { jar: att });
    assert.equal(denied.status, 403);
    const anon = await fetch(`${base}/api/events/${slug}/staff/dashboard`);
    assert.equal(anon.status, 401);

    const res = await call(base, `/api/events/${slug}/staff/dashboard`, { jar: staff2 });
    assert.equal(res.status, 200);
    const dash = await res.json();
    assert.equal(dash.event.slug, slug);
    assert.ok(Array.isArray(dash.now), 'now list');
    assert.ok(Array.isArray(dash.next), 'next list');
    assert.ok(Array.isArray(dash.checkpoints), 'checkpoints list');
    assert.ok(Array.isArray(dash.announcements), 'staff announcements list');
    assert.equal(typeof dash.open_issues, 'number');
    assert.ok(dash.next.length > 0, 'seeded sessions appear as upcoming');
    assert.ok(dash.checkpoints.length === 0 || 'capacity' in dash.checkpoints[0]);
  });
});

test('staff assignments: admin writes, staff reads own, others 403', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const { rows: [staff1User] } = await pool.query('select id from users where email = $1', [STAFF1]);
    const { rows: [staff2User] } = await pool.query('select id from users where email = $1', [STAFF2]);

    const deniedWrite = await call(base, `/api/events/${slug}/staff/assignments`, {
      method: 'PUT', body: { assignments: [] }, jar: staff1,
    });
    assert.equal(deniedWrite.status, 403);
    const deniedRead = await call(base, `/api/events/${slug}/staff/assignments`, { jar: att });
    assert.equal(deniedRead.status, 403);

    const put = await call(base, `/api/events/${slug}/staff/assignments`, {
      method: 'PUT',
      body: {
        assignments: [
          { user_id: staff1User.id, title: 'Room captain — Congress Hall', room_id: 'congress', notes: 'Radio channel 2' },
          { user_id: staff2User.id, title: 'Entrance backup' },
        ],
      },
      jar: admin,
    });
    assert.equal(put.status, 200);
    const all = await put.json();
    assert.equal(all.length, 2);

    // staff1 sees only their own duty.
    const mine = await (await call(base, `/api/events/${slug}/staff/assignments`, { jar: staff1 })).json();
    assert.equal(mine.length, 1);
    assert.equal(mine[0].title, 'Room captain — Congress Hall');
    assert.equal(mine[0].room_id, 'congress');

    const unknownUser = await call(base, `/api/events/${slug}/staff/assignments`, {
      method: 'PUT',
      body: { assignments: [{ user_id: randomUUID(), title: 'Ghost duty' }] },
      jar: admin,
    });
    assert.equal(unknownUser.status, 400);
    const noTitle = await call(base, `/api/events/${slug}/staff/assignments`, {
      method: 'PUT',
      body: { assignments: [{ user_id: staff1User.id, title: '' }] },
      jar: admin,
    });
    assert.equal(noTitle.status, 400);
  });
});

test('staff instructions: admin writes staff-only blocks, public endpoint hides them', async () => {
  await withServer(createApp({ pool }), async (base) => {
    const deniedWrite = await call(base, `/api/events/${slug}/staff/instructions`, {
      method: 'PUT',
      body: { title: 'X', blocks: [{ type: 'text', text: 'nope' }] },
      jar: staff1,
    });
    assert.equal(deniedWrite.status, 403);
    const deniedRead = await call(base, `/api/events/${slug}/staff/instructions`, { jar: att });
    assert.equal(deniedRead.status, 403);

    const before = await (await call(base, `/api/events/${slug}/staff/instructions`, { jar: admin })).json();
    assert.deepEqual(before.blocks, [], 'no instructions yet');

    const put = await call(base, `/api/events/${slug}/staff/instructions`, {
      method: 'PUT',
      body: {
        title: 'Radio rules',
        blocks: [
          { type: 'heading', text: 'Radio rules' },
          { type: 'list', items: ['Channel 2 for rooms', 'Channel 9 for tech'] },
        ],
      },
      jar: admin,
    });
    assert.equal(put.status, 200);
    const saved = await put.json();
    assert.equal(saved.title, 'Radio rules');
    assert.equal(saved.blocks.length, 2);

    const staffRead = await (await call(base, `/api/events/${slug}/staff/instructions`, { jar: staff2 })).json();
    assert.equal(staffRead.title, 'Radio rules');
    assert.equal(staffRead.blocks[1].items[0], 'Channel 2 for rooms');

    // The public pages endpoint must not leak staff-only pages…
    const anonPage = await fetch(`${base}/api/events/${slug}/pages/staff-instructions`);
    assert.equal(anonPage.status, 404);
    const attPage = await call(base, `/api/events/${slug}/pages/staff-instructions`, { jar: att });
    assert.equal(attPage.status, 404);
    // …while the admin pages API still serves them.
    const adminPage = await call(base, `/api/admin/events/${slug}/pages/staff-instructions`, { jar: admin });
    assert.equal(adminPage.status, 200);
    assert.equal((await adminPage.json()).title, 'Radio rules');

    const badBlocks = await call(base, `/api/events/${slug}/staff/instructions`, {
      method: 'PUT', body: { title: 'Empty', blocks: [] }, jar: admin,
    });
    assert.equal(badBlocks.status, 400);
  });
});
