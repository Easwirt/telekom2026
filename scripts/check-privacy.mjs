// Browser check for task 26 (privacy pages) — runs inside the playwright
// container on the evvy-26 compose network. Pages under test:
//   http://app:8080/privacy.html       (attendee: export / delete / prefs link)
//   http://app:8080/privacy-admin.html (organizer console)
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://app:8080';
const shots = '/w/shots';
let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const consoleErrors = [];
const serverErrors = [];
// 4xx resource lines are expected here (signed-out /api/auth/me probe, the
// deliberate wrong-confirm DELETE) — real failures are page errors, app
// console.error calls and any 5xx response.
const isResource4xx = (text) => /Failed to load resource.*status of 4\d\d/.test(text);
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  if (!isResource4xx(m.text())) consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));
page.on('response', (r) => { if (r.status() >= 500) serverErrors.push(`${r.status()} ${r.url()}`); });

// --- security headers from a real browser context -------------------------
const res = await page.request.get(`${BASE}/privacy.html`);
check('privacy.html served', res.ok());
check('CSP header present', (res.headers()['content-security-policy'] ?? '').includes("script-src 'self'"));
check('nosniff header', res.headers()['x-content-type-options'] === 'nosniff');
check('frame-options header', res.headers()['x-frame-options'] === 'SAMEORIGIN');

// --- attendee page: signed-out state --------------------------------------
await page.goto(`${BASE}/privacy.html`, { waitUntil: 'networkidle' });
check('title rendered', (await page.title()).includes('Privacy'));
check('sign-in card shown', await page.locator('.card.login').count() === 1);
check('language button', await page.locator('#langBtn').count() === 1);

// i18n: switch to DE, headings must follow
const devForm = page.locator('#devform');
const hasDev = (await devForm.count()) === 1;
if (hasDev) {
  await page.locator('#langBtn').click(); // -> sk
  await page.locator('#langBtn').click(); // -> de
  const deText = await page.locator('.card.login p').first().textContent();
  check('DE strings applied', deText.includes('Melden Sie sich an'));
  await page.locator('#langBtn').click(); // -> en
} else {
  check('dev login form available', false);
}

// dev login as attendee -> export/delete cards appear
if (hasDev) {
  await devForm.locator('input[type=email]').fill('att26@example.com');
  await devForm.locator('button[type=submit]').click();
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(400);
  check('export card after login', await page.locator('#exportBtn').count() === 1);
  check('delete card after login', await page.locator('#deleteBtn').count() === 1);
  check('notification settings link', await page.locator('a[href="/notifications.html"]').count() === 1);

  // export actually downloads a JSON file
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 10_000 }).catch(() => null),
    page.locator('#exportBtn').click(),
  ]);
  check('export downloads a file', Boolean(download));
  if (download) {
    const path = await download.path();
    const { readFileSync } = await import('node:fs');
    const body = readFileSync(path, 'utf8');
    check('export JSON has user', body.includes('"user"') && body.includes('att26@example.com'));
  }

  // delete flow: sheet requires typing DELETE; wrong text -> stays signed in
  await page.locator('#deleteBtn').click();
  check('confirm sheet opens', await page.locator('.sheet').count() === 1);
  await page.locator('#confirmInput').fill('nope');
  await page.locator('#confirmForm button[type=submit]').click();
  await page.waitForTimeout(500);
  check('wrong confirm keeps account', await page.locator('#exportBtn').count() === 1);
  // correct confirm -> signed out
  await page.locator('#deleteBtn').click();
  await page.locator('#confirmInput').fill('DELETE');
  await page.locator('#confirmForm button[type=submit]').click();
  await page.waitForTimeout(600);
  check('after delete: signed out', await page.locator('.card.login').count() === 1);
}

// --- organizer console -----------------------------------------------------
const admin = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const adminErrors = [];
admin.on('console', (m) => {
  if (m.type() !== 'error') return;
  if (!isResource4xx(m.text())) adminErrors.push(m.text());
});
admin.on('pageerror', (e) => adminErrors.push(String(e)));
admin.on('response', (r) => { if (r.status() >= 500) serverErrors.push(`${r.status()} ${r.url()}`); });
await admin.goto(`${BASE}/privacy-admin.html`, { waitUntil: 'networkidle' });
check('admin title rendered', (await admin.title()).includes('Privacy'));
check('admin sign-in shown', await admin.locator('.card.login').count() === 1);
const adminDev = admin.locator('#devform');
if ((await adminDev.count()) === 1) {
  await adminDev.locator('input[type=email]').fill('admin@example.com');
  await adminDev.locator('button[type=submit]').click();
  await admin.waitForLoadState('networkidle');
  await admin.waitForTimeout(600);
  check('admin tabs rendered', await admin.locator('.chip').count() === 5);
  // requests tab loads (200 via API)
  check('requests list rendered', await admin.locator('.stack, .card').count() >= 1);
  await admin.locator('.chip[data-tab=retention]').click();
  await admin.waitForTimeout(600);
  check('retention table rendered', await admin.locator('table.stat-table').count() >= 1);
  await admin.locator('.chip[data-tab=audit]').click();
  await admin.waitForTimeout(600);
  check('audit table rendered', await admin.locator('table.stat-table').count() >= 1);
  await admin.locator('.chip[data-tab=sessions]').click();
  await admin.waitForTimeout(600);
  check('sessions table rendered', await admin.locator('table.stat-table').count() >= 1);
  // dry-run purge button works end to end
  await admin.locator('.chip[data-tab=retention]').click();
  await admin.waitForTimeout(400);
  await admin.locator('#dryRunBtn').click();
  await admin.waitForTimeout(800);
  check('dry-run result card', await admin.locator('.tag', { hasText: 'DRY RUN' }).count() === 1);
  await admin.screenshot({ path: `${shots}/privacy-admin.png`, fullPage: true });
}

await page.screenshot({ path: `${shots}/privacy.png`, fullPage: true });

check('no console errors (attendee page)', consoleErrors.length === 0);
if (consoleErrors.length) console.log('console errors:', consoleErrors.slice(0, 5));
check('no console errors (admin page)', adminErrors.length === 0);
if (adminErrors.length) console.log('admin console errors:', adminErrors.slice(0, 5));
check('no 5xx responses', serverErrors.length === 0);
if (serverErrors.length) console.log('server errors:', serverErrors.slice(0, 5));

await browser.close();
console.log(failures === 0 ? 'BROWSER CHECK: ALL PASS' : `BROWSER CHECK: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
