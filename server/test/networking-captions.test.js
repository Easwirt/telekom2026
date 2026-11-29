// Networking & live captions tests (task 23): public meetup list with member
// counts only, create/join/leave roles + capacity, privacy-correct members
// (profile_visible + to_regclass guard), caption roles + seq + WS broadcast,
// translation via the fast model (fetch stub) with cache, LLM outage fallback,
// and the scripted demo transcript (SSE). Runs against the evvy_test DB.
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
const slug = `cap-${rand}`;
const ADMIN = `admin-${rand}@cap.test`;
const ATT1 = `att1-${rand}@cap.test`;
const ATT2 = `att2-${rand}@cap.test`;
const STAFF = `staff-${rand}@cap.test`;
const SPEAKER = `speaker-${rand}@cap.test`;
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

// Reads an SSE response until event:end (or the stream/body timer ends).
// Returns parsed {event, data} events in order.
async function readSse(res, { maxMs = 20_000 } = {}) {
  const events = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const timer = setTimeout(() => reader.cancel().catch(() => {}), maxMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = { data: null };
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event: ')) ev.event = line.slice(7).trim();
          else if (line.startsWith('data: ')) ev.data = line.slice(6);
        }
        if (ev.event) {
          events.push(ev);
          if (ev.event === 'end') return events;
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return events;
}

after(async () => {
  // Safety net if the guard test ever crashed between rename and restore.
  await pool.query(`do $$ begin
    if to_regclass('public.user_prefs_cap_bak') is not null then
      drop table if exists user_prefs;
      alter table user_prefs_cap_bak rename to user_prefs;
    end if; end $$`);
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, ATT1, ATT2, STAFF, SPEAKER]]);
  await pool.end();
});

