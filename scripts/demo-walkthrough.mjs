/* Evvy demo walkthrough (task 32): drives the demo scenario's main pages per
   role in a real Chromium at phone width (390px) and saves screenshots to
   docs/screenshots/demo-*.png. Fails on: non-200 page loads, page errors,
   console errors and unexpected HTTP >= 400 responses (the guest
   "not signed in" probe GET /api/auth/me -> 401 is expected, like in
   scripts/smoke.mjs).

   Needs playwright + Chromium — install it INSIDE the playwright image,
   never into this repo:
     docker run --rm --network <compose-net> -e BASE=http://app:8080 \
       -v "$PWD":/w -w /w mcr.microsoft.com/playwright:v1.49.1-noble \
       sh -c 'npm i -s playwright@1.49.1 && node scripts/demo-walkthrough.mjs'
   Usage:
     node scripts/demo-walkthrough.mjs                       # localhost:$APP_PORT
     BASE=http://app:8080 node scripts/demo-walkthrough.mjs  # inside the net
*/
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const B = process.env.BASE ?? `http://localhost:${process.env.APP_PORT ?? 8080}`;
const S = process.env.SLUG ?? 'tech-forward';
const OUT = process.env.SHOTS_DIR ?? join(root, 'docs', 'screenshots');

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('playwright not installed — run it inside the playwright docker image (see file header)');
  process.exit(2);
}

const Q = `e=${encodeURIComponent(S)}&event=${encodeURIComponent(S)}`;

// The demo scenario's beats, one screenshot each: [file, path, role, prepare]
// Roles mirror docs/DEMO.md; guest = signed out (public pages).
const STEPS = [
  // Act 1 — discover & register
  ['demo-01-hub', '/hub.html', 'guest', null],
  ['demo-02-home-before', `/?${Q}&t=08:15`, 'guest', null],
  ['demo-03-register', `/register.html?${Q}`, 'attendee', null],
  // Act 2 — arrive: ticket, check-in, map / 3D route
  ['demo-04-map', `/map.html?${Q}&from=entrance&to=w101`, 'guest', null],
  ['demo-05-map3d', `/map3d.html?${Q}&from=entrance&to=w102`, 'guest', null],
  ['demo-06-room', `/room.html?${Q}&r=aurel`, 'guest', null],
  ['demo-07-scanner', `/scan.html?${Q}`, 'staff', null],
  // Act 3 — live session: Q&A, quiz/poll, captions, chat
  ['demo-08-live', `/live.html?${Q}&s=b1`, 'attendee', null],
  ['demo-09-play', `/play.html?${Q}`, 'attendee', null],
  ['demo-10-bigscreen', `/bigscreen.html?event=${encodeURIComponent(S)}`, 'guest', null],
  ['demo-11-captions', `/captions.html?${Q}&s=b1`, 'attendee', null],
  ['demo-12-chat', `/chat.html?${Q}`, 'attendee', null],
  ['demo-13-moderate', `/moderate.html?${Q}`, 'staff', null],
  // Act 4 — organizer
  ['demo-14-organizer', `/organizer.html?${Q}`, 'admin', null],
  ['demo-15-events-admin', `/events-admin.html?${Q}`, 'admin', null],
  ['demo-16-stats', `/stats.html?${Q}`, 'admin', null],
  ['demo-17-map-editor', `/map.html?${Q}&admin=1`, 'admin', null],
  // Act 5 — staff ops
  ['demo-18-staff-desk', `/staff.html?${Q}`, 'staff', null],
  ['demo-19-staff-portal', `/staff-portal.html?${Q}`, 'staff', null],
  // Act 6 — after the event: recap, replay, privacy
  ['demo-20-recap', `/recap.html?${Q}`, 'attendee', null],
  ['demo-21-replay', `/replay.html?${Q}&s=b1`, 'guest', null],
  ['demo-22-photos', `/recap.html?${Q}#gallery`, 'attendee', null],
  ['demo-23-privacy', `/privacy.html?${Q}`, 'attendee', null],
  // Act 7 — AI concierge + trip planner + pages
  ['demo-24-assistant', `/assistant.html?${Q}`, 'attendee', 'assistant'],
  ['demo-25-trip', `/trip.html?${Q}`, 'attendee', null],
  ['demo-26-page-faq', `/page.html?${Q}&slug=faq`, 'guest', null],
  ['demo-27-speaker', `/speaker.html?${Q}`, 'speaker', null],
  ['demo-28-transcribe', `/transcribe.html?${Q}`, 'staff', null],
  ['demo-29-agenda', `/?${Q}&t=11:05`, 'attendee', 'agenda'],
];

