/* Evvy browser smoke (task 27): drives every public/*.html page in a real
   Chromium at phone (375) and desktop (1280) widths as the right role and
   fails on: non-200 navigation, page errors, console errors, CSP violations
   (securitypolicyviolation) and visible "undefined" / "[object" text.
   Also captures the pitch-video screenshot slots into docs/screens/<slot>.png
   (phone slots 390x844, desktop slots 1440x900 — see ../evvy-video/src/screens.ts).

   Needs playwright + Chromium — install it INSIDE the playwright image, never
   into this repo (it must stay out of the runtime dependencies):
     docker run --rm --network <compose-net> -e BASE=http://app:8080 \
       -v "$PWD":/w -w /w mcr.microsoft.com/playwright:v1.49.1-noble \
       sh -c 'npm i -s playwright@1.49.1 && node scripts/smoke.mjs'
   Usage:
     node scripts/smoke.mjs                       # http://localhost:$APP_PORT
     BASE=http://app:8080 node scripts/smoke.mjs  # from inside the compose net
*/
import { readdir } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const B = process.env.BASE ?? `http://localhost:${process.env.APP_PORT ?? 8080}`;
const S = process.env.SLUG ?? 'tech-forward';
const OUT = join(root, 'docs', 'screens');

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('playwright not installed — run: npm i --no-save playwright@1.49.1');
  process.exit(2);
}

const Q = `e=${encodeURIComponent(S)}&event=${encodeURIComponent(S)}`;
// The role that may open each page (guest = no cookie). Wrong-role visits
// belong to the role-wall checks, not the page matrix.
const ROLE = {
  'admin.html': 'admin', 'ai-admin.html': 'admin', 'ai-studio.html': 'admin',
  'events-admin.html': 'admin', 'feedback-admin.html': 'admin', 'organizer.html': 'admin',
  'platform.html': 'admin', 'privacy-admin.html': 'admin', 'stats.html': 'admin',
  'moderate.html': 'staff', 'scan.html': 'staff', 'staff-portal.html': 'staff', 'staff.html': 'staff',
  'transcribe.html': 'staff', 'speaker.html': 'speaker',
  'assistant.html': 'attendee', 'chat.html': 'attendee', 'live.html': 'attendee',
  'networking.html': 'attendee', 'notifications.html': 'attendee', 'play.html': 'attendee',
  'privacy.html': 'attendee', 'recap.html': 'attendee', 'trip.html': 'attendee',
};
const NO_EVENT_PARAMS = new Set(['offline.html', 'hub.html']);

const failures = [];
const cookies = {}; // role -> cookie string

