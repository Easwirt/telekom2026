import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { resolveTestDbUrl } from './db-url.js';

// npm test runs on the host; docker compose exposes the db on localhost:<DB_PORT>.
process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1'; // dev login + ?t= clock override
// Photo uploads go to a throwaway dir so tests never touch ./uploads.
process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'evvy-feedback-'));

const pool = createPool();
await runMigrations(pool);

function jar() {
  return { cookie: '' };
}

async function call(base, path, { method = 'GET', body, jar: j, form } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (j?.cookie) headers.cookie = j.cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
    redirect: 'manual',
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

function photoForm({ name = 'shot.png', type = 'image/png', content = PNG_1X1, caption } = {}) {
  const form = new FormData();
  form.append('file', new Blob([content], { type }), name);
  if (caption !== undefined) form.append('caption', caption);
  return form;
}

async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}

async function devLogin(base, email, jarHandle, role) {
  const body = role ? { email, role } : { email };
  const res = await call(base, '/api/auth/dev-login', { method: 'POST', body, jar: jarHandle });
  assert.equal(res.status, 200, `dev-login for ${email} succeeded`);
  return (await res.json()).user;
}

// A 1x1 transparent PNG (valid magic bytes for the sniffing test).
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function wipe() {
  // children first — everything here hangs off users/events
  await pool.query('delete from ratings');
  await pool.query('delete from survey_responses');
  await pool.query('delete from photos');
  await pool.query('delete from recordings');
  await pool.query('delete from materials');
  await pool.query('delete from agenda_items');
  await pool.query('delete from speaker_users');
  await pool.query('delete from checkins');
  await pool.query('delete from registrations');
  await pool.query('delete from checkpoints where kind like \'session:%\'');
  await pool.query('delete from users');
}

test('feedback: protected routes answer 401 unauthenticated, public ones stay open', async () => {
  await withServer(createApp({ pool }), async (base) => {
    for (const [method, path, body] of [
      ['PUT', '/api/events/tech-forward/ratings/b1', { stars: 5 }],
      ['GET', '/api/events/tech-forward/ratings/mine', undefined],
      ['GET', '/api/events/tech-forward/feedback/summary', undefined],
      ['POST', '/api/events/tech-forward/survey', { answers: { nps: 9, liked: '', improve: '', return: true } }],
      ['GET', '/api/events/tech-forward/survey/results', undefined],
      ['GET', '/api/events/tech-forward/recap', undefined],
      ['POST', '/api/events/tech-forward/photos', {}],
      ['PATCH', '/api/events/tech-forward/photos/00000000-0000-0000-0000-000000000000', { status: 'approved' }],
      ['GET', '/api/events/tech-forward/photos/queue', undefined],
      ['PUT', '/api/events/tech-forward/recordings', { recordings: [] }],
    ]) {
      const res = await call(base, path, { method, body });
      assert.equal(res.status, 401, `${method} ${path} is 401 without a session`);
    }
    // public surface
    assert.equal((await call(base, '/api/events/tech-forward/recap/public')).status, 200);
    assert.equal((await call(base, '/api/events/tech-forward/photos')).status, 200);
    assert.equal((await call(base, '/api/events/no-such-event/recap/public')).status, 404);
  });
});