const failures = [];
const cookies = {};

async function devLogin(email, role) {
  const res = await fetch(`${B}/api/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, role }),
  });
  if (!res.ok) throw new Error(`dev-login ${role} failed: ${res.status}`);
  return res.headers.getSetCookie().find((c) => c.startsWith('evvy_sid='))?.split(';')[0];
}

// Optional interactions that make the screenshot show the feature working.
const PREPARE = {
  assistant: async (page) => {
    // Ask something the grounded assistant answers from the config alone
    // (works with and without an LLM configured).
    await page.fill('#input', 'What is the Wi-Fi password?').catch(() => {});
    await page.click('#send-btn').catch(() => {});
    await page.waitForTimeout(2500);
  },
  agenda: async (page) => {
    await page.click('nav.tabs button:has-text("Agenda")', { timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(600);
    await page.evaluate(() => {
      document.querySelector('button.item.saved')?.scrollIntoView({ block: 'start' });
    });
    await page.waitForTimeout(300);
  },
};

async function runStep(browser, [name, path, role, prepare]) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  const cookie = role === 'guest' ? undefined : cookies[role];
  if (cookie) {
    const eq = cookie.indexOf('=');
    await context.addCookies([{ name: cookie.slice(0, eq), value: cookie.slice(eq + 1), url: B }]);
  }
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    // The guest "not signed in" probe (GET /api/auth/me -> 401) logs a
    // network-error line; that is the expected "not signed in" signal.
    const loc = msg.location()?.url ?? '';
    if (/\/api\/auth\/(me|dev-config)/.test(loc) && /40[13]/.test(msg.text())) return;
    problems.push(`console: ${msg.text()}`);
  });
  page.on('securitypolicyviolation', (e) => problems.push(`CSP: ${e.violatedDirective} blocked ${e.blockedURL}`));
  page.on('response', (res) => {
    if (res.status() < 400) return;
    const url = res.url();
    const authProbe = /\/api\/auth\/(me|dev-config)/.test(url) && res.status() === 401;
    const webfont = res.request().resourceType() === 'font'; // google fonts may be blocked offline
    if (!authProbe && !webfont) problems.push(`HTTP ${res.status()} ${url}`);
  });

  const url = `${B}${path}`;
  let status = 0;
  try {
    const res = await page.goto(url, { waitUntil: 'load', timeout: 20000 });
    status = res?.status() ?? 0;
    await page.waitForTimeout(1200); // let async config/data render settle
    await PREPARE[prepare]?.(page);
    const text = await page.evaluate(() => document.body?.innerText ?? '');
    if (/\bundefined\b/.test(text) || text.includes('[object')) {
      problems.push('visible "undefined"/[object text');
    }
    await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: false });
  } catch (err) {
    problems.push(`navigation failed: ${err.message.split('\n')[0]}`);
  }
  await context.close();
  if (status !== 200) problems.push(`status ${status} for ${path}`);
  for (const problem of problems) failures.push(`${name}: ${problem}`);
  return problems.length === 0;
}

async function main() {
  cookies.admin = await devLogin('admin@example.com', 'admin');
  cookies.staff = await devLogin('staff@example.com', 'staff');
  cookies.speaker = await devLogin('speaker@example.com', 'speaker');
  cookies.attendee = await devLogin('attendee@example.com', 'attendee');

  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch();
  let ok = 0;
  for (const step of STEPS) {
    if (await runStep(browser, step)) {
      ok++;
      console.log(`ok   ${step[0]}`);
    } else {
      console.error(`FAIL ${step[0]}`);
    }
  }
  await browser.close();

  if (failures.length) {
    console.error(`\nDEMO WALKTHROUGH FAILED — ${failures.length} problem(s):`);
    for (const failure of [...new Set(failures)]) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(`\ndemo walkthrough OK — ${ok}/${STEPS.length} steps -> ${OUT}`);
}

await main();
