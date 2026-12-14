// Unit tests for the invitation API. Run: node --test tests/api.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as adminRoute from '../functions/api/admin.js';
import * as infoRoute from '../functions/api/info.js';
import {
  KV_KEY,
  MAX_BODY_BYTES,
  cleanAccountNumber,
  cleanPhone,
  cleanText,
  publicView,
  sanitizeInfo,
  sha256Hex,
  timingSafeEqualHex,
} from '../server/shared.mjs';

const ORIGIN = 'https://invite.example';
const OWNER_KEY = 'test-owner-key-0123456789abcdefghij';
const cp = (code) => String.fromCodePoint(code);

class FakeKV {
  constructor() {
    this.map = new Map();
    this.puts = 0;
  }
  async get(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  async put(key, value) {
    this.puts += 1;
    this.map.set(key, value);
  }
}

async function makeEnv(overrides = {}) {
  return { INVITE_KV: new FakeKV(), ADMIN_KEY_HASH: await sha256Hex(OWNER_KEY), ...overrides };
}

function request(path, { method = 'GET', key, body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (key) init.headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (!init.headers['Content-Type']) init.headers['Content-Type'] = 'application/json';
  }
  return new Request(`${ORIGIN}${path}`, init);
}

const sample = () => ({
  accounts: {
    bride: [
      { role: '신부', bank: '국민은행', number: '123456-01-234567', holder: '홍길순', show: true },
      { role: '신부 아버지', bank: '농협은행', number: '301-0000-0000-01', holder: '홍아버지', show: false },
    ],
    groom: [{ role: '신랑', bank: '신한은행', number: '110 123 456789', holder: '김철수' }],
  },
  contacts: [
    { role: '신랑', name: '김철수', phone: '010-1234-5678', show: true },
    { role: '신부', name: '홍길순', phone: '', show: true },
  ],
  bgm: 'hymn-604',
});

test('guests get an empty document before anything is saved', async () => {
  const env = await makeEnv();
  const res = await infoRoute.onRequestGet({ request: request('/api/info'), env });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await res.json(), { accounts: { bride: [], groom: [] }, contacts: [], bgm: '', updatedAt: null });
});

test('saving requires the owner key', async () => {
  const env = await makeEnv();
  for (const key of [undefined, 'wrong-key-0123456789abcdefghijklm', 'short', `${OWNER_KEY}x`]) {
    const res = await adminRoute.onRequestPut({ request: request('/api/admin', { method: 'PUT', key, body: sample() }), env });
    assert.equal(res.status, 401, `key ${key} must be rejected`);
  }
  assert.equal(env.INVITE_KV.puts, 0, 'nothing may be written without the key');
  const read = await adminRoute.onRequestGet({ request: request('/api/admin'), env });
  assert.equal(read.status, 401);
});

test('nobody is the owner when the server hash is missing or malformed', async () => {
  for (const hash of [undefined, '', 'not-a-hash', 'abc']) {
    const env = await makeEnv({ ADMIN_KEY_HASH: hash });
    const res = await adminRoute.onRequestPut({
      request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body: sample() }),
      env,
    });
    assert.equal(res.status, 401);
  }
});

test('the owner can save, and guests then see only visible, filled rows', async () => {
  const env = await makeEnv();
  const put = await adminRoute.onRequestPut({
    request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body: sample(), headers: { Origin: ORIGIN } }),
    env,
  });
  assert.equal(put.status, 200);
  const saved = await put.json();
  assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(saved.accounts.groom[0].number, '110-123-456789', 'spaces become hyphens');
  assert.equal(saved.accounts.groom[0].show, true, 'show defaults to true');

  const full = await (await adminRoute.onRequestGet({ request: request('/api/admin', { key: OWNER_KEY }), env })).json();
  assert.equal(full.accounts.bride.length, 2, 'owner sees hidden rows too');

  const view = await (await infoRoute.onRequestGet({ request: request('/api/info'), env })).json();
  assert.deepEqual(view.accounts.bride, [{ role: '신부', bank: '국민은행', number: '123456-01-234567', holder: '홍길순' }]);
  assert.equal(view.accounts.groom.length, 1);
  assert.deepEqual(view.contacts, [{ role: '신랑', name: '김철수', phone: '010-1234-5678' }]);
  assert.equal(view.bgm, 'hymn-604');
  assert.ok(!JSON.stringify(view).includes('홍아버지'), 'hidden rows never reach guests');
});

test('cross-site writes are refused even with the key', async () => {
  const env = await makeEnv();
  const res = await adminRoute.onRequestPut({
    request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body: sample(), headers: { Origin: 'https://evil.example' } }),
    env,
  });
  assert.equal(res.status, 403);
  assert.equal(env.INVITE_KV.puts, 0);
});