test('ratings: upsert is idempotent, 1..5 ints only, unknown session 404', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't24.admin@example.com', admin, 'admin');

      const put = await call(base, '/api/events/tech-forward/ratings/b1', {
        method: 'PUT',
        body: { stars: 5, comment: 'great' },
        jar: admin,
      });
      assert.equal(put.status, 200);
      const rated = await put.json();
      assert.equal(rated.stars, 5);
      assert.equal(rated.comment, 'great');

      // idempotent upsert: same row updated, never duplicated
      const again = await call(base, '/api/events/tech-forward/ratings/b1', {
        method: 'PUT',
        body: { stars: 4, comment: 'still good' },
        jar: admin,
      });
      assert.equal(again.status, 200);
      assert.equal((await again.json()).stars, 4);
      const mine = await (await call(base, '/api/events/tech-forward/ratings/mine', { jar: admin })).json();
      assert.equal(mine.length, 1);
      assert.equal(mine[0].comment, 'still good');

      for (const bad of [9, 0, 6, '5', 4.5, null, true]) {
        const res = await call(base, '/api/events/tech-forward/ratings/b1', {
          method: 'PUT',
          body: { stars: bad },
          jar: admin,
        });
        assert.equal(res.status, 400, `stars ${JSON.stringify(bad)} is 400`);
      }
      assert.equal(
        (await call(base, '/api/events/tech-forward/ratings/b1', { method: 'PUT', body: { stars: 5, comment: 42 }, jar: admin })).status,
        400
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/ratings/b1', { method: 'PUT', body: { stars: 5, comment: 'x'.repeat(2001) }, jar: admin })).status,
        400
      );

      assert.equal(
        (await call(base, '/api/events/tech-forward/ratings/nope', { method: 'PUT', body: { stars: 5 }, jar: admin })).status,
        404
      );
      assert.equal(
        (await call(base, '/api/events/no-such-event/ratings/b1', { method: 'PUT', body: { stars: 5 }, jar: admin })).status,
        404
      );

      // a second account rates independently
      const att = jar();
      await devLogin(base, 't24.rater@example.com', att, 'attendee');
      await call(base, '/api/events/tech-forward/ratings/b2', { method: 'PUT', body: { stars: 2 }, jar: att });
      const attMine = await (await call(base, '/api/events/tech-forward/ratings/mine', { jar: att })).json();
      assert.equal(attMine.length, 1);
      assert.equal(attMine[0].session_id, 'b2');
    });
  } finally {
    await wipe();
  }
});

test('summary: attendee 403, admin sees all, speaker only own sessions, comments anonymous', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't24.sum-admin@example.com', admin, 'admin');
      const att = jar();
      await devLogin(base, 't24.sum-att@example.com', att, 'attendee');

      await call(base, '/api/events/tech-forward/ratings/b1', {
        method: 'PUT',
        body: { stars: 5, comment: 'great' },
        jar: admin,
      });
      await call(base, '/api/events/tech-forward/ratings/b1', {
        method: 'PUT',
        body: { stars: 2, comment: 'too fast' },
        jar: att,
      });
      await call(base, '/api/events/tech-forward/ratings/b2', { method: 'PUT', body: { stars: 4 }, jar: att });

      // attendee: forbidden
      assert.equal((await call(base, '/api/events/tech-forward/feedback/summary', { jar: att })).status, 403);
      assert.equal(
        (await call(base, '/api/events/tech-forward/feedback/summary?session=b1', { jar: att })).status,
        403
      );

      // admin: single-session summary
      const one = await call(base, '/api/events/tech-forward/feedback/summary?session=b1', { jar: admin });
      assert.equal(one.status, 200);
      const oneBody = await one.json();
      assert.equal(oneBody.count, 2);
      assert.equal(oneBody.avg, 3.5);
      assert.equal(oneBody.distribution[5], 1);
      assert.equal(oneBody.distribution[2], 1);
      assert.equal(oneBody.comments.length, 2);
      assert.ok(!('user_id' in oneBody) && !('email' in oneBody));
      for (const c of oneBody.comments) {
        assert.ok(!('user_id' in c) && !('email' in c) && !('name' in c), 'comments carry no identity');
      }

      // admin: whole-event list
      const all = await call(base, '/api/events/tech-forward/feedback/summary', { jar: admin });
      assert.equal(all.status, 200);
      const allBody = await all.json();
      assert.equal(allBody.count, 3);
      assert.equal(allBody.sessions.length, 2);
      const b1 = allBody.sessions.find((s) => s.session_id === 'b1');
      assert.equal(b1.session_title, "Hands-on: AI agents that don't break");
      assert.equal(b1.count, 2);

      // unknown session
      assert.equal(
        (await call(base, '/api/events/tech-forward/feedback/summary?session=nope', { jar: admin })).status,
        404
      );

      // staff sees everything too
      const staff = jar();
      await devLogin(base, 't24.sum-staff@example.com', staff, 'staff');
      assert.equal((await call(base, '/api/events/tech-forward/feedback/summary', { jar: staff })).status, 200);

      // speaker s2 speaks in b1 + vip only
      await call(base, '/api/events/tech-forward/speaker-links', {
        method: 'PUT',
        body: { speakerId: 's2', email: 't24.sum-speaker@example.com' },
        jar: admin,
      });
      const speaker = jar();
      await devLogin(base, 't24.sum-speaker@example.com', speaker, 'speaker');
      const spAll = await call(base, '/api/events/tech-forward/feedback/summary', { jar: speaker });
      assert.equal(spAll.status, 200);
      const spBody = await spAll.json();
      // s2 speaks in b1 + vip; only b1 received ratings
      assert.deepEqual(spBody.sessions.map((s) => s.session_id), ['b1']);
      assert.ok(spBody.sessions.every((s) => ['b1', 'vip'].includes(s.session_id)), 'speaker sees only own sessions');
      // foreign session -> forbidden even though it exists
      assert.equal(
        (await call(base, '/api/events/tech-forward/feedback/summary?session=main', { jar: speaker })).status,
        403
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/feedback/summary?session=b1', { jar: speaker })).status,
        200
      );
    });
  } finally {
    await wipe();
  }
});

