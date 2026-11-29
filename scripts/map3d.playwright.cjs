/* Dockerized playwright check for the 3D venue map (task 28).
   Run from the repo root while the compose stack is up (use the APP_PORT from
   .env, never assume 8080):

   docker run --rm --network host --user pwuser \
     -e APP_URL="http://localhost:${APP_PORT:-8080}" \
     -v /tmp:/tmp -v "$PWD/scripts:/spec:ro" -w /spec \
     mcr.microsoft.com/playwright:v1.56.0 node map3d.playwright.cjs

   Verifies at 375 px and 1280 px: canvas renders, no pageerror / console
   error, no visible "undefined"; then searches a floor-1 room, routes there
   from the entrance and asserts the step list contains a floor change.
   Writes the screenshot to /tmp/evvy-28-map3d.png. */
const { chromium } = require('playwright');

const BASE = process.env.APP_URL || 'http://localhost:8080';
const OUT = process.env.OUT || '/tmp/evvy-28-map3d.png';

(async () => {
  const browser = await chromium.launch({
    args: [
      '--no-sandbox',
      '--enable-unsafe-swiftshader', // software WebGL inside the container
    ],
  });
  const problems = [];

  async function open(width, height) {
    const ctx = await browser.newContext({ viewport: { width, height } });
    const page = await ctx.newPage();
    page.on('pageerror', (err) => problems.push(`pageerror@${width}: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (/net::|Failed to load resource/i.test(text)) return; // e.g. offline fonts
      problems.push(`console@${width}: ${text}`);
    });
    await page.goto(`${BASE}/map3d.html?e=tech-forward`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('#glwrap canvas', { timeout: 20000 });
    await page.waitForTimeout(1200); // scene build + first rendered frames
    const bodyText = await page.evaluate(() => document.body.innerText);
    if (/undefined/.test(bodyText)) problems.push(`visible "undefined" at ${width}px`);
    return { ctx, page };
  }

  // 375 px (phone): render, then route entrance → floor-1 room via the UI.
  {
    const { ctx, page } = await open(375, 812);
    await page.fill('#m3search', 'Workshop');
    await page.click('#m3results .item');
    await page.click('#sheetRouteBtn');
    await page.waitForSelector('#routeCard .steprow', { timeout: 15000 });
    const actions = await page.$$eval('#routeCard .steprow', (rows) => rows.map((r) => r.dataset.action));
    if (!actions.some((a) => a && a !== 'walk')) {
      problems.push(`no floor-change step at 375px: [${actions.join(',')}]`);
    }
    await page.waitForTimeout(1500); // let the dot cross the floor change
    await page.screenshot({ path: OUT, fullPage: true });
    await ctx.close();
  }

  // 1280 px (desktop): canvas + no page errors.
  {
    const { ctx } = await open(1280, 800);
    await ctx.close();
  }

  await browser.close();

  if (problems.length) {
    console.error('map3d playwright check FAILED:');
    for (const p of problems) console.error(` - ${p}`);
    process.exit(1);
  }
  console.log(`map3d playwright check passed — screenshot: ${OUT}`);
})().catch((err) => {
  console.error('map3d playwright check crashed:', err);
  process.exit(1);
});