test('meetups: public list, create roles, join/leave, capacity, filter', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att1 = jar();
    await devLogin(base, ATT1, 'attendee', att1);
    const att2 = jar();
    await devLogin(base, ATT2, 'attendee', att2);
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);
    const speaker = jar();
    await devLogin(base, SPEAKER, 'speaker', speaker);

    // Public: list + create require nothing/an appropriate role.
    const anonList = await fetch(`${base}/api/events/${slug}/meetups`);
    assert.equal(anonList.status, 200);
    assert.deepEqual(await anonList.json(), []);

    const anonCreate = await call(base, `/api/events/${slug}/meetups`, {
      method: 'POST',
      body: { title: 'x', kind: 'interest' },
    });
    assert.equal(anonCreate.status, 401);

    const badKind = await call(base, `/api/events/${slug}/meetups`, {
      method: 'POST',
      body: { title: 'x', kind: 'party' },
      jar: att1,
    });
    assert.equal(badKind.status, 400);

    // Attendee creates an interest group; creator auto-joins.
    const created = await call(base, `/api/events/${slug}/meetups`, {
      method: 'POST',
      body: { title: 'Board games', topic: 'offline games', kind: 'interest' },
      jar: att1,
    });
    assert.equal(created.status, 201);
    const meetup = await created.json();
    assert.equal(meetup.member_count, 1);
    assert.equal(meetup.joined, true);

    // Attendees cannot host lunch/networking spots; staff can.
    const attLunch = await call(base, `/api/events/${slug}/meetups`, {
      method: 'POST',
      body: { title: 'Pizza table', kind: 'lunch' },
      jar: att1,
    });
    assert.equal(attLunch.status, 403);
    const spkNetworking = await call(base, `/api/events/${slug}/meetups`, {
      method: 'POST',
      body: { title: 'Founders corner', kind: 'networking' },
      jar: speaker,
    });
    assert.equal(spkNetworking.status, 403);
    const staffLunch = await call(base, `/api/events/${slug}/meetups`, {
      method: 'POST',
      body: { title: 'Vegan table', kind: 'lunch', room_id: 'canteen', starts: '12:00' },
      jar: staff,
    });
    assert.equal(staffLunch.status, 201);

    const badRoom = await call(base, `/api/events/${slug}/meetups`, {
      method: 'POST',
      body: { title: 'Ghost room', kind: 'networking', room_id: 'nope' },
      jar: staff,
    });
    assert.equal(badRoom.status, 400);

    // Public list still works without login and shows counts only.
    const list = await (await fetch(`${base}/api/events/${slug}/meetups`)).json();
    assert.ok(list.some((m) => m.title === 'Board games'));
    assert.equal(list.find((m) => m.title === 'Vegan table').room_id, 'canteen');
    for (const row of list) {
      assert.equal(typeof row.member_count, 'number');
      assert.equal(row.members, undefined, 'member identities are never in the public list');
    }

    // Join/leave: capacity is enforced (the creator counts as member #1),
    // repeats are idempotent.
    const capped = await call(base, `/api/events/${slug}/meetups`, {
      method: 'POST',
      body: { title: 'Tiny circle', kind: 'interest', capacity: 2 },
      jar: speaker,
    });
    assert.equal(capped.status, 201);
    const tiny = await capped.json();

    const join1 = await call(base, `/api/events/${slug}/meetups/${tiny.id}/join`, { method: 'POST', body: {}, jar: att1 });
    assert.equal(join1.status, 200);
    assert.equal((await join1.json()).member_count, 2);

    const join2 = await call(base, `/api/events/${slug}/meetups/${tiny.id}/join`, { method: 'POST', body: {}, jar: att2 });
    assert.equal(join2.status, 409);

    const rejoin = await call(base, `/api/events/${slug}/meetups/${tiny.id}/join`, { method: 'POST', body: {}, jar: att1 });
    assert.equal(rejoin.status, 200, 'joining twice is a no-op, not an error');

    const leave = await call(base, `/api/events/${slug}/meetups/${tiny.id}/join`, { method: 'DELETE', jar: att1 });
    assert.equal(leave.status, 200);
    assert.equal((await leave.json()).member_count, 1);
    const leaveAgain = await call(base, `/api/events/${slug}/meetups/${tiny.id}/join`, { method: 'DELETE', jar: att1 });
    assert.equal(leaveAgain.status, 200, 'leaving twice is a no-op');

    const anonJoin = await fetch(`${base}/api/events/${slug}/meetups/${tiny.id}/join`, { method: 'POST' });
    assert.equal(anonJoin.status, 401);

    const unknownJoin = await call(base, `/api/events/${slug}/meetups/${randomUUID()}/join`, {
      method: 'POST',
      body: {},
      jar: att1,
    });
    assert.equal(unknownJoin.status, 404);

    // Kind filter.
    const lunches = await (await fetch(`${base}/api/events/${slug}/meetups?kind=lunch`)).json();
    assert.deepEqual(lunches.map((m) => m.kind), ['lunch']);
  });
});