test('survey: strict validation, one response per user, admin-only results with safe CSV', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't24.surv-admin@example.com', admin, 'admin');
      const att = jar();
      await devLogin(base, 't24.surv-att@example.com', att, 'attendee');

      const good = { answers: { nps: 9, liked: '=1+1', improve: '', return: true } };
      assert.equal((await call(base, '/api/events/tech-forward/survey', { method: 'POST', body: good, jar: admin })).status, 200);
      assert.equal((await call(base, '/api/events/tech-forward/survey', { method: 'POST', body: good, jar: att })).status, 200);

      for (const [label, body] of [
        ['nps too big', { answers: { nps: 11, liked: '', improve: '', return: true } }],
        ['nps string', { answers: { nps: '9', liked: '', improve: '', return: true } }],
        ['nps missing', { answers: { liked: '', improve: '', return: true } }],
        ['return string', { answers: { nps: 9, liked: '', improve: '', return: 'yes' } }],
        ['liked number', { answers: { nps: 9, liked: 7, improve: '', return: true } }],
        ['liked too long', { answers: { nps: 9, liked: 'x'.repeat(2001), improve: '', return: true } }],
        ['answers missing', {}],
        ['answers array', { answers: [] }],
      ]) {
        const res = await call(base, '/api/events/tech-forward/survey', { method: 'POST', body, jar: att });
        assert.equal(res.status, 400, `${label} is 400`);
      }

      // upsert: re-answer replaces, still one row per user
      await call(base, '/api/events/tech-forward/survey', {
        method: 'POST',
        body: { answers: { nps: 3, liked: '', improve: '-rm -rf', return: false } },
        jar: att,
      });
      const { rows } = await pool.query('select user_id from survey_responses');
      assert.equal(rows.length, 2);

      // results: admin only
      assert.equal((await call(base, '/api/events/tech-forward/survey/results', { jar: att })).status, 403);
      const staff = jar();
      await devLogin(base, 't24.surv-staff@example.com', staff, 'staff');
      assert.equal((await call(base, '/api/events/tech-forward/survey/results', { jar: staff })).status, 403);

      const res = await call(base, '/api/events/tech-forward/survey/results', { jar: admin });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.count, 2);
      assert.equal(body.nps.distribution[9], 1);
      assert.equal(body.nps.distribution[3], 1);
      assert.equal(body.would_return.yes, 1);
      assert.equal(body.nps.promoters, 1);
      assert.equal(body.nps.detractors, 1);

      // CSV export: formula injection neutralised with a leading apostrophe
      const csv = await call(base, '/api/events/tech-forward/survey/results?format=csv', { jar: admin });
      assert.equal(csv.status, 200);
      assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
      const text = await csv.text();
      const lines = text.trim().split(/\r\n/);
      assert.equal(lines[0], 'nps,liked,improve,would_return');
      assert.equal(lines.length, 3, 'header + one row per response');
      assert.equal(lines.filter((line) => line.includes(`'=1+1`)).length, 1, 'liked cell neutralised');
      assert.equal(lines.filter((line) => line.includes(`'-rm -rf`)).length, 1, 'improve cell neutralised');
      // raw unsafe values never appear un-neutralised at a cell start
      assert.ok(!lines.slice(1).some((line) => /(^|,)=1\+1/.test(line)));
    });
  } finally {
    await wipe();
  }
});

