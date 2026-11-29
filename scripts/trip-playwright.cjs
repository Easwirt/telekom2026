/* Trip planner browser check (task 29, acceptance criterion 5).
   Run dockerized against the running app:

   docker run --rm --network host --ipc=host \
     -v "$PWD":/work:ro -v /tmp:/hosttmp \
     -e BASE_URL="http://localhost:${APP_PORT:-8080}" \
     mcr.microsoft.com/playwright:v1.49.1 \
     bash -lc "cd /tmp && npm init -y >/dev/null && \
       npm i --no-audit --no-fund playwright-core@1.49.1 >/dev/null && \
       node /work/scripts/trip-playwright.cjs"

   Verifies: trip.html opens at 375 px and 1280 px, the wizard can be filled,
   the plan renders a leg timeline, no pageerror fires and no visible
   "undefined" appears. Screenshots land in /hosttmp (= host /tmp):
   /tmp/evvy-29-trip.png (375 px) and /tmp/evvy-29-trip-1280.png. */
const { chromium } = require('playwright-core');

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const OUT = process.env.OUT || '/hosttmp/evvy-29-trip.png';
const OUT_WIDE = process.env.OUT_WIDE || '/hosttmp/evvy-29-trip-1280.png';

async function assertNoUndefined(page) {
  const text = await page.evaluate(() => document.body.innerText);
  if (/undefined/.test(text)) {
    throw new Error(`visible "undefined" found in page text:\n${text.slice(0, 800)}`);
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    // open the trip page; it shows the sign-in card first
    await page.goto(`${BASE}/trip.html?event=tech-forward`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#devbtn:not([hidden])', { timeout: 15000 });
    await page.fill('input[name=email]', 'playwright29@example.com');
    await page.click('#devbtn');

    // wizard appears after reload
    await page.waitForSelector('#origin', { timeout: 20000 });
    await page.fill('#origin', 'Vienna');
    await page.selectOption('#arrival', 'same_day');
    await page.click('[data-mode="car"]');
    await page.click('#tripform button[type=submit]');

    // the agent's live progress list, then the timeline
    await page.waitForSelector('#legs .leg', { timeout: 90000 });
    const legCount = await page.locator('#legs .leg').count();
    if (legCount < 1) throw new Error('no legs rendered');

    await assertNoUndefined(page);
    await page.screenshot({ path: OUT, fullPage: true });

    // desktop width
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForTimeout(400);
    await assertNoUndefined(page);
    await page.screenshot({ path: OUT_WIDE, fullPage: true });

    if (pageErrors.length) {
      throw new Error(`pageerror(s): ${pageErrors.join(' | ')}`);
    }
    console.log(`PLAYWRIGHT_OK legs=${legCount} screenshots=${OUT},${OUT_WIDE}`);
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error('PLAYWRIGHT_FAIL', err.message);
  process.exit(1);
});
