// End-to-end test of the owner's entry page (/admin) in a real browser.
//
//   1. serve the site locally, e.g.
//        npm run build && npx wrangler pages dev dist --ip 127.0.0.1 --port 8790
//      (.dev.vars holds the hash of the local owner key used below)
//   2. BASE_URL=http://127.0.0.1:8790 node tests/admin.e2e.mjs
//
// The test OVERWRITES the stored document and leaves it empty at the end, so it refuses to
// run against anything but a local server unless ALLOW_REMOTE=1 is set.
// Names are never written here: whatever /assets/site.json of the served site says is expected.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8790').replace(/\/+$/, '');
const OWNER_KEY = process.env.OWNER_KEY || 'local-dev-owner-key-000000000000';
const WRONG_KEY = 'wrong-key-0123456789abcdefghijklm';
const STORAGE_KEY = 'invite-owner-key';
const ORIGIN = new URL(BASE_URL).origin;
const WIDTHS = [320, 360, 390];
const CUSTOM_BANK = '__custom__';
const BANKS = [
  'KB국민은행', '신한은행', '우리은행', '하나은행', 'NH농협은행', 'IBK기업은행', 'SC제일은행',
  '카카오뱅크', '토스뱅크', '케이뱅크', '새마을금고', '우체국', '신협', '수협은행',
  '부산은행', '경남은행', '대구은행(iM뱅크)', '광주은행', '전북은행', '제주은행', '산업은행', '씨티은행',
];
const WORDS = { bride: { side: '신부측', self: '신부' }, groom: { side: '신랑측', self: '신랑' } };
const EMPTY_DOC = { accounts: { bride: [], groom: [] }, contacts: [], bgm: '' };

if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(BASE_URL).hostname) && process.env.ALLOW_REMOTE !== '1') {
  console.error(`Refusing to run against ${ORIGIN}: this test overwrites the stored data. Set ALLOW_REMOTE=1 to force.`);
  process.exit(2);
}

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
}

/* ------------------------------------------------------------------ small helpers */

async function api(method, { key = OWNER_KEY, body } = {}) {
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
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
  const result = await api('PUT', { body: doc });
  assert.equal(result.status, 200, `PUT /api/admin should work with the owner key (got ${result.status})`);
  return result.data;
}

async function publicInfo() {
  const response = await fetch(`${BASE_URL}/api/info`);
  assert.equal(response.status, 200);
  return response.json();
}

/** Names, order and tracks exactly as the served site publishes them (blank when there is no site.json). */
async function loadSite() {
  const site = {
    order: ['bride', 'groom'],
    people: { bride: { name: '', father: '', mother: '' }, groom: { name: '', father: '', mother: '' } },
    tracks: [],
    defaultTrack: '',
  };
  try {
    const response = await fetch(`${BASE_URL}/assets/site.json`);
    if (!response.ok) return site;
    const raw = await response.json();
    if (Array.isArray(raw.order) && raw.order.length === 2 && raw.order.every((side) => side in WORDS)) site.order = raw.order;
    for (const side of ['bride', 'groom']) {
      for (const field of ['name', 'father', 'mother']) {
        const value = raw.people?.[side]?.[field];
        if (typeof value === 'string') site.people[side][field] = value.trim();
      }
    }
    site.tracks = (raw.music?.tracks || []).filter((track) => track && typeof track.id === 'string');
    if (site.tracks.some((track) => track.id === raw.music?.default)) site.defaultTrack = raw.music.default;
  } catch {
    // generic labels
  }
  return site;
}