test('photos: moderated pipeline — non-image 400, pending hidden, staff approves/hides', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const att = jar();
      await devLogin(base, 't24.photo@example.com', att, 'attendee');
      const staff = jar();
      await devLogin(base, 't24.photo-staff@example.com', staff, 'staff');

      // non-image payload (fake png) is rejected by the magic-byte sniff
      const fake = await call(base, '/api/events/tech-forward/photos', {
        method: 'POST',
        jar: att,
        form: photoForm({ content: 'definitely not an image' }),
      });
      assert.equal(fake.status, 400);

      // declared type must be an image
      const text = await call(base, '/api/events/tech-forward/photos', {
        method: 'POST',
        jar: att,
        form: photoForm({ name: 'notes.txt', type: 'text/plain', content: 'hello' }),
      });
      assert.equal(text.status, 400);

      // no file at all
      assert.equal(
        (await call(base, '/api/events/tech-forward/photos', { method: 'POST', jar: att, form: new FormData() })).status,
        400
      );

      // too big
      const big = await call(base, '/api/events/tech-forward/photos', {
        method: 'POST',
        jar: att,
        form: photoForm({ content: Buffer.alloc(5 * 1024 * 1024 + 1) }),
      });
      assert.equal(big.status, 400);

      // a real upload starts as pending
      const up = await call(base, '/api/events/tech-forward/photos', {
        method: 'POST',
        jar: att,
        form: photoForm({ caption: 'front row' }),
      });
      assert.equal(up.status, 201);
      const photo = await up.json();
      assert.equal(photo.status, 'pending');

      // attendee cannot moderate
      assert.equal(
        (await call(base, `/api/events/tech-forward/photos/${photo.id}`, { method: 'PATCH', body: { status: 'approved' }, jar: att })).status,
        403
      );
      // invalid status
      assert.equal(
        (await call(base, `/api/events/tech-forward/photos/${photo.id}`, { method: 'PATCH', body: { status: 'pending' }, jar: staff })).status,
        400
      );
      // unknown id
      assert.equal(
        (await call(base, '/api/events/tech-forward/photos/00000000-0000-0000-0000-000000000000', { method: 'PATCH', body: { status: 'approved' }, jar: staff })).status,
        404
      );

      // pending photos stay out of the public gallery and public recap
      const galleryBefore = await (await call(base, '/api/events/tech-forward/photos')).json();
      assert.equal(galleryBefore.length, 0);
      const pubBefore = await (await call(base, '/api/events/tech-forward/recap/public')).json();
      assert.equal(pubBefore.photos.length, 0);
      // ...but the uploader sees their own in their recap
      const mine = await (await call(base, '/api/events/tech-forward/recap', { jar: att })).json();
      assert.equal(mine.photos.length, 1);
      assert.equal(mine.photos[0].status, 'pending');

      // staff approve -> public
      const ok = await call(base, `/api/events/tech-forward/photos/${photo.id}`, {
        method: 'PATCH',
        body: { status: 'approved' },
        jar: staff,
      });
      assert.equal(ok.status, 200);
      const gallery = await (await call(base, '/api/events/tech-forward/photos')).json();
      assert.equal(gallery.length, 1);
      assert.equal(gallery[0].caption, 'front row');
      assert.match(gallery[0].url, /^\/uploads\//);
      const pub = await (await call(base, '/api/events/tech-forward/recap/public')).json();
      assert.equal(pub.photos.length, 1);

      // hide again -> gone from public surfaces
      await call(base, `/api/events/tech-forward/photos/${photo.id}`, { method: 'PATCH', body: { status: 'hidden' }, jar: staff });
      assert.equal((await (await call(base, '/api/events/tech-forward/photos')).json()).length, 0);

      // moderation queue shows everything with uploader names
      const queue = await (await call(base, '/api/events/tech-forward/photos/queue', { jar: staff })).json();
      assert.equal(queue.length, 1);
      assert.equal(queue[0].status, 'hidden');
      assert.equal(queue[0].uploader, 't24.photo@example.com');
      assert.equal((await call(base, '/api/events/tech-forward/photos/queue', { jar: att })).status, 403);
    });
  } finally {
    await wipe();
  }
});

