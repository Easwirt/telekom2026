import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { createPool } from '../db.js';
import { runMigrations } from '../migrate.js';
import { resolveTestDbUrl } from './db-url.js';
import { loadEventConfigFile } from '../seed.js';
import { uploadDir } from '../routes/maps.js';

// npm test runs on the host; docker compose exposes the db on localhost:<DB_PORT>.
process.env.DATABASE_URL ||= resolveTestDbUrl();
process.env.AUTH_DEV_LOGIN = '1'; // enables the dev-only ?t= clock override
// Uploaded materials go to a throwaway dir so tests never touch ./uploads.
process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'evvy-speaker-'));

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

function fileForm({ title = 'Notes', kind = 'doc', sessionId, name = 'notes.txt', type = 'text/plain', content = 'hello', extra = {} } = {}) {
  const form = new FormData();
  form.append('title', title);
  form.append('kind', kind);
  if (sessionId) form.append('session_id', sessionId);
  if (kind !== 'link') form.append('file', new Blob([content], { type }), name);
  for (const [key, value] of Object.entries(extra)) form.append(key, value);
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

// Links a config speaker id to a fresh speaker account; returns the jar.
async function linkSpeaker(base, adminJar, speakerId, email) {
  const res = await call(base, `/api/events/tech-forward/speaker-links`, {
    method: 'PUT',
    body: { speakerId, email },
    jar: adminJar,
  });
  assert.equal(res.status, 200, `speaker-links ${speakerId} -> ${email} succeeded`);
  const jarHandle = jar();
  await devLogin(base, email, jarHandle);
  return jarHandle;
}

async function wipe() {
  await pool.query('delete from materials');
  await pool.query('delete from users');
  // PATCH tests write profile fields onto the shared seed speakers, and the
  // test DB outlives this suite (the config round-trip test deep-compares
  // tech-forward against public/event.js) — restore the seed values.
  for (const sp of loadEventConfigFile().speakers) {
    await pool.query(
      `update speakers set bio = $3, role = $4, photo_url = $5
        where event_id = (select id from events where slug = $1) and id = $2`,
      ['tech-forward', sp.id, sp.bio ?? null, sp.role ?? null, sp.photo_url ?? null]
    );
  }
}

test('speaker: every protected route answers 401 unauthenticated; the public list is open', async () => {
  await wipe();
  await withServer(createApp({ pool }), async (base) => {
    for (const [method, path] of [
      ['PUT', '/api/events/tech-forward/speaker-links'],
      ['GET', '/api/events/tech-forward/me/speaker'],
      ['PATCH', '/api/events/tech-forward/me/speaker'],
      ['GET', '/api/events/tech-forward/me/materials'],
      ['POST', '/api/events/tech-forward/materials'],
      ['DELETE', '/api/events/tech-forward/materials/00000000-0000-0000-0000-000000000000'],
    ]) {
      const res = await call(base, path, { method, body: method === 'GET' ? undefined : {} });
      assert.equal(res.status, 401, `${method} ${path} is 401 without a session`);
    }
    const list = await call(base, '/api/events/tech-forward/materials');
    assert.equal(list.status, 200);
    assert.deepEqual(await list.json(), []);
    // Unknown event 404s for both public and authenticated calls.
    const missing = await call(base, '/api/events/no-such-event/materials');
    assert.equal(missing.status, 404);
  });
});

test('speaker-links: admin-only linking creates a speaker account and re-linking moves it', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      // The admin account must exist first: the very first user of an empty
      // table is always promoted to admin (see auth.js).
      const admin = jar();
      await devLogin(base, 't20.admin@example.com', admin);
      const attendee = jar();
      await devLogin(base, 't20.att@example.com', attendee);
      assert.equal(
        (await call(base, '/api/events/tech-forward/speaker-links', {
          method: 'PUT',
          body: { speakerId: 's1', email: 't20.x@example.com' },
          jar: attendee,
        })).status,
        403,
        'only admins may link speakers'
      );

      assert.equal(
        (await call(base, '/api/events/no-such-event/speaker-links', {
          method: 'PUT', body: { speakerId: 's1', email: 't20.x@example.com' }, jar: admin,
        })).status,
        404
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/speaker-links', {
          method: 'PUT', body: { speakerId: 'nope', email: 't20.x@example.com' }, jar: admin,
        })).status,
        400,
        'unknown config speaker is rejected'
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/speaker-links', {
          method: 'PUT', body: { speakerId: 's1', email: 'not-an-email' }, jar: admin,
        })).status,
        400
      );

      const ok = await call(base, '/api/events/tech-forward/speaker-links', {
        method: 'PUT',
        body: { speakerId: 's1', email: 't20.spk1@example.com' },
        jar: admin,
      });
      assert.equal(ok.status, 200);
      const linked = await ok.json();
      assert.equal(linked.speaker_id, 's1');
      assert.equal(linked.user.role, 'speaker');

      // The account can log in and sees the s1 profile.
      const spk = jar();
      await devLogin(base, 't20.spk1@example.com', spk);
      assert.equal((await call(base, '/api/events/tech-forward/me/speaker', { jar: spk })).status, 200);

      // Re-linking the same account to another speaker moves the link.
      const moved = await call(base, '/api/events/tech-forward/speaker-links', {
        method: 'PUT',
        body: { speakerId: 's2', email: 't20.spk1@example.com' },
        jar: admin,
      });
      assert.equal(moved.status, 200);
      assert.equal((await moved.json()).speaker_id, 's2');
      const { rows } = await pool.query(
        `select speaker_id from speaker_users su join users u on u.id = su.user_id
          where u.email = 't20.spk1@example.com'`
      );
      assert.deepEqual(rows.map((r) => r.speaker_id), ['s2']);

      // An existing attendee account is upgraded to the speaker role.
      await devLogin(base, 't20.upgrade@example.com', jar());
      const up = await call(base, '/api/events/tech-forward/speaker-links', {
        method: 'PUT',
        body: { speakerId: 's1', email: 't20.upgrade@example.com' },
        jar: admin,
      });
      assert.equal((await up.json()).user.role, 'speaker');
    });
  } finally {
    await wipe();
  }
});