test('meetups: members list is privacy-correct (profile_visible + to_regclass guard)', async () => {
  await withServer(async (base) => {
    const att1 = jar();
    await devLogin(base, ATT1, 'attendee', att1);
    const att2 = jar();
    await devLogin(base, ATT2, 'attendee', att2);
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);

    const created = await call(base, `/api/events/${slug}/meetups`, {
      method: 'POST',
      body: { title: 'Chess club', kind: 'interest' },
      jar: att1,
    });
    const chess = await created.json();
    await call(base, `/api/events/${slug}/meetups/${chess.id}/join`, { method: 'POST', body: {}, jar: att2 });

    const anon = await fetch(`${base}/api/events/${slug}/meetups/${chess.id}/members`);
    assert.equal(anon.status, 401);

    // Both members keep their profile private by default.
    let data = await (await call(base, `/api/events/${slug}/meetups/${chess.id}/members`, { jar: staff })).json();
    assert.deepEqual(data.members, []);
    assert.equal(data.hidden_count, 2);

    // att2 opts into a visible profile -> named, att1 stays hidden.
    await call(base, '/api/me/prefs', { method: 'PUT', body: { profile_visible: true }, jar: att2 });
    data = await (await call(base, `/api/events/${slug}/meetups/${chess.id}/members`, { jar: staff })).json();
    assert.equal(data.members.length, 1);
    assert.equal(data.members[0].name, ATT2.split('@')[0]);
    assert.deepEqual(Object.keys(data.members[0]).sort(), ['id', 'name'], 'no emails, nothing else leaks');
    assert.equal(data.hidden_count, 1);

    // task 16 absent -> the to_regclass guard hides everyone.
    await pool.query('alter table user_prefs rename to user_prefs_cap_bak');
    try {
      data = await (await call(base, `/api/events/${slug}/meetups/${chess.id}/members`, { jar: staff })).json();
      assert.deepEqual(data.members, [], 'without user_prefs everyone is treated as hidden');
      assert.equal(data.hidden_count, 2);
    } finally {
      await pool.query('alter table user_prefs_cap_bak rename to user_prefs');
    }
  });
});

test('captions: roles enforced, seq increments, WS broadcast, public read with after', async () => {
  await withServer(async (base) => {
    const att1 = jar();
    const attUser = await devLogin(base, ATT1, 'attendee', att1);
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);
    const speaker = jar();
    await devLogin(base, SPEAKER, 'speaker', speaker);

    const anon = await call(base, `/api/events/${slug}/captions`, {
      method: 'POST',
      body: { sessionId: 'b1', lang: 'en', text: 'x' },
    });
    assert.equal(anon.status, 401);
    const denied = await call(base, `/api/events/${slug}/captions`, {
      method: 'POST',
      body: { sessionId: 'b1', lang: 'en', text: 'x' },
      jar: att1,
    });
    assert.equal(denied.status, 403, 'attendees cannot post captions');

    const badSession = await call(base, `/api/events/${slug}/captions`, {
      method: 'POST',
      body: { sessionId: 'does-not-exist', lang: 'en', text: 'x' },
      jar: staff,
    });
    assert.equal(badSession.status, 400);

    const first = await call(base, `/api/events/${slug}/captions`, {
      method: 'POST',
      body: { sessionId: 'b1', lang: 'en', text: 'Hello world' },
      jar: speaker,
    });
    assert.equal(first.status, 201);
    assert.equal((await first.json()).seq, 1);

    const second = await call(base, `/api/events/${slug}/captions`, {
      method: 'POST',
      body: { sessionId: 'b1', lang: 'en', text: 'Second line' },
      jar: staff,
    });
    assert.equal(second.status, 201);
    assert.equal((await second.json()).seq, 2);

    // Public read (no cookie): full list, then after=seq.
    const all = await fetch(`${base}/api/events/${slug}/captions?session=b1`);
    assert.equal(all.status, 200);
    const rows = await all.json();
    assert.deepEqual(rows.map((r) => r.seq), [1, 2]);
    assert.equal(rows[0].text, 'Hello world');

    const rest = await (await fetch(`${base}/api/events/${slug}/captions?session=b1&after=1`)).json();
    assert.deepEqual(rest.map((r) => r.seq), [2]);

    const noSession = await fetch(`${base}/api/events/${slug}/captions`);
    assert.equal(noSession.status, 400);

    // WS: the event room hears {type:'caption'}.
    const ws = await wsConnect(base, att1.cookie);
    try {
      await ws.waitFor((m) => m.type === 'hello');
      ws.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
      await ws.waitFor((m) => m.type === 'joined' && m.payload.room === `event:${slug}`);

      await call(base, `/api/events/${slug}/captions`, {
        method: 'POST',
        body: { sessionId: 'b1', lang: 'en', text: 'Live line' },
        jar: staff,
      });
      const msg = await ws.waitFor((m) => m.type === 'caption', 5000);
      assert.equal(msg.payload.caption.text, 'Live line');
      assert.equal(msg.payload.caption.seq, 3);
      assert.equal(msg.payload.caption.session_id, 'b1');
    } finally {
      ws.close();
    }
    assert.ok(attUser, 'ws connected with a real attendee session');
  });
});