test('recordings: admin-only, https-only urls, list is replaced wholesale', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't24.rec-admin@example.com', admin, 'admin');
      const staff = jar();
      await devLogin(base, 't24.rec-staff@example.com', staff, 'staff');

      // role wall
      assert.equal(
        (await call(base, '/api/events/tech-forward/recordings', { method: 'PUT', body: { recordings: [] }, jar: staff })).status,
        403
      );

      // validation
      for (const [label, body] of [
        ['http url', { recordings: [{ sessionId: 'b1', url: 'http://cdn.example.com/b1.mp4', title: 'B1' }] }],
        ['ftp url', { recordings: [{ sessionId: 'b1', url: 'ftp://cdn.example.com/b1.mp4', title: 'B1' }] }],
        ['garbage url', { recordings: [{ sessionId: 'b1', url: 'not a url', title: 'B1' }] }],
        ['no title', { recordings: [{ sessionId: 'b1', url: 'https://cdn.example.com/b1.mp4' }] }],
        ['unknown session', { recordings: [{ sessionId: 'nope', url: 'https://cdn.example.com/b1.mp4', title: 'B1' }] }],
        ['not a list', { recordings: { sessionId: 'b1' } }],
      ]) {
        const res = await call(base, '/api/events/tech-forward/recordings', { method: 'PUT', body, jar: admin });
        assert.equal(res.status, 400, `${label} is 400`);
      }

      const put = await call(base, '/api/events/tech-forward/recordings', {
        method: 'PUT',
        body: {
          recordings: [
            { sessionId: 'b1', url: 'https://cdn.example.com/b1.mp4', title: 'Breakout 1 recording' },
            { url: 'https://cdn.example.com/aftermovie.mp4', title: 'Aftermovie' },
          ],
        },
        jar: admin,
      });
      assert.equal(put.status, 200);
      const saved = (await put.json()).recordings;
      assert.equal(saved.length, 2);
      assert.equal(saved.find((r) => r.session_id === 'b1').session_title, "Hands-on: AI agents that don't break");

      // replacement semantics
      await call(base, '/api/events/tech-forward/recordings', {
        method: 'PUT',
        body: { recordings: [{ sessionId: 'main', url: 'https://cdn.example.com/main.mp4', title: 'Keynote' }] },
        jar: admin,
      });
      const att = jar();
      await devLogin(base, 't24.rec-att@example.com', att, 'attendee');
      const recap = await (await call(base, '/api/events/tech-forward/recap', { jar: att })).json();
      assert.equal(recap.recordings.length, 1);
      assert.equal(recap.recordings[0].title, 'Keynote');
      const pub = await (await call(base, '/api/events/tech-forward/recap/public')).json();
      assert.equal(pub.recordings.length, 1);
      assert.equal(pub.recordings[0].url, 'https://cdn.example.com/main.mp4');
    });
  } finally {
    await wipe();
  }
});

