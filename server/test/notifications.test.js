// Notifications & preferences tests (task 16): quiet-by-default prefs,
// targeted announcements with audience filtering, schedule-change hook,
// WS {type:'notification'} push, the notifyUsers contract, and the
// reminder sweep (agenda_items present via a temporary mock table, then
// dropped — the real table belongs to task 13).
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
import { notifyUsers, diffSchedule, summarizeChanges } from '../services/notify.js';
import { runReminderSweep } from '../services/reminders.js';
import { resolveTestDbUrl } from './db-url.js';

process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1';

const pool = createPool();
await runMigrations(pool);

const rand = randomUUID().slice(0, 8);
const slug = `notif-${rand}`;
const ADMIN = `admin-${rand}@notif.test`;
const ATT = `att-${rand}@notif.test`;
const STAFF = `staff-${rand}@notif.test`;
const SPEAKER = `speaker-${rand}@notif.test`;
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

after(async () => {
  // Restore the real agenda_items table (task 14) if the reminder test moved it aside.
  await restoreRealAgenda();
  await pool.query('delete from events where slug = $1', [slug]);
  await pool.query('delete from users where email = any($1)', [[ADMIN, ATT, STAFF, SPEAKER, `rem-${rand}@notif.test`]]);
  await pool.end();
});

test('prefs: defaults are quiet (general off, profile hidden), auth enforced', async () => {
  await withServer(async (base) => {
    const anon = await fetch(`${base}/api/me/prefs`);
    assert.equal(anon.status, 401);

    const att = jar();
    const user = await devLogin(base, ATT, 'attendee', att);
    const res = await call(base, '/api/me/prefs', { jar: att });
    assert.equal(res.status, 200);
    const prefs = await res.json();
    assert.deepEqual(prefs, {
      notify_schedule: true,
      notify_reminders: false,
      notify_workshops: true,
      notify_general: false,
      profile_visible: false,
    });
    assert.equal(user.role, 'attendee');
  });
});

test('prefs: PUT updates a subset, validates types, persists', async () => {
  await withServer(async (base) => {
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const bad = await call(base, '/api/me/prefs', {
      method: 'PUT',
      body: { notify_general: 'yes' },
      jar: att,
    });
    assert.equal(bad.status, 400);

    const ok = await call(base, '/api/me/prefs', {
      method: 'PUT',
      body: { notify_general: true, profile_visible: true },
      jar: att,
    });
    assert.equal(ok.status, 200);
    const updated = await ok.json();
    assert.equal(updated.notify_general, true);
    assert.equal(updated.profile_visible, true);
    assert.equal(updated.notify_reminders, false, 'untouched keys keep their value');

    const again = await (await call(base, '/api/me/prefs', { jar: att })).json();
    assert.equal(again.notify_general, true);
    assert.equal(again.notify_schedule, true);

    // reset for later tests in this file
    await call(base, '/api/me/prefs', { method: 'PUT', body: { notify_general: false, profile_visible: false }, jar: att });
  });
});