test('captions: translation via fast model is cached; LLM outage falls back', async () => {
  await withServer(async (base) => {
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);

    const created = await call(base, `/api/events/${slug}/captions`, {
      method: 'POST',
      body: { sessionId: 'b2', lang: 'en', text: 'Welcome everyone' },
      jar: staff,
    });
    assert.equal(created.status, 201);

    // Stub the LLM HTTP call so the test never touches the network.
    const realFetch = globalThis.fetch;
    let llmCalls = 0;
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('/chat/completions')) {
        llmCalls++;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Ahoj všetci' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return realFetch(url, options);
    };
    try {
      const first = await (await fetch(`${base}/api/events/${slug}/captions?session=b2&lang=sk`)).json();
      assert.equal(first.length, 1);
      assert.equal(first[0].text, 'Ahoj všetci', 'translated on first request');
      assert.equal(first[0].translated, true);
      assert.equal(llmCalls, 1);

      const second = await (await fetch(`${base}/api/events/${slug}/captions?session=b2&lang=sk`)).json();
      assert.equal(second[0].text, 'Ahoj všetci');
      assert.equal(llmCalls, 1, 'second request is served from caption_translations');

      const { rows } = await pool.query(
        `select "text" from caption_translations where lang = 'sk'`
      );
      assert.deepEqual(rows.map((r) => r.text), ['Ahoj všetci']);

      // Same language as the caption: no translation call at all.
      await fetch(`${base}/api/events/${slug}/captions?session=b2&lang=en`);
      assert.equal(llmCalls, 1);
    } finally {
      globalThis.fetch = realFetch;
    }

    // LLM unavailable: the original text comes back with translated:false.
    const savedUrl = process.env.LLM_BASE_URL;
    delete process.env.LLM_BASE_URL;
    try {
      const out = await (await fetch(`${base}/api/events/${slug}/captions?session=b2&lang=de`)).json();
      assert.equal(out.length, 1);
      assert.equal(out[0].text, 'Welcome everyone', 'fallback keeps the original text');
      assert.equal(out[0].translated, false);
    } finally {
      process.env.LLM_BASE_URL = savedUrl;
    }
  });
});

test('captions: scripted demo transcript (SSE) is admin-only and stores 12 lines', async () => {
  process.env.CAPTION_DEMO_MS = '10';
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att1 = jar();
    await devLogin(base, ATT1, 'attendee', att1);

    const anon = await fetch(`${base}/api/events/${slug}/captions/stream-demo?session=lunch`);
    assert.equal(anon.status, 401);
    const denied = await fetch(`${base}/api/events/${slug}/captions/stream-demo?session=lunch`, {
      headers: { cookie: att1.cookie },
    });
    assert.equal(denied.status, 403, 'only admins start the demo feed');

    const res = await fetch(`${base}/api/events/${slug}/captions/stream-demo?session=lunch`, {
      headers: { cookie: admin.cookie },
    });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').startsWith('text/event-stream'));

    const events = await readSse(res);
    const captionEvents = events.filter((e) => e.event === 'caption');
    assert.equal(captionEvents.length, 12, 'fixed 12-line transcript');
    const seqs = captionEvents.map((e) => JSON.parse(e.data).caption.seq);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.equal(events.at(-1).event, 'end');

    const { rows } = await pool.query(
      `select seq, "text" from captions where event_id = (select id from events where slug = $1)
        and session_id = 'lunch' order by seq`,
      [slug]
    );
    assert.equal(rows.length, 12);
    assert.equal(rows[0].text, 'Welcome everyone, let us get started.');
    assert.equal(rows[11].text, 'Thank you — I am happy to take questions.');
  });
});