test('me/speaker: profile + assigned sessions with room and route link; own record only', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't20.admin@example.com', admin);
      const attendee = jar();
      await devLogin(base, 't20.att@example.com', attendee);

      assert.equal((await call(base, '/api/events/tech-forward/me/speaker', { jar: attendee })).status, 403);

      // A speaker role without a link has nothing to show.
      const loose = jar();
      await devLogin(base, 't20.loose@example.com', loose, 'speaker');
      assert.equal((await call(base, '/api/events/tech-forward/me/speaker', { jar: loose })).status, 404);

      const spk = await linkSpeaker(base, admin, 's1', 't20.s1@example.com');
      const res = await call(base, '/api/events/tech-forward/me/speaker', { jar: spk });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.speaker.id, 's1');
      assert.equal(data.speaker.name, 'Sofia Marchetti');
      // s1 speaks in the keynote (main) and the closing session (task 32 demo
      // event) — a linked speaker still only ever sees their own sessions.
      assert.deepEqual(data.sessions.map((s) => s.id), ['main', 'closing']);
      const session = data.sessions[0];
      assert.equal(session.id, 'main');
      assert.equal(session.room.id, 'aurel');
      assert.equal(session.room.name, 'Aurel Main Hall');
      assert.equal(session.room.floor, 'Ground');
      assert.equal(session.route_url, '/map.html?e=tech-forward&to=aurel');

      // PATCH updates the own record only; a stray `id` is ignored entirely.
      const patched = await call(base, '/api/events/tech-forward/me/speaker', {
        method: 'PATCH',
        body: { bio: 'hello from s1', role: 'Chief Keynoter', id: 's2' },
        jar: spk,
      });
      assert.equal(patched.status, 200);
      const after = await (await call(base, '/api/events/tech-forward/me/speaker', { jar: spk })).json();
      assert.equal(after.speaker.bio, 'hello from s1');
      assert.equal(after.speaker.role, 'Chief Keynoter');
      assert.equal(after.speaker.id, 's1', 'id field cannot retarget the update');
      const untouched = await pool.query(
        `select bio from speakers where event_id = (select id from events where slug = 'tech-forward') and id = 's2'`
      );
      assert.notEqual(untouched.rows[0].bio, 'hello from s2', 's2 was never modified');

      // Another speaker's id in speaker_id is a 403.
      assert.equal(
        (await call(base, '/api/events/tech-forward/me/speaker', {
          method: 'PATCH', body: { bio: 'hijack', speaker_id: 's2' }, jar: spk,
        })).status,
        403
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/me/speaker', {
          method: 'PATCH', body: { bio: 'hijack' }, jar: attendee,
        })).status,
        403
      );

      // Invalid values are 400.
      assert.equal(
        (await call(base, '/api/events/tech-forward/me/speaker', {
          method: 'PATCH', body: { photo_url: 'javascript:alert(1)' }, jar: spk,
        })).status,
        400
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/me/speaker', {
          method: 'PATCH', body: { bio: 'x'.repeat(4001) }, jar: spk,
        })).status,
        400
      );
    });
  } finally {
    await wipe();
  }
});