const results = [];
async function test(name, fn) {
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

/* ------------------------------------------------------------------ what every page is watched for */

const seen = {
  consoleErrors: [],   // { text, url }
  pageErrors: [],
  external: [],        // requests to another origin
  keyInUrl: [],        // the owner key must never be part of a URL that is requested
  authElsewhere: [],   // Authorization header on anything but /api/admin
  adminCalls: 0,
};
// "Failed to load resource" console lines are expected only for these paths (refused keys, refused
// content, and requests this test breaks on purpose).
const allowedFailures = new Set(['/api/admin']);

function watch(page) {
  page.dialogs = [];
  page.on('dialog', async (dialog) => {
    page.dialogs.push({ type: dialog.type(), message: dialog.message() });
    await dialog.accept().catch(() => {});
  });
  page.on('console', (message) => {
    if (message.type() === 'error') seen.consoleErrors.push({ text: message.text(), url: message.location().url || '' });
  });
  page.on('pageerror', (error) => seen.pageErrors.push(String(error && error.message ? error.message : error)));
  page.on('request', (request) => {
    const raw = request.url();
    if (raw.startsWith('data:') || raw.startsWith('blob:') || raw.startsWith('about:')) return;
    const url = new URL(raw);
    if (url.origin !== ORIGIN) seen.external.push(raw);
    if (raw.includes(OWNER_KEY) || raw.includes(WRONG_KEY)) seen.keyInUrl.push(url.pathname);
    const headers = request.headers();
    if (url.pathname === '/api/admin') {
      seen.adminCalls += 1;
      if (!/^Bearer [A-Za-z0-9_-]{20,128}$/.test(headers.authorization || '')) seen.authElsewhere.push('missing on /api/admin');
    } else if (headers.authorization) {
      seen.authElsewhere.push(url.pathname);
    }
  });
}

let browser;
const contexts = [];
async function newPage({ width = 390, height = 844 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  contexts.push(context);
  const page = await context.newPage();
  watch(page);
  return page;
}

async function openForm(page, path = '/admin') {
  await page.goto(`${BASE_URL}${path}#k=${OWNER_KEY}`);
  await page.locator('#view-form').waitFor({ state: 'visible' });
  await page.evaluate(() => document.fonts.ready);
}

const storedKey = (page) => page.evaluate((name) => window.localStorage.getItem(name), STORAGE_KEY);
const accountRow = (page, side, role) => page.locator(`[data-row="account"][data-side="${side}"][data-role="${role}"]`);
const contactRow = (page, role) => page.locator(`[data-row="contact"][data-role="${role}"]`);
const field = (row, name) => row.locator(`[data-field="${name}"]`);

async function fillAccount(page, side, role, { bank, number, holder, show }) {
  const row = accountRow(page, side, role);
  if (bank !== undefined) {
    if (BANKS.includes(bank) || bank === '') {
      await field(row, 'bank').selectOption(bank);
    } else {
      await field(row, 'bank').selectOption(CUSTOM_BANK);
      await field(row, 'bank-custom').fill(bank);
    }
  }
  if (number !== undefined) await field(row, 'number').fill(number);
  if (holder !== undefined) await field(row, 'holder').fill(holder);
  if (show !== undefined) await field(row, 'show').setChecked(show);
}

async function fillContact(page, role, { phone, show, name }) {
  const row = contactRow(page, role);
  if (role.includes(' ')) await page.locator('#parents').evaluate((details) => { details.open = true; });
  const nameInput = field(row, 'name');
  if (name !== undefined && (await nameInput.count())) await nameInput.fill(name);
  if (phone !== undefined) await field(row, 'phone').fill(phone);
  if (show !== undefined) await field(row, 'show').setChecked(show);
}

async function save(page) {
  await page.locator('#save').click();
}

async function saveOk(page) {
  await save(page);
  await page.locator('#savebar.is-success').waitFor({ state: 'visible' });
}

/** No sideways scrolling, inputs that do not trigger iOS zoom, controls a thumb can hit. */
async function checkLayout(page, label) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 700 });
    const report = await page.evaluate(() => {
      const shown = (el) => el.checkVisibility() && el.getClientRects().length > 0;
      const name = (el) => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className ? '.' + String(el.className).split(' ')[0] : ''}`;
      const problems = [];
      const viewport = document.documentElement.clientWidth;
      if (document.documentElement.scrollWidth > viewport) problems.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${viewport}`);
      for (const el of document.querySelectorAll('body *')) {
        if (!shown(el) || el.closest('.sr-only')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.right > viewport + 0.5 || rect.left < -0.5) problems.push(`${name(el)} sticks out (${Math.round(rect.left)}..${Math.round(rect.right)})`);
      }
      let typed = 0;
      for (const el of document.querySelectorAll('input:not([type=checkbox]):not([type=radio]), select, textarea')) {
        if (!shown(el)) continue;
        typed += 1;
        const size = parseFloat(getComputedStyle(el).fontSize);
        if (size < 16) problems.push(`${name(el)} font-size ${size}px < 16px`);
      }
      let controls = 0;
      for (const el of document.querySelectorAll('button, a[href], select, input, summary, label.switch, label.track__pick')) {
        if (!shown(el)) continue;
        controls += 1;
        const rect = el.getBoundingClientRect();
        if (rect.height < 44 || rect.width < 44) problems.push(`${name(el)} is ${Math.round(rect.width)}x${Math.round(rect.height)}, smaller than 44px`);
      }
      return { problems, typed, controls };
    });
    assert.deepEqual(report.problems, [], `${label} at ${width}px`);
    assert.ok(report.controls > 0, `${label} at ${width}px: nothing was measured`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
}

/* ------------------------------------------------------------------ the tests */

const site = await loadSite();
const people = site.people;
const hasTracks = site.tracks.length > 0;
// when the site has no names, the holder cannot be prefilled: type one
const holderOf = (side, who) => people[side][who] || '시험예금주';
const nameOf = (side, who) => people[side][who] || '시험이름';