async function devLogin(email, role) {
  const res = await fetch(`${B}/api/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, role }),
  });
  if (!res.ok) throw new Error(`dev-login ${role} failed: ${res.status}`);
  return res.headers.getSetCookie().find((c) => c.startsWith('evvy_sid='))?.split(';')[0];
}

// The smoke run creates a re-branded copy (s14). Delete it — at the start
// (leftovers from earlier runs would leak "DEV FORWARD" tabs into every
// event picker, e.g. the s11 recap shot) and again at the very end.
async function deleteStrayDevEvent() {
  await fetch(`${B}/api/admin/events/dev-forward`, {
    method: 'DELETE',
    headers: { cookie: cookies.admin },
  }).catch(() => {});
}

async function checkPage(browser, page_name, { width, height, shot } = {}) {
  const role = ROLE[page_name] ?? 'guest';
  const cookie = role === 'guest' ? undefined : cookies[role];
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
  });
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
    // network-error line; that is expected on guest views.
    const loc = msg.location()?.url ?? '';
    if (/\/api\/auth\/(me|dev-config)/.test(loc) && /40[13]/.test(msg.text())) return;
    problems.push(`console: ${msg.text()}`);
  });
  page.on('securitypolicyviolation', (e) => problems.push(`CSP: ${e.violatedDirective} blocked ${e.blockedURL}`));
  // 401/403 on /api/auth/me is the normal "not signed in" probe — guests
  // (and wrong-role pages falling back) legitimately trigger it.
  page.on('response', (res) => {
    const url = res.url();
    if (res.status() >= 400) {
      const authProbe = /\/api\/auth\/(me|dev-config)/.test(url) && res.status() === 401;
      const webfont = res.request().resourceType() === 'font'; // google fonts may be blocked offline
      if (!authProbe && !webfont) problems.push(`HTTP ${res.status()} ${url}`);
    }
  });

  const sep = page_name.includes('?') ? '&' : '?';
  const url = `${B}/${NO_EVENT_PARAMS.has(page_name) ? page_name : `${page_name}${sep}${Q}`}`;
  let status = 0;
  try {
    const res = await page.goto(url, { waitUntil: 'load', timeout: 20000 });
    status = res?.status() ?? 0;
    await page.waitForTimeout(1200); // let async config/data render settle
    const text = await page.evaluate(() => document.body?.innerText ?? '');
    if (/\bundefined\b/.test(text) || text.includes('[object')) {
      problems.push(`visible "undefined"/[object text on ${page_name}`);
    }
    if (shot) {
      await mkdir(OUT, { recursive: true });
      await page.screenshot({ path: join(OUT, `${shot}.png`), fullPage: false });
    }
  } catch (err) {
    problems.push(`navigation failed: ${err.message.split('\n')[0]}`);
  }
  await context.close();
  if (status !== 200) problems.push(`status ${status} for /${page_name}`);
  for (const problem of problems) failures.push(`${page_name} @${width}px: ${problem}`);
  return problems.length === 0;
}

async function main() {
  const admin = await devLogin('admin@example.com', 'admin');
  const staff = await devLogin('staff@example.com', 'staff');
  const speaker = await devLogin('speaker@example.com', 'speaker');
  const attendee = await devLogin('attendee@example.com', 'attendee');
  cookies.admin = admin; cookies.staff = staff; cookies.speaker = speaker; cookies.attendee = attendee;

  const pages = (await readdir(join(root, 'public'))).filter((f) => f.endsWith('.html'));
  const browser = await chromium.launch();
  await deleteStrayDevEvent(); // leftovers from earlier runs would leak into pickers

  // ---- page matrix: every page at phone + desktop, as the right role ----
  for (const page_name of pages) {
    await checkPage(browser, page_name, { width: 375, height: 740 });
    await checkPage(browser, page_name, { width: 1280, height: 860 });
  }

  // ---- pitch-video slots (docs/screens/<slot-id>.png) --------------------
  const slots = [
    // [slot id, page url path (after /), role, width, height, extra]
    ['s02-open', `/?${Q}&t=08:15`, 'guest', 390, 844, null],
    ['s03-agenda', `/?${Q}&t=10:20`, 'attendee', 390, 844, 'agenda tab (two clashing breakouts are saved for the demo attendee)'],
    ['s04-trip', `/trip.html?${Q}`, 'attendee', 390, 844, null],
    ['s05-now', `/?${Q}&t=11:30`, 'attendee', 390, 844, null],
    ['s06-map3d', `/map3d.html?${Q}&from=entrance&to=w102`, 'guest', 1440, 900, 'cross-floor route ground -> workshop level'],
    ['s07-concierge', `/assistant.html?${Q}`, 'attendee', 390, 844, 'asks a question and shows the answer (LLM, or instant config fallback)'],
    ['s08-captions', `/replay.html?${Q}&s=b1`, 'guest', 390, 844, 'seeded demo replay with transcript'],
    ['s09-quiz', `/play.html?${Q}`, 'attendee', 390, 844, 'seeded active quiz'],
    ['s09-chat', `/chat.html?${Q}`, 'attendee', 390, 844, '#general with seeded messages'],
    ['s10-ticket', `/register.html?${Q}`, 'attendee', 390, 844, 'claims the ticket -> QR of the demo attendee'],
    ['s11-recap', `/recap.html?${Q}`, 'attendee', 390, 844, null],
    ['s12-builder', `/organizer.html?${Q}`, 'admin', 1440, 900, null],
    ['s13-ops', `/stats.html?${Q}`, 'admin', 1440, 900, null],
    ['s13-mapeditor', `/map.html?${Q}&admin=1`, 'admin', 1440, 900, 'clicks the editor button'],
    ['s14-reuse', null, 'guest', 390, 844, 'second, re-branded event (created below)'],
  ];

  // s03: open the Agenda tab, filter to the saved items and scroll the saved
  // clashing breakouts into view; s04: the seeded trip renders on load; s07:
  // ask a question and wait for the answer; s10: claim the (idempotent)
  // ticket so the QR shows; s13: enter the editor and scroll to the plan.
  const prepare = {
    's03-agenda': async (page) => {
      await page.click('nav.tabs button:has-text("Agenda")', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(400);
      // Show only the saved items: the demo attendee has the two clashing
      // breakouts (Plan A + Plan B) plus the keynote.
      await page.click('button:has-text("My agenda")', { timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(500);
      // Scroll past the filter chips so the saved cards + clash badges lead.
      await page.evaluate(() => {
        (document.querySelector('button.item.conflict') ?? document.querySelector('button.item.saved') ?? document.querySelector('button.item'))?.scrollIntoView({ block: 'start' });
      });
      await page.waitForTimeout(300);
    },
    's04-trip': async (page) => {
      // seed-demo saves a real plan for attendee@example.com (LLM or the
      // deterministic fallback) — wait until it is rendered, not the wizard,
      // then lead with the plan summary (not the wizard form).
      await page.waitForSelector('#replanBtn', { timeout: 10000 }).catch(() => {});
      await page.evaluate(() => {
        document.getElementById('replanBtn')?.closest('section')?.scrollIntoView({ block: 'start' });
      });
      await page.waitForTimeout(300);
    },
    's07-concierge': async (page) => {
      const ask = async (question) => {
        await page.fill('#input', question);
        await page.click('#send-btn');
      };
      const lastAnswer = () => page.locator('.msg:not(.me) .bubble:not(.thinking)').last();
      await ask('How do I plan my trip to the venue?');
      await lastAnswer().waitFor({ state: 'visible', timeout: 30000 }).catch(() => {});
      // LLM unreachable? Fall back to the instant config answer (no LLM).
      const text = (await lastAnswer().textContent().catch(() => '')) ?? '';
      if (!text.trim() || /temporar|error|unavailable|niet|nincsen/i.test(text)) {
        await ask('What is the Wi-Fi password?');
        await lastAnswer().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
      }
      await page.waitForTimeout(400);
    },
    's10-ticket': async (page) => {
      // Fresh browser profile: claim the ticket (idempotent — the seeded
      // registration returns the same code) so the QR is on screen.
      await page.click('#registerBtn', { timeout: 5000 }).catch(() => {});
      await page.waitForSelector('img[src*="ticket.png"]', { timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(400);
    },
    's13-mapeditor': async (page) => {
      await page.click('#editBtn', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(800);
      // Bring the floor plan (SVG with rooms/POIs) into the frame.
      await page.evaluate(() => document.getElementById('mapsvg')?.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(300);
    },
    's14-reuse': async (page) => {
      // Create a re-branded copy of the demo event (draft -> publish) and
      // show it in the attendee app — the "swap one config" story.
      const cfgRes = await fetch(`${B}/api/events/${S}/config`, {
        headers: { cookie: cookies.admin },
      });
      const config = await cfgRes.json();
      config.event.name = 'DEV FORWARD 2027';
      config.event.accent = '#0084C7';
      await fetch(`${B}/api/admin/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookies.admin },
        body: JSON.stringify({ name: 'DEV FORWARD 2027', slug: 'dev-forward', date: config.event.date ?? '' }),
      });
      await fetch(`${B}/api/admin/events/dev-forward/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: cookies.admin },
        body: JSON.stringify(config),
      });
      await fetch(`${B}/api/admin/events/dev-forward/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookies.admin },
        body: JSON.stringify({ published: true }),
      });
      await page.goto(`${B}/?${`e=dev-forward&event=dev-forward`}&t=08:15`, { waitUntil: 'load', timeout: 20000 });
      await page.waitForTimeout(1200);
    },
  };

  await mkdir(OUT, { recursive: true });
  for (const [slot, path, role, width, height] of slots) {
    const context = await browser.newContext({ viewport: { width, height } });
    if (role !== 'guest' && cookies[role]) {
      const eq = cookies[role].indexOf('=');
      await context.addCookies([{ name: cookies[role].slice(0, eq), value: cookies[role].slice(eq + 1), url: B }]);
    }
    const page = await context.newPage();
    try {
      if (path) {
        await page.goto(`${B}${path}`, { waitUntil: 'load', timeout: 20000 });
        await page.waitForTimeout(1200);
      }
      await prepare[slot]?.(page);
      await page.screenshot({ path: join(OUT, `${slot}.png`) });
      console.log(`shot ${slot}`);
    } catch (err) {
      failures.push(`slot ${slot}: ${err.message.split('\n')[0]}`);
    }
    await context.close();
  }

  await browser.close();
  await deleteStrayDevEvent(); // s14 created it — leave the demo DB clean

  if (failures.length) {
    console.error(`\nBROWSER SMOKE FAILED — ${failures.length} problem(s):`);
    for (const failure of [...new Set(failures)]) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(`browser smoke OK — ${pages.length} pages x2 viewports, ${slots.length} slots -> docs/screens/`);
}

await main();