test('announcements: admin posts (201, audience all), attendee cannot (403)', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    const anon = await fetch(`${base}/api/events/${slug}/announcements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x' }),
    });
    assert.equal(anon.status, 401);

    const denied = await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'x', body: 'y' },
      jar: att,
    });
    assert.equal(denied.status, 403);

    const ok = await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'Doors open', body: 'Welcome', audience: 'all' },
      jar: admin,
    });
    assert.equal(ok.status, 201);
    const stored = await ok.json();
    assert.equal(stored.audience, 'all');

    const badAudience = await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'x', body: 'y', audience: 'nobody' },
      jar: admin,
    });
    assert.equal(badAudience.status, 400);

    const noTitle = await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { body: 'y' },
      jar: admin,
    });
    assert.equal(noTitle.status, 400);
  });
});

test('quiet by default: attendee gets no general notifications until opted in', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);

    await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'Quiet check', body: 'while opted out' },
      jar: admin,
    });
    let list = await (await call(base, `/api/events/${slug}/notifications`, { jar: att })).json();
    assert.ok(!list.some((n) => n.title === 'Quiet check'), 'general off by default: quiet');

    await call(base, '/api/me/prefs', { method: 'PUT', body: { notify_general: true }, jar: att });
    await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'Loud check', body: 'after opting in' },
      jar: admin,
    });
    list = await (await call(base, `/api/events/${slug}/notifications`, { jar: att })).json();
    assert.ok(list.some((n) => n.title === 'Loud check'), 'opted-in user receives the fan-out');
    assert.ok(!list.some((n) => n.title === 'Quiet check'), 'no retroactive delivery');
    assert.equal(list.find((n) => n.title === 'Loud check').kind, 'general');
  });
});

test('audience=staff is delivered to staff, never to attendees', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    // both opted in for general, so only the audience decides
    await call(base, '/api/me/prefs', { method: 'PUT', body: { notify_general: true }, jar: staff });

    await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'Staff briefing', body: 'heads up', audience: 'staff' },
      jar: admin,
    });

    const staffList = await (await call(base, `/api/events/${slug}/notifications`, { jar: staff })).json();
    assert.ok(staffList.some((n) => n.title === 'Staff briefing'), 'staff receives staff announcement');

    const attList = await (await call(base, `/api/events/${slug}/notifications`, { jar: att })).json();
    assert.ok(!attList.some((n) => n.title === 'Staff briefing'), 'attendee does not receive staff announcement');
  });
});

test('audience=registered/checked_in/speakers target the right users', async () => {
  await withServer(async (base) => {
    const admin = jar();
    const adminUser = await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    const speaker = jar();
    await devLogin(base, SPEAKER, 'speaker', speaker);
    for (const j of [att, speaker]) {
      await call(base, '/api/me/prefs', { method: 'PUT', body: { notify_general: true }, jar: j });
    }

    const { rows: [event] } = await pool.query('select id from events where slug = $1', [slug]);
    const attId = (await (await call(base, '/api/auth/me', { jar: att })).json()).user.id;
    // attendee is registered + checked in; speaker is neither
    await pool.query(
      `insert into registrations (event_id, user_id, ticket_code) values ($1, $2, $3)
       on conflict (event_id, user_id) do nothing`,
      [event.id, adminUser.id, `T-${rand}-A`]
    );
    await pool.query(
      `insert into registrations (event_id, user_id, ticket_code) values ($1, $2, $3)
       on conflict (event_id, user_id) do nothing`,
      [event.id, attId, `T-${rand}-B`]
    );
    // the event was created after the 050 backfill, so seed the entrance
    // checkpoint the way the check-in router does on first use
    await pool.query(
      `insert into checkpoints (event_id, name, kind) values ($1, 'Entrance', 'entrance')
       on conflict (event_id, name) do nothing`,
      [event.id]
    );
    await pool.query(
      `insert into checkins (registration_id, checkpoint_id)
       select r.id, c.id from registrations r, checkpoints c
        where r.event_id = $1 and r.user_id = $2 and c.event_id = $1 and c.kind = 'entrance'
        on conflict do nothing`,
      [event.id, attId]
    );

    await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'For the checked in', body: '', audience: 'checked_in' },
      jar: admin,
    });
    await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'For speakers', body: '', audience: 'speakers' },
      jar: admin,
    });

    const attList = await (await call(base, `/api/events/${slug}/notifications`, { jar: att })).json();
    assert.ok(attList.some((n) => n.title === 'For the checked in'), 'checked_in attendee receives it');
    assert.ok(!attList.some((n) => n.title === 'For speakers'), 'attendee is not a speaker');

    const speakerList = await (await call(base, `/api/events/${slug}/notifications`, { jar: speaker })).json();
    assert.ok(speakerList.some((n) => n.title === 'For speakers'), 'speaker receives speaker audience');
    assert.ok(!speakerList.some((n) => n.title === 'For the checked in'), 'speaker is not checked in');
  });
});

test('announcement listing filters by audience; organizers see everything', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    const staff = jar();
    await devLogin(base, STAFF, 'staff', staff);

    await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'Listing staff', body: '', audience: 'staff' },
      jar: admin,
    });

    const staffView = await (await call(base, `/api/events/${slug}/announcements`, { jar: staff })).json();
    assert.ok(staffView.some((a) => a.title === 'Listing staff'));

    const attView = await (await call(base, `/api/events/${slug}/announcements`, { jar: att })).json();
    assert.ok(!attView.some((a) => a.title === 'Listing staff'), 'attendee list hides staff announcements');

    const adminView = await (await call(base, `/api/events/${slug}/announcements`, { jar: admin })).json();
    assert.ok(adminView.some((a) => a.title === 'Listing staff'), 'admin sees all announcements');
  });
});

test('notifications: mark read (idempotent), owner-only, validation', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    await call(base, '/api/me/prefs', { method: 'PUT', body: { notify_general: true }, jar: att });
    await call(base, `/api/events/${slug}/announcements`, {
      method: 'POST',
      body: { title: 'Read me', body: '' },
      jar: admin,
    });
    const list = await (await call(base, `/api/events/${slug}/notifications`, { jar: att })).json();
    const target = list.find((n) => n.title === 'Read me');
    assert.ok(target && !target.read_at);

    const badId = await call(base, `/api/events/${slug}/notifications/not-a-uuid/read`, { method: 'POST', body: {}, jar: att });
    assert.equal(badId.status, 400);

    const first = await call(base, `/api/events/${slug}/notifications/${target.id}/read`, { method: 'POST', body: {}, jar: att });
    assert.equal(first.status, 200);
    assert.ok((await first.json()).read_at);

    const second = await call(base, `/api/events/${slug}/notifications/${target.id}/read`, { method: 'POST', body: {}, jar: att });
    assert.equal(second.status, 200, 'marking read twice is idempotent');

    // admin is not the owner of the attendee's notification
    const foreign = await call(base, `/api/events/${slug}/notifications/${target.id}/read`, { method: 'POST', body: {}, jar: admin });
    assert.equal(foreign.status, 404);

    const anon = await fetch(`${base}/api/events/${slug}/notifications`);
    assert.equal(anon.status, 401);
  });
});

test('schedule-changed: admin-only, diffs configs, respects notify_schedule', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    await devLogin(base, ATT, 'attendee', att);
    // attendee opts out of schedule change notifications
    await call(base, '/api/me/prefs', { method: 'PUT', body: { notify_schedule: false }, jar: att });

    const denied = await call(base, `/api/events/${slug}/notifications/schedule-changed`, {
      method: 'POST',
      body: {},
      jar: att,
    });
    assert.equal(denied.status, 403);

    const oldConfig = { sessions: [
      { id: 'main', title: 'Main program', start: '09:00', end: '11:00', room: 'aurel' },
      { id: 'b1', title: 'Breakout 1', start: '11:00', end: '12:00', room: 'congress' },
    ] };
    const newConfig = { sessions: [
      { id: 'main', title: 'Main program', start: '10:00', end: '12:00', room: 'aurel' },
      { id: 'b2', title: 'Breakout 2', start: '11:00', end: '12:00', room: 'g031' },
    ] };

    const noChange = await call(base, `/api/events/${slug}/notifications/schedule-changed`, {
      method: 'POST',
      body: { old: oldConfig, new: oldConfig },
      jar: admin,
    });
    assert.equal(noChange.status, 200);
    assert.equal((await noChange.json()).changed, false);

    const changed = await call(base, `/api/events/${slug}/notifications/schedule-changed`, {
      method: 'POST',
      body: { old: oldConfig, new: newConfig },
      jar: admin,
    });
    assert.equal(changed.status, 200);
    const report = await changed.json();
    assert.equal(report.changed, true);
    assert.ok(report.notified >= 1, 'users with notify_schedule=true were notified');

    const attList = await (await call(base, `/api/events/${slug}/notifications`, { jar: att })).json();
    assert.ok(!attList.some((n) => n.kind === 'schedule'), 'opted-out attendee receives no schedule notification');

    const adminList = await (await call(base, `/api/events/${slug}/notifications`, { jar: admin })).json();
    const sched = adminList.find((n) => n.kind === 'schedule');
    assert.ok(sched, 'admin (default prefs) receives the schedule change');
    assert.match(sched.body, /Main program moved 09:00–11:00 → 10:00–12:00/);
  });
});

test('WebSocket: notification arrives in the user room as {type:"notification"}', async () => {
  await withServer(async (base) => {
    const admin = jar();
    await devLogin(base, ADMIN, 'admin', admin);
    const att = jar();
    const user = await devLogin(base, ATT, 'attendee', att);
    await call(base, '/api/me/prefs', { method: 'PUT', body: { notify_general: true }, jar: att });

    const ws = await wsConnect(base, att.cookie);
    try {
      await ws.waitFor((m) => m.type === 'hello');
      ws.send(JSON.stringify({ type: 'join', room: `user:${user.id}` }));
      await ws.waitFor((m) => m.type === 'joined' && m.payload.room === `user:${user.id}`);

      await call(base, `/api/events/${slug}/announcements`, {
        method: 'POST',
        body: { title: 'WS push', body: 'live' },
        jar: admin,
      });

      const msg = await ws.waitFor((m) => m.type === 'notification', 5000);
      assert.equal(msg.payload.notification.title, 'WS push');
      assert.equal(msg.payload.notification.kind, 'general');
    } finally {
      ws.close();
    }
  });
});

test('notifyUsers contract: ops ignores prefs, unknown kind throws', async () => {
  await withServer(async (base) => {
    const att = jar();
    const user = await devLogin(base, ATT, 'attendee', att);
    // everything off (profile_visible is not a notification kind)
    await call(base, '/api/me/prefs', {
      method: 'PUT',
      body: { notify_general: false, notify_schedule: false, notify_workshops: false, notify_reminders: false },
      jar: att,
    });

    const created = await notifyUsers(
      pool,
      (await pool.query('select id::text as id from events where slug = $1', [slug])).rows[0].id,
      [user.id],
      { kind: 'ops', title: 'Doors closing', body: 'ops always reaches you', link: '/' }
    );
    assert.equal(created.length, 1);
    assert.equal(created[0].kind, 'ops');

    const list = await (await call(base, `/api/events/${slug}/notifications`, { jar: att })).json();
    assert.ok(list.some((n) => n.title === 'Doors closing'), 'ops is delivered with all prefs off');

    const eventId = (await pool.query('select id::text as id from events where slug = $1', [slug])).rows[0].id;
    await assert.rejects(() =>
      notifyUsers(pool, eventId, [user.id], { kind: 'nope', title: 'x' })
    );
  });
});

test('diffSchedule detects add/remove/time/room/rename changes', () => {
  const oldConfig = { sessions: [
    { id: 'a', title: 'Alpha', start: '09:00', end: '10:00', room: 'r1' },
    { id: 'b', title: 'Beta', start: '10:00', end: '11:00', room: 'r1' },
    { id: 'c', title: 'Gamma', start: '11:00', end: '12:00', room: 'r2' },
  ] };
  const newConfig = { sessions: [
    { id: 'a', title: 'Alpha', start: '09:30', end: '10:30', room: 'r9' },
    { id: 'b', title: 'Beta 2', start: '10:00', end: '11:00', room: 'r1' },
    { id: 'd', title: 'Delta', start: '13:00', end: '14:00', room: 'r1' },
  ] };
  const changes = diffSchedule(oldConfig, newConfig);
  const byId = (id) => changes.filter((c) => c.session_id === id);
  assert.deepEqual(byId('a').map((c) => c.type).sort(), ['room', 'time']);
  assert.deepEqual(byId('b').map((c) => c.type), ['renamed']);
  assert.deepEqual(byId('c').map((c) => c.type), ['removed']);
  assert.deepEqual(byId('d').map((c) => c.type), ['added']);
  assert.equal(diffSchedule(oldConfig, oldConfig).length, 0);
  assert.equal(diffSchedule(undefined, undefined).length, 0);
  const summary = summarizeChanges(changes);
  assert.match(summary, /moved 09:00–10:00 → 09:30–10:30/);
  assert.match(summary, /\+3 more/);
});

// agenda_items is a real table once task 14 is merged. The reminder test needs a
// controlled shape, so it moves the real table aside and restores it afterwards.
const AGENDA_BAK = 'agenda_items_notif_bak';
async function hideRealAgenda() {
  await pool.query(`do $$ begin
    if to_regclass('public.agenda_items') is not null and to_regclass('public.${AGENDA_BAK}') is null then
      alter table agenda_items rename to ${AGENDA_BAK};
    end if; end $$`);
}
async function restoreRealAgenda() {
  await pool.query(`do $$ begin
    if to_regclass('public.${AGENDA_BAK}') is not null then
      drop table if exists agenda_items;
      alter table ${AGENDA_BAK} rename to agenda_items;
    end if; end $$`);
}

test('reminder sweep: no-op without agenda_items, works with the mock table', async () => {
  await withServer(async (base) => {
    const att = jar();
    const user = await devLogin(base, ATT, 'attendee', att);
    await call(base, '/api/me/prefs', { method: 'PUT', body: { notify_reminders: true }, jar: att });
    const { rows: [event] } = await pool.query('select id::text as id from events where slug = $1', [slug]);

    await hideRealAgenda();
    // No agenda_items table -> clean no-op.
    const skipped = await runReminderSweep(pool);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.sent, 0);

    // Mock the task-13 shape: bookmarks with their own start timestamps.
    await pool.query(`
      create table agenda_items (
        event_id uuid not null,
        user_id uuid not null,
        session_id text not null,
        title text,
        starts_at timestamptz not null
      )`);
    try {
      // 9.5 minutes out so a slow sweep tick can never miss the window.
      const inNineHalf = new Date(Date.now() + 9.5 * 60_000);
      await pool.query(
        `insert into agenda_items (event_id, user_id, session_id, title, starts_at) values ($1, $2, 'b1', 'Breakout room session 1', $3)`,
        [event.id, user.id, inNineHalf]
      );

      const first = await runReminderSweep(pool);
      assert.equal(first.skipped, false);
      assert.equal(first.sent, 1, 'reminder created ~10 minutes before the bookmarked session');

      const second = await runReminderSweep(pool);
      assert.equal(second.sent, 0, 'dedupe: no second reminder for the same bookmark');

      // A user with reminders disabled gets nothing even when bookmarked.
      const other = `rem-${rand}@notif.test`;
      const otherJar = jar();
      const otherUser = await devLogin(base, other, 'attendee', otherJar);
      await pool.query(
        `insert into agenda_items (event_id, user_id, session_id, title, starts_at) values ($1, $2, 'b2', 'Breakout room session 2', $3)`,
        [event.id, otherUser.id, new Date(Date.now() + 9 * 60_000)]
      );
      const third = await runReminderSweep(pool);
      assert.equal(third.sent, 0, 'notify_reminders=false means no reminder');
    } finally {
      await pool.query('drop table if exists agenda_items');
      await restoreRealAgenda();
    }
  });
});