async function main() {
  const reachable = await api('GET');
  assert.equal(reachable.status, 200, `GET ${BASE_URL}/api/admin with the owner key answered ${reachable.status}; is the server running with .dev.vars?`);
  await putDoc(EMPTY_DOC);
  browser = await chromium.launch();

  await test('no key: the key screen is shown and nothing is asked of the server', async () => {
    const page = await newPage();
    const before = seen.adminCalls;
    await page.goto(`${BASE_URL}/admin`);
    await page.locator('#view-key').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#view-form').isVisible(), false);
    assert.equal(await page.locator('#key-input').getAttribute('type'), 'password');
    assert.match(await page.locator('label[for="key-input"]').innerText(), /관리용 열쇠/);
    assert.match(await page.locator('#view-key').innerText(), /링크/);
    assert.equal(await page.locator('#key-message').isVisible(), false);
    assert.equal(await storedKey(page), null);
    assert.equal(seen.adminCalls, before, 'no request to /api/admin without a key');
    assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex, nofollow');
    assert.equal(await page.locator('meta[name="referrer"]').getAttribute('content'), 'no-referrer');
    assert.match(await page.locator('.lead').innerText(), /저장/);
    await checkLayout(page, 'key screen');
  });

  await test('wrong key: a clear message, nothing stored, and a way to enter it again', async () => {
    const page = await newPage();
    await page.goto(`${BASE_URL}/admin`);
    await page.locator('#key-input').fill('too-short');
    await page.locator('#key-submit').click();
    await page.locator('#key-message').waitFor({ state: 'visible' });
    assert.match(await page.locator('#key-message').innerText(), /모양이 맞지 않습니다/);

    await page.locator('#key-input').fill(WRONG_KEY);
    await page.locator('#key-submit').click();
    await page.locator('#key-message', { hasText: '열쇠가 맞지 않습니다' }).waitFor({ state: 'visible' });
    assert.equal(await storedKey(page), null, 'a refused key is not stored');
    assert.equal(await page.locator('#view-form').isVisible(), false);
    assert.equal(await page.locator('#key-input').isEditable(), true);
    await checkLayout(page, 'key screen with a message');

    // the same through a link
    await page.goto(`${BASE_URL}/admin#k=${WRONG_KEY}`);
    await page.locator('#key-message', { hasText: '들어올 수 없습니다' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('#view-key').isVisible(), true);
    assert.equal(await storedKey(page), null, 'a refused key from a link is removed again');
    assert.ok(!page.url().includes(WRONG_KEY), 'the key is taken out of the address bar');

    // ... and the right key typed by hand lets the owner in (pasting the whole link works too)
    await page.locator('#key-input').fill(`${BASE_URL}/admin#k=${OWNER_KEY}`);
    await page.locator('#key-submit').click();
    await page.locator('#view-form').waitFor({ state: 'visible' });
    assert.equal(await storedKey(page), OWNER_KEY);
  });

  await test('a key in the fragment is stored and removed from the URL (/admin and /admin.html)', async () => {
    for (const path of ['/admin', '/admin.html']) {
      const page = await newPage();
      await openForm(page, path);
      assert.equal(await storedKey(page), OWNER_KEY, `${path}: key stored`);
      assert.equal(await page.evaluate(() => window.location.hash), '', `${path}: fragment removed`);
      assert.ok(!page.url().includes(OWNER_KEY), `${path}: key not in the URL`);
      assert.equal(await page.evaluate(() => window.location.search), '', `${path}: nothing moved to the query`);
      assert.equal(await page.locator('#view-key').isVisible(), false);
      // a later visit without the fragment still works
      await page.goto(`${BASE_URL}/admin`);
      await page.locator('#view-form').waitFor({ state: 'visible' });
    }
  });

  await test('the form is prefilled from site.json, in its order', async () => {
    const page = await newPage();
    await openForm(page);
    const sides = await page.locator('#accounts .group').evaluateAll((nodes) => nodes.map((node) => node.dataset.side));
    assert.deepEqual(sides, site.order);
    const titles = await page.locator('#accounts .group__title').allInnerTexts();
    assert.deepEqual(titles.map((title) => title.split(/\s/)[0]), site.order.map((side) => WORDS[side].side));

    for (const side of ['bride', 'groom']) {
      const expected = [[WORDS[side].self, people[side].name], ['아버지', people[side].father], ['어머니', people[side].mother]];
      const roles = await page.locator(`[data-row="account"][data-side="${side}"]`).evaluateAll((nodes) => nodes.map((node) => node.dataset.role));
      assert.deepEqual(roles, expected.map(([role]) => role));
      for (const [role, name] of expected) {
        const row = accountRow(page, side, role);
        const heading = (await row.locator('.row__who').innerText()).replace(/\s+/g, ' ').trim();
        assert.equal(heading, name ? `${role} ${name}` : role);
        assert.equal(await field(row, 'holder').inputValue(), name, `${side} ${role}: holder prefilled with the name`);
        assert.equal(await field(row, 'number').inputValue(), '');
        assert.equal(await field(row, 'number').getAttribute('inputmode'), 'numeric');
        assert.equal(await field(row, 'bank').inputValue(), '');
        assert.equal(await field(row, 'show').isChecked(), true);
        assert.equal(await field(row, 'bank-custom').isVisible(), false);
      }
    }
    const options = await field(accountRow(page, 'bride', '신부'), 'bank').locator('option').allInnerTexts();
    assert.deepEqual(options, ['선택해 주세요', ...BANKS, '직접 입력']);

    const contactRoles = await page.locator('[data-row="contact"]').evaluateAll((nodes) => nodes.map((node) => node.dataset.role));
    const expectedContacts = site.order.map((side) => WORDS[side].self)
      .concat(site.order.flatMap((side) => [`${WORDS[side].self} 아버지`, `${WORDS[side].self} 어머니`]));
    assert.deepEqual(contactRoles, expectedContacts);
    for (const side of ['bride', 'groom']) {
      const row = contactRow(page, WORDS[side].self);
      assert.equal(await field(row, 'phone').getAttribute('inputmode'), 'tel');
      if (people[side].name) assert.match(await row.locator('.row__who').innerText(), new RegExp(people[side].name));
    }
    assert.equal(await contactRow(page, '신부 아버지').isVisible(), false, 'parents are folded away until wanted');

    assert.equal(await page.locator('#sec-music').isVisible(), hasTracks);
    assert.deepEqual(await page.locator('.track').evaluateAll((nodes) => nodes.map((node) => node.dataset.track)), site.tracks.map((track) => track.id));
    if (hasTracks) {
      const titlesShown = await page.locator('.track__title').allInnerTexts();
      assert.deepEqual(titlesShown, site.tracks.map((track) => String(track.title || track.id).replace(/\s+/g, ' ').trim()));
      const checked = await page.locator('.track__radio:checked').evaluateAll((nodes) => nodes.map((node) => node.value));
      assert.deepEqual(checked, site.defaultTrack ? [site.defaultTrack] : [], 'the default track is preselected');
    }
    assert.equal(await page.locator('#savebar').evaluate((bar) => getComputedStyle(bar).position), 'sticky');
    assert.equal(await page.locator('#save').isVisible(), true);
    await page.locator('#parents summary').click();
    await field(accountRow(page, 'groom', '어머니'), 'bank').selectOption(CUSTOM_BANK);
    await checkLayout(page, 'empty form, everything unfolded');
  });

  // one page carries the next few tests, like an owner working through the form
  const page = await newPage();
  const second = site.tracks.length > 1 ? site.tracks[1].id : site.tracks[0]?.id || '';
  let savedInfo = null;

  await test('fill and save: guests get exactly the rows that are switched on', async () => {
    await openForm(page);
    await fillAccount(page, 'bride', '신부', { bank: 'KB국민은행', number: '123456-01-234567', holder: holderOf('bride', 'name') });
    await fillAccount(page, 'bride', '아버지', { bank: '지역농협', number: '301-0000-0000-01', holder: holderOf('bride', 'father'), show: false });
    await fillAccount(page, 'bride', '어머니', { bank: '대구은행(iM뱅크)', number: '5081234567890', holder: holderOf('bride', 'mother') });
    await fillAccount(page, 'groom', '신랑', { bank: '신한은행', number: ' 110 123 456789 ', holder: holderOf('groom', 'name') });
    await fillContact(page, '신부', { phone: '010-2222-3333', show: false, name: nameOf('bride', 'name') });
    await fillContact(page, '신랑', { phone: '010-1234-5678', name: nameOf('groom', 'name') });
    await fillContact(page, '신랑 어머니', { phone: '010 7777 8888', name: nameOf('groom', 'mother') });
    if (second) await page.locator(`.track__radio[value="${second}"]`).check();

    assert.equal(await page.locator('#savebar').getAttribute('class'), 'savebar is-dirty');
    await checkLayout(page, 'filled form');
    await saveOk(page);

    assert.match(await page.locator('#save-msg').innerText(), /저장되었습니다/);
    const stamp = await page.locator('#save-msg time').getAttribute('datetime');
    assert.match(stamp, /^\d{4}-\d{2}-\d{2}T/, 'the saved time is shown');
    assert.match(await page.locator('#save-msg time').innerText(), /\d+월 \d+일/);
    const link = page.locator('#view-link');
    assert.equal(await link.isVisible(), true);
    assert.equal(await link.innerText(), '청첩장에서 확인하기');
    assert.equal(await link.getAttribute('href'), '/');
    assert.match(await page.locator('#saved-at').innerText(), /마지막 저장/);

    savedInfo = await publicInfo();
    assert.equal(savedInfo.updatedAt, stamp);
    assert.deepEqual(savedInfo.accounts, {
      bride: [
        { role: '신부', bank: 'KB국민은행', number: '123456-01-234567', holder: holderOf('bride', 'name') },
        { role: '어머니', bank: '대구은행(iM뱅크)', number: '5081234567890', holder: holderOf('bride', 'mother') },
      ],
      groom: [{ role: '신랑', bank: '신한은행', number: '110-123-456789', holder: holderOf('groom', 'name') }],
    });
    const visibleContacts = [
      { role: '신랑', name: nameOf('groom', 'name'), phone: '010-1234-5678' },
      { role: '신랑 어머니', name: nameOf('groom', 'mother'), phone: '010-7777-8888' },
    ];
    assert.deepEqual(savedInfo.contacts, site.order[0] === 'groom' ? visibleContacts : visibleContacts);
    assert.equal(savedInfo.bgm, second);
    await checkLayout(page, 'success state');
  });

  await test('a row that is switched off never reaches guests, but the owner keeps it', async () => {
    const text = JSON.stringify(await publicInfo());
    for (const secret of ['301-0000-0000-01', '지역농협', '010-2222-3333']) {
      assert.ok(!text.includes(secret), `${secret} must not be in /api/info`);
    }
    const full = (await api('GET')).data;
    const father = full.accounts.bride.find((row) => row.role === '아버지');
    assert.deepEqual(father, { role: '아버지', bank: '지역농협', number: '301-0000-0000-01', holder: holderOf('bride', 'father'), show: false });
    assert.deepEqual(full.contacts.find((contact) => contact.role === '신부'), { role: '신부', name: nameOf('bride', 'name'), phone: '010-2222-3333', show: false });
  });

  await test('after a save there is no leave warning, and a reload shows the saved values', async () => {
    page.dialogs.length = 0;
    await page.reload();
    await page.locator('#view-form').waitFor({ state: 'visible' });
    assert.deepEqual(page.dialogs, [], 'no "unsaved changes" dialog after a successful save');

    const self = accountRow(page, 'bride', '신부');
    assert.equal(await field(self, 'bank').inputValue(), 'KB국민은행');
    assert.equal(await field(self, 'number').inputValue(), '123456-01-234567');
    assert.equal(await field(self, 'show').isChecked(), true);
    const father = accountRow(page, 'bride', '아버지');
    assert.equal(await field(father, 'bank').inputValue(), CUSTOM_BANK);
    assert.equal(await field(father, 'bank-custom').isVisible(), true);
    assert.equal(await field(father, 'bank-custom').inputValue(), '지역농협');
    assert.equal(await field(father, 'number').inputValue(), '301-0000-0000-01');
    assert.equal(await field(father, 'show').isChecked(), false);
    assert.equal(await field(accountRow(page, 'bride', '어머니'), 'bank').inputValue(), '대구은행(iM뱅크)');
    assert.equal(await field(accountRow(page, 'groom', '신랑'), 'number').inputValue(), '110-123-456789', 'as the server normalised it');
    assert.equal(await field(accountRow(page, 'groom', '아버지'), 'number').inputValue(), '');
    assert.equal(await field(accountRow(page, 'groom', '아버지'), 'holder').inputValue(), people.groom.father);

    assert.equal(await field(contactRow(page, '신부'), 'phone').inputValue(), '010-2222-3333');
    assert.equal(await field(contactRow(page, '신부'), 'show').isChecked(), false);
    assert.equal(await field(contactRow(page, '신랑'), 'phone').inputValue(), '010-1234-5678');
    assert.equal(await page.locator('#parents').evaluate((details) => details.open), true, 'parents open because one has a number');
    assert.equal(await field(contactRow(page, '신랑 어머니'), 'phone').inputValue(), '010-7777-8888');
    if (second) assert.equal(await page.locator('.track__radio:checked').getAttribute('value'), second);
    assert.match(await page.locator('#saved-at').innerText(), /마지막 저장/);
    assert.equal(await page.locator('#save-msg').isVisible(), false, 'nothing pending right after loading');
  });

  await test('a short number: gentle hint first, then the server\'s message next to a summary at the top', async () => {
    const row = accountRow(page, 'groom', '아버지');
    await fillAccount(page, 'groom', '아버지', { bank: '우리은행', number: '12-3', holder: holderOf('groom', 'father') });
    await field(row, 'holder').blur();
    await row.locator('.hint').waitFor({ state: 'visible' });
    assert.match(await row.locator('.hint').innerText(), /조금 짧은 것 같습니다/);

    await save(page);
    const summary = page.locator('#summary');
    await summary.waitFor({ state: 'visible' });
    const summaryText = await summary.innerText();
    assert.match(summaryText, /저장하지 못했습니다/);
    assert.match(summaryText, /입력 내용을 확인해 주세요/, "the server's error line");
    assert.match(summaryText, /신랑측 2번째 계좌: 계좌번호가 너무 짧습니다\./, "the server's detail, word for word");
    assert.match(await row.locator('.row__error').innerText(), /계좌번호가 너무 짧습니다/);
    assert.equal(await field(row, 'number').getAttribute('aria-invalid'), 'true');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'summary');
    await page.waitForFunction(() => {
      const rect = document.getElementById('summary').getBoundingClientRect();
      return rect.top >= 0 && rect.top < window.innerHeight / 2;
    }, null, { timeout: 5000 });
    assert.equal(await page.locator('#savebar').getAttribute('class'), 'savebar is-error');
    assert.equal(await field(row, 'number').inputValue(), '12-3', 'what was typed stays');
    assert.deepEqual(await publicInfo(), savedInfo, 'nothing was saved');
    await checkLayout(page, 'error state');

    // the summary line leads to the row
    await summary.locator('.summary__jump').first().click();
    await page.waitForFunction(() => document.activeElement && document.activeElement.dataset.field === 'number');

    // fixing it clears the message and saving works again
    await field(row, 'number').fill('1002-345-678901');
    assert.equal(await row.locator('.row__error').isVisible(), false);
    assert.equal(await field(row, 'number').getAttribute('aria-invalid'), null);
    await saveOk(page);
    assert.equal(await summary.isVisible(), false);
    const info = await publicInfo();
    assert.deepEqual(info.accounts.groom[1], { role: '아버지', bank: '우리은행', number: '1002-345-678901', holder: holderOf('groom', 'father') });
  });

  await test('a short phone number is refused with the server\'s message', async () => {
    await fillContact(page, '신부 어머니', { phone: '123', name: nameOf('bride', 'mother') });
    await save(page);
    await page.locator('#summary').waitFor({ state: 'visible' });
    assert.match(await page.locator('#summary').innerText(), /번째 연락처: 전화번호가 너무 짧습니다\./);
    assert.match(await contactRow(page, '신부 어머니').locator('.row__error').innerText(), /전화번호가 너무 짧습니다/);
    await field(contactRow(page, '신부 어머니'), 'phone').fill('');
    await saveOk(page);
  });

  await test('the music choice is saved', async () => {
    if (!hasTracks) {
      assert.equal(await page.locator('#sec-music').isVisible(), false, 'no tracks: the section is hidden');
      return;
    }
    const choice = site.tracks[site.tracks.length - 1].id;
    await page.locator(`.track__radio[value="${choice}"]`).check();
    await saveOk(page);
    assert.equal((await publicInfo()).bgm, choice);
    await page.reload();
    await page.locator('#view-form').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.track__radio:checked').getAttribute('value'), choice);
    const first = site.tracks[0].id;
    await page.locator(`.track__radio[value="${first}"]`).check();
    await saveOk(page);
    assert.equal((await publicInfo()).bgm, first);
  });

  await test('preview: one track at a time, and it stops when saving', async () => {
    const playable = site.tracks.filter((track) => typeof track.src === 'string' && track.src);
    if (playable.length < 2) return;
    const [a, b] = playable;
    const button = (id) => page.locator(`.track__play[data-track="${id}"]`);
    const playing = () => page.evaluate(() => !document.getElementById('preview').paused);
    const chosen = await page.locator('.track__radio:checked').getAttribute('value');

    await button(a.id).click();
    await page.waitForFunction(() => !document.getElementById('preview').paused);
    assert.equal(await button(a.id).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#music-note').isVisible(), false, 'the preview plays');

    await button(b.id).click();
    await page.waitForFunction((src) => {
      const audio = document.getElementById('preview');
      return !audio.paused && new URL(audio.src).pathname === new URL(src, window.location.origin).pathname;
    }, b.src);
    assert.equal(await button(a.id).getAttribute('aria-pressed'), 'false');
    assert.equal(await button(b.id).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('audio').count(), 1, 'a single audio element');
    assert.equal(await page.locator('.track__radio:checked').getAttribute('value'), chosen, 'listening does not change the choice');

    await button(b.id).click();
    assert.equal(await playing(), false, 'pressing again pauses');
    assert.equal(await button(b.id).getAttribute('aria-pressed'), 'false');

    await button(a.id).click();
    await page.waitForFunction(() => !document.getElementById('preview').paused);
    await saveOk(page);
    assert.equal(await playing(), false, 'saving stops the preview');
    assert.equal(await page.locator('.track__play[aria-pressed="true"]').count(), 0);
  });

  await test('unsaved changes: a warning before leaving', async () => {
    await field(accountRow(page, 'groom', '어머니'), 'holder').fill('바뀐이름');
    await page.locator('#savebar.is-dirty').waitFor({ state: 'visible' });
    page.dialogs.length = 0;
    await page.reload();
    await page.locator('#view-form').waitFor({ state: 'visible' });
    assert.deepEqual(page.dialogs.map((dialog) => dialog.type), ['beforeunload']);
    assert.equal(await field(accountRow(page, 'groom', '어머니'), 'holder').inputValue(), people.groom.mother, 'the unsaved edit is gone after leaving');
  });

  await test('saving twice at once sends one request; the button is disabled meanwhile', async () => {
    let puts = 0;
    await page.route('**/api/admin', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      puts += 1;
      await new Promise((resolve) => setTimeout(resolve, 500));
      return route.continue();
    });
    await field(accountRow(page, 'groom', '어머니'), 'holder').fill(holderOf('groom', 'mother'));
    await page.evaluate(() => {
      const button = document.getElementById('save');
      button.click();
      button.click();
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    assert.equal(await page.locator('#save').isDisabled(), true);
    assert.match(await page.locator('#save').innerText(), /저장하는 중/);
    // (asked of the fieldset itself: Playwright's isDisabled() only answers for form controls)
    assert.equal(await page.locator('#fields').evaluate((el) => el.disabled), true, 'no edits while the request is on its way');
    assert.equal(await page.locator('#fields input').first().isDisabled(), true);
    await page.locator('#savebar.is-success').waitFor({ state: 'visible' });
    assert.equal(puts, 1);
    assert.equal(await page.locator('#save').isDisabled(), false);
    assert.equal((await page.locator('#save').innerText()).replace(/\s/g, ''), '저장');
    await page.unroute('**/api/admin');
  });

  await test('a failed save keeps what was typed and offers to try again', async () => {
    await page.route('**/api/admin', (route) => (route.request().method() === 'PUT' ? route.abort() : route.continue()));
    const number = field(accountRow(page, 'groom', '어머니'), 'number');
    await fillAccount(page, 'groom', '어머니', { bank: '카카오뱅크', number: '3333-01-1234567', holder: holderOf('groom', 'mother') });
    await save(page);
    await page.locator('#savebar.is-error').waitFor({ state: 'visible' });
    assert.match(await page.locator('#save-msg').innerText(), /저장하지 못했습니다/);
    assert.equal((await page.locator('#save').innerText()).replace(/\s/g, ''), '다시저장');
    assert.equal(await number.inputValue(), '3333-01-1234567');
    assert.equal(await page.locator('#save').isDisabled(), false);
    assert.equal(await page.locator('#summary').isVisible(), false);

    // the server answering with an error is handled the same way
    await page.unroute('**/api/admin');
    await page.route('**/api/admin', (route) => (route.request().method() === 'PUT'
      ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '저장하지 못했습니다. 잠시 후 다시 시도해 주세요.' }) })
      : route.continue()));
    await save(page);
    await page.locator('#save-msg', { hasText: '잠시 후 다시 시도해 주세요' }).waitFor({ state: 'visible' });
    assert.equal(await number.inputValue(), '3333-01-1234567');

    await page.unroute('**/api/admin');
    await saveOk(page); // the retry
    assert.equal((await publicInfo()).accounts.groom.at(-1).number, '3333-01-1234567');
  });

  await test('401 while saving: back to the key screen, and the typed content survives re-entering the key', async () => {
    await page.route('**/api/admin', (route) => (route.request().method() === 'PUT'
      ? route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: '관리용 링크가 올바르지 않습니다.' }) })
      : route.continue()));
    const number = field(accountRow(page, 'groom', '어머니'), 'number');
    await number.fill('3333-01-7654321');
    await save(page);
    await page.locator('#view-key').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#view-form').isVisible(), false);
    assert.match(await page.locator('#key-message').innerText(), /열쇠가 더 이상 맞지 않아/);
    assert.equal(await storedKey(page), null);
    await page.unroute('**/api/admin');

    await page.locator('#key-input').fill(OWNER_KEY);
    await page.locator('#key-submit').click();
    await page.locator('#view-form').waitFor({ state: 'visible' });
    assert.equal(await number.inputValue(), '3333-01-7654321', 'the edit was not thrown away');
    await saveOk(page);
    assert.equal((await publicInfo()).accounts.groom.at(-1).number, '3333-01-7654321');
  });

  await test('logout clears the key and empties the form', async () => {
    await field(accountRow(page, 'groom', '어머니'), 'holder').fill('저장안함');
    page.dialogs.length = 0;
    await page.locator('#logout').click();
    await page.locator('#view-key').waitFor({ state: 'visible' });
    assert.deepEqual(page.dialogs.map((dialog) => dialog.type), ['confirm'], 'asks first because something was unsaved');
    assert.equal(await storedKey(page), null);
    assert.match(await page.locator('#key-message').innerText(), /로그아웃했습니다/);
    assert.equal(await page.locator('#accounts').evaluate((node) => node.childElementCount), 0, 'nothing of the form is left in the page');
    assert.equal(await page.locator('#contacts').evaluate((node) => node.childElementCount), 0);
    page.dialogs.length = 0;
    await page.reload();
    await page.locator('#view-key').waitFor({ state: 'visible' });
    assert.deepEqual(page.dialogs, [], 'no leave warning after logging out');
    assert.equal(await page.locator('#view-form').isVisible(), false);
  });

  await test('the server cannot be reached: a retry button', async () => {
    const offline = await newPage();
    await offline.route('**/api/admin', (route) => route.abort());
    await offline.goto(`${BASE_URL}/admin#k=${OWNER_KEY}`);
    await offline.locator('#view-offline').waitFor({ state: 'visible' });
    assert.equal(await offline.locator('#retry').isVisible(), true);
    assert.equal(await storedKey(offline), OWNER_KEY, 'the key is kept: it was not refused');
    await checkLayout(offline, 'offline screen');
    await offline.unroute('**/api/admin');
    await offline.locator('#retry').click();
    await offline.locator('#view-form').waitFor({ state: 'visible' });
  });

  await test('rows this form does not know are kept, not dropped', async () => {
    await putDoc({
      accounts: {
        bride: [
          { role: '신부 아버지', bank: '국민은행', number: '111-222-333444', holder: '시험예금주', show: true },
          { role: '이모', bank: '우체국', number: '700-800-900100', holder: '시험이모', show: false },
        ],
        groom: [],
      },
      contacts: [{ role: '혼주 대표', name: '시험대표', phone: '02-123-4567', show: true }],
      bgm: '',
    });
    const extra = await newPage();
    await openForm(extra);
    const father = accountRow(extra, 'bride', '아버지');
    assert.equal(await field(father, 'number').inputValue(), '111-222-333444', '"신부 아버지" is the father row of the bride\'s side');
    assert.equal(await field(father, 'bank').inputValue(), CUSTOM_BANK, 'a bank name outside the list is kept as typed');
    assert.equal(await field(father, 'bank-custom').inputValue(), '국민은행');
    const aunt = accountRow(extra, 'bride', '이모');
    assert.equal(await aunt.count(), 1);
    assert.equal(await field(aunt, 'number').inputValue(), '700-800-900100');
    assert.equal(await field(aunt, 'show').isChecked(), false);
    const host = contactRow(extra, '혼주 대표');
    assert.equal(await field(host, 'phone').inputValue(), '02-123-4567');
    await checkLayout(extra, 'form with extra rows');

    await field(accountRow(extra, 'bride', '신부'), 'number').fill('1234567');
    await field(accountRow(extra, 'bride', '신부'), 'bank').selectOption('토스뱅크');
    await field(accountRow(extra, 'bride', '신부'), 'holder').fill(holderOf('bride', 'name'));
    await saveOk(extra);
    let full = (await api('GET')).data;
    assert.deepEqual(full.accounts.bride.map((row) => row.role), ['신부', '아버지', '어머니', '이모']);
    assert.deepEqual(full.accounts.bride[3], { role: '이모', bank: '우체국', number: '700-800-900100', holder: '시험이모', show: false });
    assert.deepEqual(full.contacts, [{ role: '혼주 대표', name: '시험대표', phone: '02-123-4567', show: true }]);

    // emptying the number removes such a row
    await field(accountRow(extra, 'bride', '이모'), 'number').fill('');
    await field(contactRow(extra, '혼주 대표'), 'phone').fill('');
    await saveOk(extra);
    full = (await api('GET')).data;
    assert.deepEqual(full.accounts.bride.map((row) => row.role), ['신부', '아버지', '어머니']);
    assert.deepEqual(full.contacts, []);
    assert.equal(await accountRow(extra, 'bride', '이모').count(), 0);
  });

  await test('without site.json and fonts.css the page still works, with generic labels', async () => {
    await putDoc(EMPTY_DOC);
    allowedFailures.add('/assets/site.json');
    allowedFailures.add('/assets/css/fonts.css');
    const bare = await newPage();
    await bare.route('**/assets/site.json', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }));
    await bare.route('**/assets/css/fonts.css', (route) => route.abort());
    await bare.route('**/api/admin', (route) => (route.request().method() === 'GET'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version: 1, accounts: { bride: [], groom: [] }, contacts: [], bgm: '', updatedAt: null }) })
      : route.continue()));
    await openForm(bare);
    assert.match(await bare.locator('#saved-at').innerText(), /아직 저장한 내용이 없습니다/);
    assert.deepEqual(await bare.locator('#accounts .group').evaluateAll((nodes) => nodes.map((node) => node.dataset.side)), ['bride', 'groom']);
    const self = accountRow(bare, 'bride', '신부');
    assert.equal((await self.locator('.row__who').innerText()).trim(), '신부');
    assert.equal(await field(self, 'holder').inputValue(), '');
    assert.equal(await bare.locator('#sec-music').isVisible(), false, 'no tracks known: no music section');
    assert.equal(await field(contactRow(bare, '신랑'), 'name').count(), 1, 'the name is asked for when the site does not give it');
    await checkLayout(bare, 'form without site.json');

    await fillAccount(bare, 'bride', '신부', { bank: '우체국', number: '100200-02-300400', holder: '시험예금주' });
    await fillContact(bare, '신랑', { phone: '010-9999-0000', name: '시험이름' });
    await saveOk(bare);
    const info = await publicInfo();
    assert.deepEqual(info.accounts.bride, [{ role: '신부', bank: '우체국', number: '100200-02-300400', holder: '시험예금주' }]);
    assert.deepEqual(info.contacts, [{ role: '신랑', name: '시험이름', phone: '010-9999-0000' }]);
  });

  await test('desktop: a centred column', async () => {
    const wide = await newPage({ width: 1280, height: 800 });
    await openForm(wide);
    const box = await wide.locator('.sheet').boundingBox();
    assert.ok(box.width <= 480, `column width ${box.width}`);
    assert.ok(Math.abs(box.x + box.width / 2 - 640) < 2, 'centred');
    assert.equal(await wide.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  });

  await test('no console errors, no page errors, nothing leaves this origin, the key is never in a URL', async () => {
    assert.deepEqual(seen.pageErrors, []);
    const unexpected = seen.consoleErrors.filter((entry) => {
      if (!entry.text.startsWith('Failed to load resource')) return true;
      let path = '';
      try {
        path = new URL(entry.url).pathname;
      } catch {
        path = '';
      }
      return !allowedFailures.has(path);
    });
    assert.deepEqual(unexpected, []);
    assert.deepEqual(seen.external, [], 'external requests');
    assert.deepEqual(seen.keyInUrl, [], 'the key appeared in a request URL');
    assert.deepEqual(seen.authElsewhere, [], 'Authorization header where it does not belong');
    assert.ok(seen.adminCalls > 10);
  });
}

let crashed = null;
try {
  await main();
} catch (error) {
  crashed = error;
} finally {
  for (const context of contexts) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  // leave nothing behind
  try {
    await putDoc(EMPTY_DOC);
    const info = await publicInfo();
    assert.deepEqual({ accounts: info.accounts, contacts: info.contacts, bgm: info.bgm }, EMPTY_DOC);
    console.log('ok   - stored document reset to empty');
  } catch (error) {
    results.push({ name: 'reset', ok: false });
    console.log(`FAIL - could not reset the stored document: ${error.message}`);
  }
}

const failed = results.filter((result) => !result.ok).length;
if (crashed) console.error(`\nThe run stopped early: ${crashed.stack || crashed}`);
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(crashed || failed ? 1 : 0);
