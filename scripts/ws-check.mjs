// WS smoke check (task 06). Logs in a fresh attendee and admin via the dev
// backdoor, connects to /ws with the attendee cookie, joins the event room,
// posts an announcement as admin and expects the `announcement` frame within
// 5 seconds — prints "announcement" and exits 0 on success.
//
// Usage: node scripts/ws-check.mjs   (honours B / APP_PORT, defaults to 8080)
import WebSocket from 'ws';

const B = process.env.B ?? `http://localhost:${process.env.APP_PORT ?? 8080}`;

async function login(email, role) {
  const res = await fetch(`${B}/api/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, role }),
  });
  if (!res.ok) throw new Error(`dev-login ${email} failed: ${res.status}`);
  const raw = res.headers.getSetCookie().find((c) => c.startsWith('evvy_sid='));
  if (!raw) throw new Error('no session cookie from dev-login');
  return raw.split(';')[0];
}

async function main() {
  const attCookie = await login(`ws-check-${process.pid}@example.com`, 'attendee');
  const adminCookie = await login(`ws-check-admin-${process.pid}@example.com`, 'admin');

  const events = await (await fetch(`${B}/api/events`, { headers: { cookie: attCookie } })).json();
  if (!events.length) throw new Error('no published events');
  const slug = (events.find((e) => e.slug === 'tech-forward') ?? events[0]).slug;

  const ws = new WebSocket(B.replace(/^http/, 'ws') + '/ws', { headers: { cookie: attCookie } });
  const timeout = setTimeout(() => {
    console.error('ws-check: timed out waiting for announcement');
    process.exit(1);
  }, 5000);

  ws.on('error', (err) => {
    clearTimeout(timeout);
    console.error('ws-check: connection failed:', err.message);
    process.exit(1);
  });

  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'joined') {
      fetch(`${B}/api/events/${slug}/announcements`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ title: 'ws-check', body: 'ping' }),
      }).catch((err) => {
        clearTimeout(timeout);
        console.error('ws-check: announcement POST failed:', err.message);
        process.exit(1);
      });
    }
    if (msg.type === 'announcement') {
      clearTimeout(timeout);
      console.log('announcement');
      ws.close();
      process.exit(0);
    }
  });

  ws.on('open', () => {
    ws.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
  });
}

main().catch((err) => {
  console.error('ws-check failed:', err.message);
  process.exit(1);
});