test('materials upload: speaker-of-session rule, allow-list and size limit', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't20.admin@example.com', admin);
      const staff = jar();
      await devLogin(base, 't20.staff@example.com', staff, 'staff');
      const attendee = jar();
      await devLogin(base, 't20.att@example.com', attendee);
      const s1 = await linkSpeaker(base, admin, 's1', 't20.s1@example.com'); // speaks in "main"
      const s2 = await linkSpeaker(base, admin, 's2', 't20.s2@example.com'); // speaks in "b1"

      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', { method: 'POST', form: fileForm({ sessionId: 'main' }) })).status,
        401,
        'upload needs a session'
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', { method: 'POST', form: fileForm({ sessionId: 'main' }), jar: attendee })).status,
        403,
        'attendees cannot upload'
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', { method: 'POST', form: fileForm({ sessionId: 'b1' }), jar: s1 })).status,
        403,
        's1 does not speak in b1'
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', { method: 'POST', form: fileForm({ sessionId: 'nope' }), jar: s2 })).status,
        400,
        'unknown session is a 400'
      );

      // The real owner uploads fine; the file lands on disk with a random name.
      const ok = await call(base, '/api/events/tech-forward/materials', {
        method: 'POST',
        form: fileForm({ title: 'Breakout deck', kind: 'slides', sessionId: 'b1', name: 'deck.pptx', type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', content: 'PK\x03\x04' }),
        jar: s2,
      });
      assert.equal(ok.status, 201);
      const created = await ok.json();
      assert.equal(created.speaker_id, 's2');
      assert.equal(created.session_id, 'b1');
      assert.match(created.url, /^\/uploads\/mat-[0-9a-f]+\.pptx$/);
      const stored = join(uploadDir(), created.url.replace('/uploads/', ''));
      assert.equal((await stat(stored)).isFile(), true);
      assert.ok(!created.url.includes('deck.pptx'), 'stored names are random, never the original');
      await readFile(stored); // and readable

      // Admin/staff may upload into any session.
      for (const org of [admin, staff]) {
        const res = await call(base, '/api/events/tech-forward/materials', {
          method: 'POST',
          form: fileForm({ sessionId: 'main', extra: { speaker_id: 's1' } }),
          jar: org,
        });
        assert.equal(res.status, 201);
        assert.equal((await res.json()).speaker_id, 's1', 'organizers attribute to a speaker');
      }
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', {
          method: 'POST', form: fileForm({ sessionId: 'main', extra: { speaker_id: 'nope' } }), jar: admin,
        })).status,
        400,
        'unknown attribution target is rejected'
      );

      // Allow-list: extension, MIME type and their agreement are all checked.
      for (const bad of [
        { name: 'evil.html', type: 'text/html' },
        { name: 'evil.exe', type: 'application/octet-stream' },
        { name: 'swapped.txt', type: 'application/pdf' }, // MIME must match the extension
        { name: 'swapped2.pdf', type: 'text/plain' },
        { name: 'noext', type: 'text/plain' },
      ]) {
        const res = await call(base, '/api/events/tech-forward/materials', {
          method: 'POST',
          form: fileForm({ sessionId: 'b1', name: bad.name, type: bad.type }),
          jar: s2,
        });
        assert.equal(res.status, 400, `${bad.name} (${bad.type}) is rejected`);
      }

      // Size limit: 10 MB + 1 byte.
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', {
          method: 'POST',
          form: fileForm({ sessionId: 'b1', content: 'x'.repeat(10 * 1024 * 1024 + 1) }),
          jar: s2,
        })).status,
        400
      );

      // Link materials carry a URL instead of a file.
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', {
          method: 'POST', form: fileForm({ kind: 'link', sessionId: 'b1' }), jar: s2,
        })).status,
        400,
        'a link without a URL is rejected'
      );
      const link = await call(base, '/api/events/tech-forward/materials', {
        method: 'POST',
        form: fileForm({ kind: 'link', sessionId: 'b1', title: 'Demo repo', extra: { url: 'https://example.com/deck' } }),
        jar: s2,
      });
      assert.equal(link.status, 201);
      assert.equal((await link.json()).url, 'https://example.com/deck');
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', {
          method: 'POST',
          form: fileForm({ kind: 'link', sessionId: 'b1', extra: { url: 'javascript:alert(1)' } }),
          jar: s2,
        })).status,
        400,
        'only http(s) links are accepted'
      );

      // Validation of the small fields.
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', {
          method: 'POST', form: fileForm({ sessionId: 'b1', extra: { visible_from: 'whenever' } }), jar: s2,
        })).status,
        400
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', {
          method: 'POST', form: fileForm({ sessionId: 'b1', title: '' }), jar: s2,
        })).status,
        400
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials', {
          method: 'POST', form: fileForm({ sessionId: 'b1', kind: 'video' }), jar: s2,
        })).status,
        400
      );
    });
  } finally {
    await wipe();
  }
});