test('bad input is rejected with readable reasons', async () => {
  const env = await makeEnv();
  const cases = [
    [{ accounts: { bride: [{ role: '신부', bank: '국민은행', number: '12-3', holder: '홍길순' }] } }, /너무 짧/],
    [{ accounts: { bride: [{ role: '신부', bank: '', number: '1234567890', holder: '홍길순' }] } }, /은행/],
    [{ accounts: { groom: [{ role: '신랑', bank: '신한은행', number: '1234567890', holder: '' }] } }, /예금주/],
    [{ accounts: { groom: new Array(7).fill({ role: 'x', bank: 'y', number: '1234567890', holder: 'z' }) } }, /6개까지/],
    [{ contacts: [{ role: '신랑', name: '김', phone: '123' }] }, /전화번호/],
    [{ bgm: 'Not Valid!' }, /배경음악/],
  ];
  for (const [body, pattern] of cases) {
    const res = await adminRoute.onRequestPut({ request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body }), env });
    assert.equal(res.status, 422);
    const data = await res.json();
    assert.ok(data.details.some((line) => pattern.test(line)), `${JSON.stringify(data.details)} should match ${pattern}`);
  }
  assert.equal(env.INVITE_KV.puts, 0);
});

test('music choice can be restricted to the tracks that exist', async () => {
  const env = await makeEnv({ BGM_IDS: 'hymn-604, grace' });
  const bad = await adminRoute.onRequestPut({ request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body: { bgm: 'other' } }), env });
  assert.equal(bad.status, 422);
  const good = await adminRoute.onRequestPut({ request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body: { bgm: 'grace' } }), env });
  assert.equal(good.status, 200);
});

test('malformed, oversized or non-JSON bodies are refused', async () => {
  const env = await makeEnv();
  const notJson = await adminRoute.onRequestPut({ request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body: '{oops' }), env });
  assert.equal(notJson.status, 400);
  const wrongType = await adminRoute.onRequestPut({
    request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body: 'a=1', headers: { 'Content-Type': 'text/plain' } }),
    env,
  });
  assert.equal(wrongType.status, 415);
  const huge = await adminRoute.onRequestPut({
    request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body: { pad: 'x'.repeat(MAX_BODY_BYTES) } }),
    env,
  });
  assert.equal(huge.status, 413);
  for (const value of [null, [], 'text', 42]) {
    const body = JSON.stringify(value);
    const res = await adminRoute.onRequestPut({ request: request('/api/admin', { method: 'PUT', key: OWNER_KEY, body }), env });
    assert.equal(res.status, 422);
  }
  assert.equal(env.INVITE_KV.puts, 0);
});

test('markup and invisible characters are stored as inert, trimmed text', async () => {
  const dirty = {
    accounts: {
      bride: [
        {
          role: '<img src=x onerror=alert(1)>',
          bank: `KB${cp(0x202e)}국민${cp(0x200b)}은행`,
          number: `${cp(0xff11)}234-56-7890123<script>`,
          holder: `  홍${cp(0x0a)}길${cp(0x09)}순  `,
        },
      ],
    },
    unknown: { nested: true },
  };
  const result = sanitizeInfo(dirty);
  assert.equal(result.ok, true);
  const row = result.value.accounts.bride[0];
  assert.equal(row.role, '<img src=x onerr', 'kept as plain text, cut to the 16-character limit');
  assert.equal(row.bank, 'KB국민은행');
  assert.equal(row.number, '1234-56-7890123', 'full-width digits become ASCII; markup is dropped');
  assert.equal(row.holder, '홍 길 순');
  assert.equal('unknown' in result.value, false, 'unknown keys are dropped');
});

test('a corrupt stored value never breaks the guest page', async () => {
  const env = await makeEnv();
  for (const stored of ['{not json', '[]', '"text"', 'null']) {
    env.INVITE_KV.map.set(KV_KEY, stored);
    const res = await infoRoute.onRequestGet({ request: request('/api/info'), env });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).accounts, { bride: [], groom: [] });
  }
  const noKv = await infoRoute.onRequestGet({ request: request('/api/info'), env: {} });
  assert.equal(noKv.status, 200);
});

test('other methods are refused', async () => {
  const env = await makeEnv();
  const post = await adminRoute.onRequest({ request: request('/api/admin', { method: 'POST', key: OWNER_KEY, body: {} }), env });
  assert.equal(post.status, 405);
  const del = await infoRoute.onRequest({ request: request('/api/info', { method: 'DELETE' }), env });
  assert.equal(del.status, 405);
});

test('helpers', () => {
  assert.equal(cleanText(`  a${cp(0)}b${cp(0x2028)}c  `, 10), 'ab c');
  assert.equal(cleanText({}, 10), '');
  assert.equal(cleanAccountNumber(`110${cp(0x2013)}123${cp(0x2014)}456${cp(0x2212)}789`), '110-123-456-789');
  assert.equal(cleanAccountNumber('--12 34--'), '12-34');
  assert.equal(cleanPhone('+82 10.1234.5678'), '+82-10-1234-5678');
  assert.equal(cleanPhone('010 1234 5678'), '010-1234-5678');
  assert.equal(timingSafeEqualHex('ab', 'ab'), true);
  assert.equal(timingSafeEqualHex('ab', 'ac'), false);
  assert.equal(timingSafeEqualHex('ab', 'abc'), false);
  assert.deepEqual(publicView(null).accounts, { bride: [], groom: [] });
  assert.deepEqual(publicView({ accounts: { bride: 'x' }, contacts: 'y' }).contacts, []);
});