test('recap: attended (check-in) + bookmarked sessions, own ratings, materials, survey', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't24.recap-admin@example.com', admin, 'admin');
      const att = jar();
      await devLogin(base, 't24.recap-att@example.com', att, 'attendee');
      const staff = jar();
      await devLogin(base, 't24.recap-staff@example.com', staff, 'staff');

      // attendee registers and gets checked into session b1 by staff
      const reg = await call(base, '/api/events/tech-forward/register', { method: 'POST', body: {}, jar: att });
      assert.equal(reg.status, 201);
      const ticket = (await reg.json()).ticket_code;
      await call(base, '/api/events/tech-forward/checkins/session', {
        method: 'POST',
        body: { ticket_code: ticket, session_id: 'b1' },
        jar: staff,
      });

      // attendee bookmarks the keynote
      await call(base, '/api/events/tech-forward/agenda/main', { method: 'PUT', body: { plan: 'A' }, jar: att });
      // ...and rates b1
      await call(base, '/api/events/tech-forward/ratings/b1', { method: 'PUT', body: { stars: 4, comment: 'solid' }, jar: att });
      // ...and answers the survey
      await call(base, '/api/events/tech-forward/survey', {
        method: 'POST',
        body: { answers: { nps: 10, liked: 'everything', improve: '', return: true } },
        jar: att,
      });
      // admin uploads a link material for main
      await call(base, '/api/events/tech-forward/materials', {
        method: 'POST',
        body: { kind: 'link', title: 'Keynote slides', url: 'https://example.com/slides', session_id: 'main' },
        jar: admin,
      });

      const recap = await call(base, '/api/events/tech-forward/recap', { jar: att });
      assert.equal(recap.status, 200);
      const body = await recap.json();
      assert.equal(body.count, 2);
      const b1 = body.sessions.find((s) => s.id === 'b1');
      const main = body.sessions.find((s) => s.id === 'main');
      assert.ok(b1 && main, 'both sessions are listed');
      assert.equal(b1.attended, true);
      assert.equal(b1.bookmarked, false);
      assert.equal(main.bookmarked, true);
      assert.equal(main.attended, false);
      assert.equal(b1.my_rating.stars, 4);
      assert.equal(b1.my_rating.comment, 'solid');
      assert.equal(body.ratings.length, 1);
      assert.equal(body.survey.answers.nps, 10);
      assert.equal(body.materials.length, 1);
      assert.equal(body.materials[0].title, 'Keynote slides');
      assert.match(b1.share_url, /\/\?e=tech-forward&s=b1/);

      // an unrelated account sees none of it
      const other = jar();
      await devLogin(base, 't24.recap-other@example.com', other, 'attendee');
      const otherBody = await (await call(base, '/api/events/tech-forward/recap', { jar: other })).json();
      assert.equal(otherBody.count, 0);
      assert.deepEqual(otherBody.ratings, []);
      assert.equal(otherBody.survey, null);
      assert.equal(otherBody.photos.length, 0);

      // public recap: event summary + stats, but nothing private
      const pub = await (await call(base, '/api/events/tech-forward/recap/public')).json();
      assert.equal(pub.event.name, 'Tech Forward 2027 — Bratislava');
      assert.equal(pub.event.slug, 'tech-forward');
      assert.equal(pub.stats.sessions > 0, true);
      assert.equal(pub.materials.length, 1, 'public materials list matches the visible gate');
      assert.ok(!('survey' in pub) && !('ratings' in pub), 'public recap leaks nothing personal');
    });
  } finally {
    await wipe();
  }
});

test('feedback: users table is empty after the suite', async () => {
  await wipe();
  const { rows } = await pool.query('select count(*)::int as count from users');
  assert.equal(rows[0].count, 0, 'tests leave no users behind');
  await rm(process.env.UPLOAD_DIR, { recursive: true, force: true }).catch(() => {});
  await pool.end();
});