test('public materials list: filters and the after_session gate with the dev clock', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't20.admin@example.com', admin);
      const s2 = await linkSpeaker(base, admin, 's2', 't20.s2@example.com');

      await call(base, '/api/events/tech-forward/materials', {
        method: 'POST',
        form: fileForm({ title: 'Now doc', sessionId: 'b1' }),
        jar: s2,
      });
      await call(base, '/api/events/tech-forward/materials', {
        method: 'POST',
        form: fileForm({ title: 'After deck', sessionId: 'b1', extra: { visible_from: 'after_session' } }),
        jar: s2,
      });
      await call(base, '/api/events/tech-forward/materials', {
        method: 'POST',
        form: fileForm({ title: 'Other session doc', sessionId: 'main', extra: { speaker_id: 's1' } }),
        jar: admin,
      });

      // b1 ends at 12:00 on the event date; "after deck" is hidden before that.
      const before = await (await call(base, '/api/events/tech-forward/materials?session=b1')).json();
      assert.deepEqual(before.map((m) => m.title), ['Now doc'], 'after_session stays hidden before the session ends');

      const after = await (await call(base, '/api/events/tech-forward/materials?session=b1&t=12:00')).json();
      assert.deepEqual(after.map((m) => m.title), ['Now doc', 'After deck'], '…and appears once the clock passes the end');

      const stillBefore = await (await call(base, '/api/events/tech-forward/materials?session=b1&t=11:59')).json();
      assert.deepEqual(stillBefore.map((m) => m.title), ['Now doc']);

      const bySpeaker = await (await call(base, '/api/events/tech-forward/materials?speaker=s1&t=12:00')).json();
      assert.deepEqual(bySpeaker.map((m) => m.title), ['Other session doc']);

      const everything = await (await call(base, '/api/events/tech-forward/materials?t=12:00')).json();
      assert.equal(everything.length, 3);

      assert.equal((await call(base, '/api/events/tech-forward/materials?session=nope')).status, 404);
      assert.equal((await call(base, '/api/events/tech-forward/materials?speaker=nope')).status, 404);
      assert.equal((await call(base, '/api/events/no-such-event/materials')).status, 404);

      // Public items expose safe fields only.
      assert.deepEqual(
        Object.keys(before[0]).sort(),
        ['created_at', 'id', 'kind', 'session_id', 'session_title', 'speaker_id', 'speaker_name', 'title', 'url', 'visible_from']
      );
      assert.equal(before[0].session_title, "Hands-on: AI agents that don't break");
      assert.equal(before[0].speaker_name, 'Jonas Weber');
    });
  } finally {
    await wipe();
  }
});

