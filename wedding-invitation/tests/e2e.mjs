// End-to-end checks of the guest page in a phone-sized browser.
//
//   npm run build && npm run test:e2e
//
// Without BASE_URL the test starts its own local preview (wrangler pages dev on 127.0.0.1:8788 with
// a throw-away local KV) and stops it at the end. With BASE_URL it uses the server that is running:
//   BASE_URL=http://127.0.0.1:8788 node tests/e2e.mjs
//
// The test writes to the stored document through PUT /api/admin and puts back what was there
// before, so it refuses to run against anything but a local server unless ALLOW_REMOTE=1 is set.
// Names, dates and places are never written here: they are read from /assets/site.json.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWN_SERVER = !process.env.BASE_URL;
const PORT = Number(process.env.PORT || 8788);
const BASE_URL = (process.env.BASE_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
const ORIGIN = new URL(BASE_URL).origin;
const OWNER_KEY = process.env.OWNER_KEY || 'local-dev-owner-key-000000000000';
const PHONE = { width: 390, height: 844 };
const WIDTHS = [360, 390, 430];
const SHOT_DIR = process.env.SHOT_DIR || '';
// A finished invitation never reads like a draft.
const PROVISIONAL = /예정|\(안\)|시안|준비\s*중|TBD|coming soon|placeholder|lorem ipsum|Plate\s+[IVX]+\b/i;
const KST = 9 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(BASE_URL).hostname) && process.env.ALLOW_REMOTE !== '1') {
  console.error(`Refusing to run against ${ORIGIN}: this test rewrites the stored data. Set ALLOW_REMOTE=1 to force.`);
  process.exit(2);
}

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
}

/* ------------------------------------------------------------------ local preview */

let server = null;
async function reachable() {
  try {
    const response = await fetch(`${BASE_URL}/api/info`);
    return response.ok;
  } catch {
    return false;
  }
}

async function startServer() {
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('dist/ is missing: run "npm run build" first');
  }
  if (await reachable()) throw new Error(`${ORIGIN} is already in use: stop that server or pass BASE_URL to test it`);
  const hash = crypto.createHash('sha256').update(OWNER_KEY).digest('hex');
  const args = ['wrangler', 'pages', 'dev', 'dist', '--ip', '127.0.0.1', '--port', String(PORT),
    '--persist-to', path.join('.wrangler', 'e2e'), '--binding', `ADMIN_KEY_HASH=${hash}`];
  if (!fs.existsSync(path.join(ROOT, 'wrangler.toml'))) args.push('--kv', 'INVITE_KV');
  server = spawn('npx', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let output = '';
  server.stdout.on('data', (chunk) => { output += chunk; });
  server.stderr.on('data', (chunk) => { output += chunk; });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`the local preview stopped:\n${output.slice(-1500)}`);
    if (await reachable()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`the local preview did not answer within 90 s:\n${output.slice(-1500)}`);
}

function stopServer() {
  if (!server || server.exitCode !== null) return;
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch {
    server.kill('SIGTERM');
  }
}

/* ------------------------------------------------------------------ helpers */

async function admin(method, body) {
  const headers = { Authorization: `Bearer ${OWNER_KEY}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${BASE_URL}/api/admin`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

async function putDoc(doc) {
  const result = await admin('PUT', doc);
  assert.equal(result.status, 200, `PUT /api/admin should accept the local owner key (got ${result.status}: ${JSON.stringify(result.data)})`);
}

const results = [];
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY, 'i') : null;
async function test(name, fn) {
  if (ONLY && !ONLY.test(name)) return;
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok   - ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL - ${name}\n${String(error && error.stack ? error.stack : error).replace(/^/gm, '       ')}`);
  }
}

// What every page is watched for.
const seen = { consoleErrors: [], pageErrors: [], csp: [], external: [], failed: [] };
// A desktop browser has no TMAP app; its complaint about the tmap: link is the one expected console error.
const EXPECTED_CONSOLE = [/Failed to launch 'tmap:/i];

function watch(page) {
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (EXPECTED_CONSOLE.some((pattern) => pattern.test(text))) return;
    seen.consoleErrors.push(text);
  });
  page.on('pageerror', (error) => seen.pageErrors.push(String(error)));
  page.on('request', (request) => {
    const url = request.url();
    if (/^(data|blob|about|tmap):/.test(url)) return;
    if (new URL(url).origin !== ORIGIN) seen.external.push(url);
  });
  page.on('requestfailed', (request) => {
    const url = request.url();
    if (url.startsWith('tmap:')) return;
    const reason = request.failure()?.errorText || '';
    if (/ERR_ABORTED/.test(reason)) return;        // media requests are cut short when a page is closed
    seen.failed.push(`${url} (${reason})`);
  });
}

const INIT = () => {
  window.__csp = [];
  document.addEventListener('securitypolicyviolation', (event) => {
    window.__csp.push(`${event.violatedDirective} ${event.blockedURI}`);
  });
};

async function collectCsp(page) {
  try {
    seen.csp.push(...await page.evaluate(() => window.__csp || []));
  } catch {
    // the page is already gone
  }
}

let browser;
async function phone(options = {}) {
  const { width = PHONE.width, height = PHONE.height, init, ...rest } = options;
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'ko-KR', timezoneId: 'Asia/Seoul', permissions: ['clipboard-read', 'clipboard-write'], ...rest,
  });
  await context.addInitScript(INIT);
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  watch(page);
  return { context, page, close: async () => { await collectCsp(page); await context.close(); } };
}

async function load(page) {
  await page.goto(`${BASE_URL}/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => document.documentElement.classList.contains('js'));
}