test('me/materials and downloads: owners see hidden items; files are never text/html', async () => {
  try {
    await wipe();
    await withServer(createApp({ pool }), async (base) => {
      const admin = jar();
      await devLogin(base, 't20.admin@example.com', admin);
      const s2 = await linkSpeaker(base, admin, 's2', 't20.s2@example.com');
      const s1 = await linkSpeaker(base, admin, 's1', 't20.s1@example.com');

      const made = await call(base, '/api/events/tech-forward/materials', {
        method: 'POST',
        form: fileForm({ title: 'Hidden notes', sessionId: 'b1', extra: { visible_from: 'after_session' } }),
        jar: s2,
      });
      assert.equal(made.status, 201);
      const material = await made.json();

      // The owner's list shows the hidden item; the public one does not.
      const mine = await (await call(base, '/api/events/tech-forward/me/materials', { jar: s2 })).json();
      assert.deepEqual(mine.map((m) => m.title), ['Hidden notes']);
      const pub = await (await call(base, '/api/events/tech-forward/materials?session=b1')).json();
      assert.deepEqual(pub, []);
      // A fellow speaker does not see it in their management list either.
      const other = await (await call(base, '/api/events/tech-forward/me/materials', { jar: s1 })).json();
      assert.deepEqual(other, []);
      // The admin sees everything.
      const adminList = await (await call(base, '/api/events/tech-forward/me/materials', { jar: admin })).json();
      assert.equal(adminList.length, 1);

      // Downloads: text/plain, attachment, never text/html.
      const dl = await fetch(`${base}${material.url}`);
      assert.equal(dl.status, 200);
      assert.equal(dl.headers.get('content-type'), 'text/plain; charset=utf-8');
      assert.match(dl.headers.get('content-disposition') ?? '', /attachment/);
      assert.equal(await dl.text(), 'hello');

      // Images stay inline (map uploads share this route).
      const pngRes = await call(base, '/api/events/tech-forward/materials', {
        method: 'POST',
        form: fileForm({ title: 'Photo', kind: 'doc', sessionId: 'b1', name: 'pic.png', type: 'image/png', content: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }),
        jar: s2,
      });
      const png = await pngRes.json();
      const pngDl = await fetch(`${base}${png.url}`);
      assert.equal(pngDl.headers.get('content-disposition'), null, 'images are not forced to download');

      // Deletion: owner yes, other speaker no, admin yes.
      assert.equal(
        (await call(base, `/api/events/tech-forward/materials/${png.id}`, { method: 'DELETE', jar: s1 })).status,
        403
      );
      assert.equal(
        (await call(base, `/api/events/tech-forward/materials/${png.id}`, { method: 'DELETE', jar: s2 })).status,
        200
      );
      await assert.rejects(stat(join(uploadDir(), png.url.replace('/uploads/', ''))), 'the file is removed from disk');

      assert.equal(
        (await call(base, `/api/events/tech-forward/materials/${material.id}`, { method: 'DELETE', jar: admin })).status,
        200,
        'admins may delete anything'
      );
      assert.equal(
        (await call(base, `/api/events/tech-forward/materials/${material.id}`, { method: 'DELETE', jar: admin })).status,
        404
      );
      assert.equal(
        (await call(base, '/api/events/tech-forward/materials/not-a-uuid', { method: 'DELETE', jar: admin })).status,
        404
      );
      // Both files of this test are gone from disk (earlier tests may leave
      // theirs in the shared throwaway dir).
      for (const url of [material.url, png.url]) {
        await assert.rejects(
          stat(join(uploadDir(), url.replace('/uploads/', ''))),
          'deleted materials leave no files behind'
        );
      }
    });
  } finally {
    await wipe();
  }
});

test('speaker: materials and users are empty after the suite', async () => {
  await wipe();
  await rm(process.env.UPLOAD_DIR, { recursive: true, force: true });
  const mats = await pool.query('select count(*)::int as count from materials');
  const users = await pool.query('select count(*)::int as count from users');
  assert.equal(mats.rows[0].count, 0, 'tests leave no materials behind');
  assert.equal(users.rows[0].count, 0, 'tests leave no users behind');
  await pool.end();
});