async function openCover(page, { quiet = true } = {}) {
  // without music there is only one button, and it opens silently anyway
  const quietButton = quiet && await page.locator('#open-quiet-btn').count() > 0;
  await page.click(quietButton ? '#open-quiet-btn' : '#open-btn');
  await page.waitForFunction(() => document.getElementById('cover').classList.contains('is-open'));
  await page.waitForFunction(() => !document.documentElement.classList.contains('is-locked'));
  await page.waitForTimeout(500);       // the letter starts revealing itself a moment after the cover lifts
}

/** Scrolls through the whole page so that every lazy image loads and every reveal has run. */
async function walkPage(page) {
  await page.evaluate(async () => {
    const step = Math.round(window.innerHeight * 0.7);
    for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
      window.scrollTo(0, y);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(1300);
}

const toastText = (page) => page.evaluate(() => {
  const toast = document.getElementById('toast');
  return toast.classList.contains('is-on') ? toast.textContent : '';
});

async function expectToast(page, pattern) {
  await page.waitForFunction(() => document.getElementById('toast').classList.contains('is-on'), null, { timeout: 4000 });
  const text = await toastText(page);
  assert.match(text, pattern, `toast says "${text}"`);
}

const seoulDay = (date) => Math.floor((date.getTime() + KST) / DAY);

/* ------------------------------------------------------------------ run */

let site;
let before = null;

async function main() {
  if (OWN_SERVER) await startServer();
  else assert.ok(await reachable(), `${ORIGIN} does not answer: start the preview (npm run dev) or drop BASE_URL`);

  site = await (await fetch(`${BASE_URL}/assets/site.json`)).json();
  const stored = await admin('GET');
  assert.equal(stored.status, 200, `GET /api/admin should accept the local owner key (got ${stored.status}); is ADMIN_KEY_HASH set for the preview?`);
  before = stored.data;
  const order = site.order;
  const people = site.people;
  const eventDate = new Date(site.event.datetime);
  const tracks = site.music?.tracks || [];
  const hasMusic = tracks.length > 0;
  const photoCount = (site.photos || []).length;
  const EMPTY = { accounts: { bride: [], groom: [] }, contacts: [], bgm: '' };
  const SEED = {
    accounts: {
      bride: [
        { role: '신부', bank: '신한은행', number: '110-123-456789', holder: people.bride.name, show: true },
        { role: '아버지', bank: 'KB국민은행', number: '999999-00-999999', holder: people.bride.father || people.bride.name, show: false },
      ],
      groom: [
        { role: '신랑', bank: '카카오뱅크', number: '3333-01-2345678', holder: people.groom.name, show: true },
      ],
    },
    contacts: [
      { role: '신랑', name: people.groom.name, phone: '010-1234-5678', show: true },
      { role: '신부', name: people.bride.name, phone: '010-8765-4321', show: false },
    ],
    bgm: tracks.length > 1 ? tracks[1].id : '',
  };

  browser = await chromium.launch();
  await putDoc(EMPTY);

  await test('the page is served with the security headers', async () => {
    const response = await fetch(`${BASE_URL}/`);
    assert.equal(response.status, 200);
    const csp = response.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'(;|$)/, 'scripts only from this site, nothing inline');
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(response.headers.get('x-robots-tag') || '', /noindex/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const html = await response.text();
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'no inline script');
    assert.ok(!/\s(?:src|href)="https?:\/\/(?!map\.naver\.com|place\.map\.kakao\.com|map\.kakao\.com)[^"]+\.(js|css|woff2?)/i.test(html), 'no script, style or font from another host');
    assert.match(html, /<meta name="robots" content="noindex/);
    assert.match(html, /property="og:image" content="[^"]+\/assets\/img\/og\.jpg/);
    const og = await fetch(`${BASE_URL}/assets/img/og.jpg`);
    assert.equal(og.status, 200, 'the link preview image exists');
    const bytes = new Uint8Array(await og.arrayBuffer());
    assert.ok(bytes[0] === 0xff && bytes[1] === 0xd8, 'og.jpg is a JPEG');
    assert.ok(bytes.length < 300 * 1024, `og.jpg is ${bytes.length} bytes`);
  });

  await test('cover: locked until opened; "청첩장 열기" starts the music inside the tap', async () => {
    const { page, close } = await phone();
    await load(page);
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('is-locked')), true, 'scroll is locked under the cover');
    assert.equal(await page.evaluate(() => document.getElementById('sheet').inert), true, 'the letter is not reachable yet');
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => window.scrollY), 0, 'the page does not scroll behind the cover');
    const names = await page.locator('#cover-title').innerText();
    for (const side of order) assert.ok(names.includes(people[side].name), 'the cover carries both names');
    const button = await page.locator('#open-btn').boundingBox();
    assert.ok(button.height >= 44 && button.width >= 44, 'the open button is a comfortable target');
    if (SHOT_DIR) { await page.waitForTimeout(2800); await page.screenshot({ path: path.join(SHOT_DIR, 'e2e-cover.png') }); }
    await openCover(page, { quiet: false });
    assert.equal(await page.evaluate(() => document.getElementById('sheet').inert), false);
    if (hasMusic) {
      await page.waitForFunction(() => !document.getElementById('bgm-audio').paused, null, { timeout: 5000 });
      assert.equal(await page.getAttribute('#bgm', 'aria-pressed'), 'true');
      assert.equal(await page.getAttribute('#bgm-audio', 'loop'), '', 'the music loops');
    }
    await page.mouse.wheel(0, 600);
    await page.waitForFunction(() => window.scrollY > 0, null, { timeout: 3000 });
    await page.waitForFunction(() => document.getElementById('cover').hidden === true, null, { timeout: 5000 });
    await close();
  });

  await test('cover: "소리 없이 열기" opens silently; the music button toggles and yields to a hidden tab', async () => {
    if (!hasMusic) return;
    const { page, close } = await phone();
    await load(page);
    await openCover(page, { quiet: true });
    const state = () => page.evaluate(() => ({
      paused: document.getElementById('bgm-audio').paused,
      pressed: document.getElementById('bgm').getAttribute('aria-pressed'),
      label: document.getElementById('bgm').getAttribute('aria-label'),
    }));
    assert.deepEqual(await state(), { paused: true, pressed: 'false', label: '배경음악 켜기' });
    const box = await page.locator('#bgm').boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44, `music button is ${box.width}x${box.height}`);
    await page.click('#bgm');
    await page.waitForFunction(() => !document.getElementById('bgm-audio').paused);
    assert.deepEqual(await state(), { paused: false, pressed: 'true', label: '배경음악 끄기' });

    const setHidden = (hidden) => page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await setHidden(true);
    await page.waitForFunction(() => document.getElementById('bgm-audio').paused);
    await setHidden(false);
    await page.waitForFunction(() => !document.getElementById('bgm-audio').paused);

    await page.click('#bgm');
    await page.waitForFunction(() => document.getElementById('bgm-audio').paused);
    assert.equal((await state()).pressed, 'false');
    await setHidden(true);
    await setHidden(false);
    await page.waitForTimeout(400);
    assert.equal((await state()).paused, true, 'music that was off stays off when the tab comes back');
    await close();
  });

  await test('without JavaScript the whole letter is readable', async () => {
    const { page, close } = await phone({ javaScriptEnabled: false });
    await page.goto(`${BASE_URL}/`, { waitUntil: 'load' });
    const text = await page.evaluate(() => document.body.innerText);
    for (const side of order) assert.ok(text.includes(people[side].name));
    assert.ok(text.includes(site.venue.address), 'the address is on the page');
    assert.equal(await page.locator('.needs-js:visible').count(), 0, 'controls that need the script are not shown');
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight * 3), 'the page scrolls');
    assert.equal(await page.locator('#gallery-grid a.gal__item').count(), photoCount);
    if (photoCount) assert.match(await page.locator('#gallery-grid a.gal__item').first().getAttribute('href'), /^\/assets\/photos\//, 'a thumbnail links to its photo');
    assert.equal(await page.locator('#gift:visible').count(), 0);
    await close();
  });

  await test('photos: sized, lazy, and the hero stays light', async () => {
    const { page, close } = await phone();
    const sizes = new Map();
    page.on('response', async (response) => {
      try {
        const url = new URL(response.url());
        if (url.origin === ORIGIN && response.status() === 200) sizes.set(url.pathname, (await response.body()).length);
      } catch {
        // a response without a body
      }
    });
    await load(page);
    await page.waitForLoadState('networkidle');
    const firstLoad = [...sizes.entries()].filter(([name]) => !/\.(mp3|mp4)$/.test(name));
    const total = firstLoad.reduce((sum, [, size]) => sum + size, 0);
    console.log(`       first load: ${firstLoad.length} files, ${(total / 1024).toFixed(0)} KB before compression`);
    assert.ok(total < 900 * 1024, `first load is ${(total / 1024).toFixed(0)} KB`);
    assert.ok(![...sizes.keys()].some((name) => /\.(mp3|mp4)$/.test(name)), 'no music or film is fetched before a tap');
    assert.ok(![...sizes.keys()].some((name) => name.endsWith('invite-body-ext.woff2')), 'the large fallback font is not fetched for the built-in text');
    const info = await page.evaluate(() => [...document.querySelectorAll('.sheet img')].map((img) => ({
      src: img.currentSrc || img.src, width: img.getAttribute('width'), height: img.getAttribute('height'),
      lazy: img.loading === 'lazy', hero: Boolean(img.closest('#hero')), alt: img.getAttribute('alt'),
    })));
    for (const img of info) {
      assert.ok(Number(img.width) > 0 && Number(img.height) > 0, `image has width and height: ${img.src}`);
      assert.ok(img.alt !== null, 'image has an alt attribute');
      assert.equal(img.lazy, !img.hero, 'only the hero photo loads eagerly');
    }
    const hero = info.find((img) => img.hero);
    if (photoCount) {
      assert.ok(hero, 'the hero photo is on the first section');
      const heroBytes = sizes.get(new URL(hero.src).pathname);
      assert.ok(heroBytes > 0 && heroBytes <= 250 * 1024, `hero image is ${heroBytes} bytes`);
    }
    await openCover(page);
    await walkPage(page);
    const broken = await page.evaluate(() => [...document.querySelectorAll('.sheet img')].filter((img) => !img.complete || !img.naturalWidth).map((img) => img.src));
    assert.deepEqual(broken, [], 'every image loads');
    await close();
  });

  await test('gallery: viewer opens, swipes, traps focus, and the back gesture closes it', async () => {
    if (!photoCount) {
      const { page, close } = await phone();
      await load(page);
      assert.equal(await page.locator('#gallery').count(), 0, 'no photos, no gallery section');
      await close();
      return;
    }
    const { page, close } = await phone();
    await load(page);
    await openCover(page);
    assert.equal(await page.locator('#gallery-grid .gal__item').count(), photoCount, 'every photo is in the grid');
    const thumb = page.locator('#gallery-grid .gal__item').nth(1);
    await thumb.scrollIntoViewIfNeeded();
    await page.waitForTimeout(900);
    const urlBefore = page.url();
    await thumb.click();
    await page.waitForFunction(() => document.getElementById('lightbox').classList.contains('is-on'));
    const count = () => page.locator('#lb-count').innerText();
    // (the tap itself may have scrolled the thumbnail into view; this is where the page was when the viewer opened)
    const scrollBefore = await page.evaluate(() => -parseFloat(document.body.style.top || '0'));
    assert.ok(scrollBefore > 0);
    assert.equal(await count(), `2 / ${photoCount}`);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'lb-close', 'focus moves into the viewer');
    assert.equal(await page.evaluate(() => document.getElementById('sheet').inert), true);
    const shown = await page.evaluate(() => {
      const img = document.querySelector('#lb-track .lb__slide:nth-child(2) img');
      return img.decode().then(() => ({ src: new URL(img.src).pathname, ok: img.naturalWidth > 0 }));
    });
    assert.ok(shown.ok && shown.src === new URL(site.photos[1].src, ORIGIN).pathname, 'the large version of the tapped photo is shown');
    if (SHOT_DIR) { await page.waitForTimeout(500); await page.screenshot({ path: path.join(SHOT_DIR, 'e2e-viewer.png') }); }

    const swipe = async (fromX, toX) => {
      await page.mouse.move(fromX, 420);
      await page.mouse.down();
      await page.mouse.move((fromX + toX) / 2, 424, { steps: 4 });
      await page.mouse.move(toX, 426, { steps: 4 });
      await page.mouse.up();
      await page.waitForTimeout(600);
    };
    await swipe(320, 60);
    assert.equal(await count(), `3 / ${photoCount}`, 'swiping left shows the next photo');
    await swipe(60, 320);
    assert.equal(await count(), `2 / ${photoCount}`, 'swiping right shows the previous photo');
    await swipe(200, 222);
    assert.equal(await count(), `2 / ${photoCount}`, 'a small nudge changes nothing');
    await page.click('#lb-next');
    await page.waitForTimeout(600);
    assert.equal(await count(), `3 / ${photoCount}`);
    await page.click('#lb-prev');
    await page.waitForTimeout(600);
    await page.click('#lb-prev');
    await page.waitForTimeout(600);
    assert.equal(await count(), `1 / ${photoCount}`);
    await page.click('#lb-prev');
    await page.waitForTimeout(600);
    assert.equal(await count(), `${photoCount} / ${photoCount}`, 'the photos go round');
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(600);
    assert.equal(await count(), `1 / ${photoCount}`);
    for (const id of ['lb-close', 'lb-prev', 'lb-next']) {
      const box = await page.locator(`#${id}`).boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44, `${id} is ${box.width}x${box.height}`);
    }
    for (let i = 0; i < 7; i += 1) {
      await page.keyboard.press(i % 3 === 2 ? 'Shift+Tab' : 'Tab');
      assert.ok(await page.evaluate(() => document.getElementById('lightbox').contains(document.activeElement)), 'Tab stays inside the viewer');
    }

    await page.goBack();                                  // the phone's back gesture
    await page.waitForFunction(() => document.getElementById('lightbox').hidden === true);
    assert.equal(page.url(), urlBefore, 'going back closes the viewer and stays on the invitation');
    assert.equal(await page.evaluate(() => document.getElementById('sheet').inert), false);
    assert.ok(await page.evaluate(() => document.activeElement.matches('.gal__item[data-index="1"]')), 'focus returns to the thumbnail');
    const scrollAfter = await page.evaluate(() => window.scrollY);
    assert.ok(Math.abs(scrollAfter - scrollBefore) <= 2, `the page is where it was (${scrollBefore} -> ${scrollAfter})`);

    await thumb.click();
    await page.waitForFunction(() => document.getElementById('lightbox').classList.contains('is-on'));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('lightbox').hidden === true);
    await thumb.click();
    await page.waitForFunction(() => document.getElementById('lightbox').classList.contains('is-on'));
    await page.click('#lb-close');
    await page.waitForFunction(() => document.getElementById('lightbox').hidden === true);
    assert.equal(page.url(), urlBefore);
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('is-locked')), false, 'scrolling works again');
    await close();
  });

  await test('calendar marks the day and the day count follows the Seoul calendar', async () => {
    const expectedDay = new Date(eventDate.getTime() + KST).getUTCDate();
    const { page, close } = await phone();
    await load(page);
    await openCover(page);
    assert.equal(await page.locator('.cal__d--on').count(), 1);
    assert.equal((await page.locator('.cal__d--on').innerText()).trim(), String(expectedDay));
    const cells = await page.locator('.cal__d').count();
    assert.equal(cells % 7, 0, 'the calendar is made of whole weeks');
    const text = (await page.locator('#dday').innerText()).replace(/\s+/g, ' ');
    const days = seoulDay(eventDate) - seoulDay(new Date());
    if (days > 0) {
      // (the page was loaded a moment ago: around midnight in Seoul it may still show the day before)
      const fits = (n) => text.includes(`D-${n}`) && text.includes(`${n}일 남았습니다`);
      assert.ok(fits(days) || fits(days + 1), `day count reads "${text}", expected ${days}`);
    }
    assert.ok(!/-\s*-|D\+|NaN|undefined/.test(text));
    await close();

    const at = async (date) => {
      const view = await phone();
      await view.page.clock.setFixedTime(date);
      await load(view.page);
      const line = (await view.page.locator('#dday').innerText()).replace(/\s+/g, ' ');
      await view.close();
      return line;
    };
    const startOfDay = new Date(seoulDay(eventDate) * DAY - KST);            // 00:00 in Seoul on the day
    const dayBeforeLate = await at(new Date(startOfDay.getTime() - 60 * 1000));
    assert.ok(dayBeforeLate.includes('D-1') && /1\s*일 남았습니다/.test(dayBeforeLate), `23:59 the day before reads "${dayBeforeLate}"`);
    const onTheDay = await at(new Date(startOfDay.getTime() + 60 * 1000));
    assert.ok(onTheDay.includes('오늘'), `on the day it reads "${onTheDay}"`);
    const lateThatDay = await at(new Date(startOfDay.getTime() + DAY - 60 * 1000));
    assert.ok(lateThatDay.includes('오늘'), `late on the day it reads "${lateThatDay}"`);
    const after = await at(new Date(startOfDay.getTime() + 40 * DAY));
    assert.ok(after.includes('감사') && !/\d/.test(after), `afterwards there is no count, only thanks: "${after}"`);
  });

  await test('location: map, map-app links, address copy and the TMAP notice', async () => {
    const { page, close } = await phone();
    await load(page);
    await openCover(page);
    const venue = site.venue;
    const href = (app) => page.getAttribute(`#location [data-app="${app}"]`, 'href');
    const naver = await href('naver');
    const kakao = await href('kakao');
    assert.ok(naver.startsWith('https://map.naver.com/'), naver);
    if (venue.naverPlaceId) assert.ok(naver.endsWith(`/place/${venue.naverPlaceId}`), naver);
    assert.match(kakao, /^https:\/\/(place\.)?map\.kakao\.com\//);
    if (venue.kakaoPlaceId) assert.ok(kakao.endsWith(`/${venue.kakaoPlaceId}`), kakao);
    assert.equal(await href('tmap'), `tmap://route?goalname=${encodeURIComponent(venue.name)}&goalx=${venue.lng}&goaly=${venue.lat}`);
    for (const app of ['naver', 'kakao']) {
      assert.equal(await page.getAttribute(`#location [data-app="${app}"]`, 'target'), '_blank');
      assert.match(await page.getAttribute(`#location [data-app="${app}"]`, 'rel'), /noopener/);
    }
    assert.equal((await page.locator('#addr').innerText()).trim(), venue.address);

    const map = page.locator('#location .map img');
    if (await map.count()) {
      await map.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => { const img = document.querySelector('#location .map img'); return img.complete && img.naturalWidth > 0; });
      const box = await map.boundingBox();
      assert.ok(box.width > 250 && box.height > 200, `the map is drawn at ${box.width}x${box.height}`);
      assert.ok((await page.locator('#location .map__credit').innerText()).trim().length > 0, 'the map credit is under the map');
      assert.match(await map.getAttribute('alt'), /약도/);
    }

    await page.locator('#copy-addr').scrollIntoViewIfNeeded();
    await page.click('#copy-addr');
    await expectToast(page, /복사/);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), venue.address);

    await page.waitForTimeout(2200);
    await page.locator('#location [data-app="tmap"]').click();
    await page.waitForTimeout(1750);
    assert.match(await toastText(page), /티맵/, 'when the app does not open, a small notice says why');
    assert.equal(new URL(page.url()).origin, ORIGIN, 'the invitation is still open');
    await close();
  });

  await test('gift and contacts stay hidden while nothing is entered', async () => {
    await putDoc(EMPTY);
    const { page, close } = await phone();
    const info = page.waitForResponse((response) => response.url().endsWith('/api/info'));
    await load(page);
    await info;
    await openCover(page);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#gift').isHidden(), true);
    assert.equal(await page.locator('#contacts').isHidden(), true);
    assert.ok(!(await page.evaluate(() => document.body.innerText)).includes('마음 전하실 곳'));
    await close();
  });

  await test('gift and contacts appear from what the owner saved; copy works', async () => {
    await putDoc(SEED);
    const { page, close } = await phone();
    await load(page);
    await openCover(page);
    await page.waitForFunction(() => !document.getElementById('gift').hidden, null, { timeout: 5000 });
    const groups = page.locator('#gift details.acc');
    assert.equal(await groups.count(), 2);
    assert.deepEqual(await groups.evaluateAll((els) => els.map((el) => el.dataset.side)), order, 'the two sides follow the order of the invitation');
    assert.deepEqual(await groups.evaluateAll((els) => els.map((el) => el.open)), [false, false], 'both groups start closed');
    const all = await page.evaluate(() => document.body.textContent);
    assert.ok(!all.includes(SEED_HIDDEN_NUMBER), 'a row marked as hidden never reaches the page');

    for (const side of order) {
      const group = page.locator(`#gift details.acc[data-side="${side}"]`);
      await group.locator('summary').scrollIntoViewIfNeeded();
      await page.waitForTimeout(700);
      const summary = await group.locator('summary').boundingBox();
      assert.ok(summary.height >= 44, 'the group heading is a comfortable target');
      await group.locator('summary').click();
      const visible = SEED.accounts[side].filter((row) => row.show);
      assert.equal(await group.locator('.acc__row').count(), visible.length);
      const row = group.locator('.acc__row').first();
      const rowText = (await row.innerText()).replace(/\s+/g, ' ');
      for (const part of [visible[0].bank, visible[0].number, visible[0].holder]) assert.ok(rowText.includes(part), `row shows ${part}`);
      const button = await row.locator('.acc__copy').boundingBox();
      assert.ok(button.height >= 44 && button.width >= 44, `copy button is ${button.width}x${button.height}`);
      await page.waitForTimeout(2100);
      await row.locator('.acc__copy').click();
      await expectToast(page, /^복사되었습니다$/);
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), visible[0].number);
    }
    if (SHOT_DIR) {
      await page.waitForTimeout(2300);
      await page.locator('#gift').screenshot({ path: path.join(SHOT_DIR, 'e2e-gift.png') });
    }

    assert.equal(await page.locator('#contacts').isHidden(), false);
    const contacts = page.locator('#contacts-list .contacts__row');
    assert.equal(await contacts.count(), 1, 'only the contact marked as visible');
    assert.equal(await contacts.locator('[data-act="tel"]').getAttribute('href'), 'tel:01012345678');
    assert.equal(await contacts.locator('[data-act="sms"]').getAttribute('href'), 'sms:01012345678');
    assert.ok((await contacts.locator('[data-act="tel"]').getAttribute('aria-label')).includes('전화'));
    const tel = await contacts.locator('[data-act="tel"]').boundingBox();
    assert.ok(tel.width >= 44 && tel.height >= 44);
    if (SHOT_DIR) {
      await page.locator('#contacts').scrollIntoViewIfNeeded();
      await page.waitForTimeout(1300);
      await page.locator('#contacts').screenshot({ path: path.join(SHOT_DIR, 'e2e-contacts.png') });
    }

    if (SEED.bgm) {
      const expected = new URL(tracks[1].src, ORIGIN).href;
      assert.equal(await page.evaluate(() => document.getElementById('bgm-audio').src), expected, 'the music the owner chose is the one that plays');
      await page.click('#bgm');
      await page.waitForFunction(() => !document.getElementById('bgm-audio').paused);
    }
    assert.ok(!PROVISIONAL.test(await page.evaluate(() => document.body.innerText)), 'no provisional wording with the gift section shown');
    await close();

    // a browser without the async clipboard: the textarea fallback copies all the same
    const old = await phone({ init: () => { Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => undefined }); } });
    await load(old.page);
    await openCover(old.page);
    await old.page.waitForFunction(() => !document.getElementById('gift').hidden);
    await old.page.evaluate(() => { window.__copied = ''; document.addEventListener('copy', () => { window.__copied = document.activeElement.value || String(getSelection()); }); });
    const first = old.page.locator(`#gift details.acc[data-side="${order[0]}"]`);
    await first.locator('summary').scrollIntoViewIfNeeded();
    await first.locator('summary').click();
    await first.locator('.acc__copy').first().click();
    await expectToast(old.page, /^복사되었습니다$/);
    assert.equal(await old.page.evaluate(() => window.__copied), SEED.accounts[order[0]].filter((row) => row.show)[0].number);
    await old.close();
  });

  await test('film section is there exactly when a film was built in', async () => {
    const { page, close } = await phone();
    await load(page);
    await openCover(page, { quiet: !hasMusic ? true : false });
    if (!site.video) {
      assert.equal(await page.locator('#film').count(), 0, 'no film, no film section');
      assert.equal(await page.locator('video').count(), 0);
      await close();
      return;
    }
    const video = page.locator('#film-video');
    assert.equal(await video.count(), 1);
    const attrs = await video.evaluate((el) => ({
      inline: el.hasAttribute('playsinline'), controls: el.controls, preload: el.getAttribute('preload'),
      poster: el.getAttribute('poster'), autoplay: el.autoplay, source: el.querySelector('source')?.getAttribute('src') || '',
      width: el.getAttribute('width'), height: el.getAttribute('height'),
    }));
    assert.equal(attrs.inline, true, 'plays inside the page on an iPhone');
    assert.match(await (await fetch(`${BASE_URL}/`)).text(), /<video id="film-video" playsinline preload="metadata" controls/, 'the player has its controls without the script');
    assert.equal(attrs.controls, false, 'before it starts the still is shown clean, with the round play button');
    assert.equal(attrs.preload, 'metadata');
    assert.equal(attrs.autoplay, false);
    assert.ok(Number(attrs.width) > 0 && Number(attrs.height) > 0);
    assert.match(attrs.source, /^\/assets\/video\/invitation\.mp4/);
    assert.equal((await fetch(new URL(attrs.source, ORIGIN))).status, 200);
    if (site.video.poster) {
      assert.match(attrs.poster || '', /^\/assets\/video\/poster\.jpg/);
      assert.equal((await fetch(new URL(attrs.poster, ORIGIN))).status, 200);
    }
    const play = await page.locator('#film-play').boundingBox();
    assert.ok(play.width >= 44 && play.height >= 44);
    if (hasMusic) {
      await page.waitForFunction(() => !document.getElementById('bgm-audio').paused);
      const decodes = await video.evaluate((el) => el.canPlayType('video/mp4; codecs="avc1.42E01E, mp4a.40.2"') !== '');
      await page.locator('#film-play').scrollIntoViewIfNeeded();
      if (decodes) {
        // really play it: the music gives way to the film and comes back when the film is paused
        await page.click('#film-play');
        await page.waitForFunction(() => { const el = document.getElementById('film-video'); return !el.paused && el.currentTime > 0; }, null, { timeout: 15000 });
        await page.waitForFunction(() => document.getElementById('bgm-audio').paused);
        assert.equal(await page.locator('#film-play').isHidden(), true, 'the round play button steps aside once the film runs');
        await video.evaluate((el) => el.pause());
      } else {
        // this browser cannot decode the film, so its events are sent by hand
        await video.evaluate((el) => el.dispatchEvent(new Event('play')));
        await page.waitForFunction(() => document.getElementById('bgm-audio').paused);
        await video.evaluate((el) => el.dispatchEvent(new Event('pause')));
      }
      console.log(`       film ${decodes ? 'played in the browser' : 'events simulated (no decoder in this browser)'}`);
      assert.equal(await page.locator('.film__frame').evaluate((el) => el.classList.contains('is-started')), true);
      assert.equal(await video.evaluate((el) => el.controls), true, 'once started the player shows its controls');
      await page.waitForFunction(() => !document.getElementById('bgm-audio').paused, null, { timeout: 4000 });
      // music that was off stays off after the film
      await page.click('#bgm');
      await page.waitForFunction(() => document.getElementById('bgm-audio').paused);
      await video.evaluate((el) => { el.dispatchEvent(new Event('play')); el.dispatchEvent(new Event('pause')); });
      await page.waitForTimeout(1000);
      assert.equal(await page.evaluate(() => document.getElementById('bgm-audio').paused), true);
    }
    await close();
  });

  await test('share: the share sheet when the phone has one, otherwise the link is copied', async () => {
    const expectedUrl = `${ORIGIN}/`;
    const plain = await phone({ init: () => { try { delete Navigator.prototype.share; } catch { /* not there */ } } });
    await load(plain.page);
    await openCover(plain.page);
    assert.equal(await plain.page.evaluate(() => typeof navigator.share), 'undefined');
    assert.equal(await plain.page.locator('#share-btn').isHidden(), true);
    await plain.page.locator('#copy-link').scrollIntoViewIfNeeded();
    await plain.page.waitForTimeout(1300);
    await plain.page.click('#copy-link');
    await expectToast(plain.page, /복사/);
    assert.equal(await plain.page.evaluate(() => navigator.clipboard.readText()), expectedUrl);
    await plain.close();

    const sharing = await phone({ init: () => { window.__shared = []; Navigator.prototype.share = function (data) { window.__shared.push(data); return Promise.resolve(); }; } });
    await load(sharing.page);
    await openCover(sharing.page);
    await sharing.page.locator('#share-btn').scrollIntoViewIfNeeded();
    await sharing.page.waitForTimeout(1300);
    assert.equal(await sharing.page.locator('#share-btn').isVisible(), true);
    await sharing.page.click('#share-btn');
    const shared = await sharing.page.evaluate(() => window.__shared);
    assert.equal(shared.length, 1);
    assert.equal(shared[0].url, expectedUrl);
    assert.ok(shared[0].title.length > 0);
    await sharing.close();

    const failing = await phone({ init: () => { Navigator.prototype.share = function () { return Promise.reject(new DOMException('no', 'NotAllowedError')); }; } });
    await load(failing.page);
    await openCover(failing.page);
    await failing.page.locator('#share-btn').scrollIntoViewIfNeeded();
    await failing.page.waitForTimeout(1300);
    await failing.page.click('#share-btn');
    await expectToast(failing.page, /복사/);
    assert.equal(await failing.page.evaluate(() => navigator.clipboard.readText()), expectedUrl, 'a refused share falls back to copying the link');
    await failing.close();
  });

  await test('scroll reveal is gentle and is switched off for reduced motion', async () => {
    const moving = await phone();
    await load(moving.page);
    const hiddenBefore = await moving.page.evaluate(() => { const all = document.querySelectorAll('.sheet .reveal'); return getComputedStyle(all[all.length - 1]).opacity; });
    assert.equal(hiddenBefore, '0', 'below the fold a block waits to be revealed');
    await openCover(moving.page);
    await walkPage(moving.page);
    await moving.page.waitForTimeout(600);
    const pending = await moving.page.evaluate(() => [...document.querySelectorAll('.sheet .reveal')].filter((el) => el.offsetParent !== null && !el.classList.contains('is-in')).length);
    assert.equal(pending, 0, 'after reading down the page everything has been revealed');
    await moving.close();

    const still = await phone({ reducedMotion: 'reduce' });
    await load(still.page);
    await openCover(still.page);
    await still.page.waitForTimeout(200);
    const state = await still.page.evaluate(() => [...document.querySelectorAll('.sheet .reveal')].filter((el) => el.offsetParent !== null)
      .map((el) => getComputedStyle(el)).filter((style) => style.opacity !== '1' || style.transform !== 'none').length);
    assert.equal(state, 0, 'with reduced motion nothing is faded or moved');
    assert.equal(await still.page.evaluate(() => getComputedStyle(document.querySelector('.cover__names')).animationName), 'none');
    await still.close();
  });

  for (const width of WIDTHS) {
    await test(`${width}px: no sideways scroll, readable text, comfortable targets`, async () => {
      await putDoc(SEED);        // measured with the gift section and the contacts filled in
      const { page, close } = await phone({ width, height: width === 360 ? 640 : width === 430 ? 932 : 844 });
      await load(page);
      const coverFits = await page.evaluate(() => {
        const sheet = document.querySelector('.cover__sheet');
        const action = document.querySelector('.cover__action').getBoundingClientRect();
        return { scrolls: sheet.scrollHeight > sheet.clientHeight + 1, bottom: action.bottom, height: window.innerHeight, sw: document.documentElement.scrollWidth };
      });
      assert.ok(!coverFits.scrolls && coverFits.bottom <= coverFits.height, `the cover fits the screen (${JSON.stringify(coverFits)})`);
      await openCover(page);
      await page.waitForFunction(() => !document.getElementById('gift').hidden, null, { timeout: 5000 });
      await page.evaluate(() => document.querySelectorAll('#gift details').forEach((el) => { el.open = true; }));
      await walkPage(page);
      const report = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const visible = (el) => el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
        const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${String(el.className.baseVal ?? el.className).split(' ')[0]}`;
        const wide = [...document.querySelectorAll('.sheet *, #bgm')].filter(visible)
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > vw + 0.5 || r.left < -0.5); }).map(name);
        const small = [...document.querySelectorAll('.sheet a[href], .sheet button, .sheet summary, #bgm')].filter(visible)
          .map((el) => ({ el, r: el.getBoundingClientRect() })).filter(({ r }) => r.width < 44 || r.height < 44)
          .map(({ el, r }) => `${name(el)} ${Math.round(r.width)}x${Math.round(r.height)}`);
        const reading = '.greet__text, .lead, .note, .hero__ko, .hero__ko small, .cal__when, .cal__dday span, .loc__addr p, .guide dd, .guide dd small, '
          + '.family__row span, .acc__who, .acc__num, .contacts__who, .closing__thanks, .epi__ref, .btn';
        const tiny = [...document.querySelectorAll(reading)].filter(visible)
          .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 15).map((el) => `${name(el)} ${getComputedStyle(el).fontSize}`);
        const clipped = [...document.querySelectorAll('.sheet .btn, .acc__no, .hero__name, .family__row > *, .cal__when strong, .loc__venue')].filter(visible)
          .filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline').map(name);
        return { vw, scrollWidth: document.documentElement.scrollWidth, wide, small, tiny, clipped };
      });
      assert.ok(report.scrollWidth <= report.vw, `page is ${report.scrollWidth}px wide in a ${report.vw}px window`);
      assert.deepEqual(report.wide, [], 'nothing sticks out of the screen');
      assert.deepEqual(report.small, [], 'every link and button is at least 44px');
      assert.deepEqual(report.tiny, [], 'reading text is at least 15px');
      assert.deepEqual(report.clipped, [], 'no text is cut off');
      if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, `e2e-full-${width}.png`), fullPage: true });
      await close();
    });
  }

  await test('nothing on the page or the owner page reads as provisional', async () => {
    await putDoc(EMPTY);
    const { page, close } = await phone();
    await load(page);
    const coverText = await page.evaluate(() => document.body.innerText);
    await openCover(page);
    await walkPage(page);
    const text = await page.evaluate(() => document.body.innerText);
    const attributes = await page.evaluate(() => [...document.querySelectorAll('[alt], [aria-label], [title], [placeholder]')]
      .map((el) => ['alt', 'aria-label', 'title', 'placeholder'].map((key) => el.getAttribute(key) || '').join(' ')).join('\n'));
    for (const [where, value] of [['cover', coverText], ['page', text], ['labels', attributes], ['title', await page.title()]]) {
      const found = PROVISIONAL.exec(value);
      assert.equal(found, null, `${where} contains "${found && found[0]}"`);
    }
    const emptyBlocks = await page.evaluate(() => [...document.querySelectorAll('.sheet section, .sheet header, .sheet footer')]
      .filter((el) => el.offsetParent !== null && el.innerText.trim().length < 4 && !el.querySelector('img, video, svg')).map((el) => el.id || el.className));
    assert.deepEqual(emptyBlocks, [], 'no section is shown empty');
    await close();

    const owner = await phone();
    await owner.page.goto(`${BASE_URL}/admin#k=${OWNER_KEY}`, { waitUntil: 'load' });
    await owner.page.waitForFunction(() => { const form = document.querySelector('form:not(#key-form)'); return form && form.offsetParent !== null; }, null, { timeout: 8000 });
    const ownerText = await owner.page.evaluate(() => document.body.innerText + '\n' + [...document.querySelectorAll('[placeholder], [aria-label]')]
      .map((el) => `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`).join('\n'));
    const found = PROVISIONAL.exec(ownerText);
    assert.equal(found, null, `the owner page contains "${found && found[0]}"`);
    await owner.close();
  });

  await test('no console errors, no blocked content, nothing from another host', async () => {
    assert.deepEqual(seen.pageErrors, [], 'script errors');
    assert.deepEqual(seen.consoleErrors, [], 'console errors');
    assert.deepEqual(seen.csp, [], 'Content-Security-Policy violations');
    assert.deepEqual(seen.external, [], 'requests to another host');
    assert.deepEqual(seen.failed, [], 'failed requests');
  });
}

const SEED_HIDDEN_NUMBER = '999999-00-999999';

let crashed = null;
try {
  await main();
} catch (error) {
  crashed = error;
} finally {
  if (before) {
    // put back what the owner had saved before the test
    const restore = { accounts: before.accounts || { bride: [], groom: [] }, contacts: before.contacts || [], bgm: before.bgm || '' };
    const result = await admin('PUT', restore).catch(() => null);
    if (!result || result.status !== 200) console.log('note: the stored document could not be put back');
  }
  if (browser) await browser.close();
  stopServer();
}

if (crashed) {
  console.error(`\nstopped: ${crashed.message}`);
  process.exit(1);
}
const failedTests = results.filter((result) => !result.ok);
console.log(`\n${results.length - failedTests.length} passed, ${failedTests.length} failed`);
process.exit(failedTests.length ? 1 : 0);
