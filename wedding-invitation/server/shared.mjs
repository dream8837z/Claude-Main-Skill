// Shared logic for the invitation's small JSON API (Cloudflare Pages Functions).
//
// Stored document (KV key KV_KEY):
//   { version, accounts: { bride: Row[], groom: Row[] }, contacts: Contact[], bgm, updatedAt }
// Guests only ever receive publicView(document): rows the owner chose to show.

export const KV_KEY = 'info:v1';
export const MAX_BODY_BYTES = 16 * 1024;

export const LIMITS = Object.freeze({
  rowsPerSide: 6,
  contacts: 8,
  role: 16,
  bank: 20,
  number: 34,
  holder: 20,
  name: 20,
  phone: 20,
  bgm: 40,
});

const SIDES = ['bride', 'groom'];

// Control characters, zero-width characters and bidi overrides have no place in a
// name or an account number and can be used to disguise what is displayed.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
// Every kind of dash a phone keyboard may produce (hyphen, en/em dash, minus sign), plus whitespace.
const DASH_OR_SPACE = new RegExp('[' + '\\s\\p{Pd}' + String.fromCodePoint(0x2212) + ']', 'gu');

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

export function emptyInfo() {
  return { version: 1, accounts: { bride: [], groom: [] }, contacts: [], bgm: '', updatedAt: null };
}

export function cleanText(value, max) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).normalize('NFC').replace(/\s+/g, ' ').replace(INVISIBLE, '').trim().slice(0, max);
}

/** Account number: digits and single hyphens only. Returns '' when unusable. */
export function cleanAccountNumber(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const text = cleanText(String(value).normalize('NFKC'), LIMITS.number * 2);
  const normalized = text
    .replace(DASH_OR_SPACE, '-')
    .replace(/[^0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return normalized.slice(0, LIMITS.number).replace(/-$/, '');
}

/** Phone number: digits, hyphens and an optional leading plus. */
export function cleanPhone(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const text = cleanText(String(value).normalize('NFKC'), LIMITS.phone * 2);
  const plus = text.startsWith('+') ? '+' : '';
  const body = text
    .replace(DASH_OR_SPACE, '-')
    .replace(/[.]/g, '-')
    .replace(/[^0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return (plus + body).slice(0, LIMITS.phone).replace(/-$/, '');
}

function digitCount(text) {
  return (text.match(/[0-9]/g) || []).length;
}

function sanitizeRow(raw, errors, label) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${label}: 형식이 올바르지 않습니다.`);
    return null;
  }
  const row = {
    role: cleanText(raw.role, LIMITS.role),
    bank: cleanText(raw.bank, LIMITS.bank),
    number: cleanAccountNumber(raw.number),
    holder: cleanText(raw.holder, LIMITS.holder),
    show: raw.show !== false,
  };
  if (row.number && digitCount(row.number) < 7) {
    errors.push(`${label}: 계좌번호가 너무 짧습니다.`);
  }
  if (row.number && !row.bank) {
    errors.push(`${label}: 은행을 입력해 주세요.`);
  }
  if (row.number && !row.holder) {
    errors.push(`${label}: 예금주를 입력해 주세요.`);
  }
  return row;
}

function sanitizeContact(raw, errors, label) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${label}: 형식이 올바르지 않습니다.`);
    return null;
  }
  const contact = {
    role: cleanText(raw.role, LIMITS.role),
    name: cleanText(raw.name, LIMITS.name),
    phone: cleanPhone(raw.phone),
    show: raw.show !== false,
  };
  if (contact.phone && digitCount(contact.phone) < 8) {
    errors.push(`${label}: 전화번호가 너무 짧습니다.`);
  }
  return contact;
}

/**
 * Validate and normalise an owner-submitted document.
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
export function sanitizeInfo(input, allowedBgm = null) {
  const errors = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['요청 형식이 올바르지 않습니다.'] };
  }
  const value = emptyInfo();
  const accounts = input.accounts && typeof input.accounts === 'object' && !Array.isArray(input.accounts)
    ? input.accounts
    : {};
  for (const side of SIDES) {
    const rows = Array.isArray(accounts[side]) ? accounts[side] : [];
    if (rows.length > LIMITS.rowsPerSide) {
      errors.push(`계좌는 한쪽에 ${LIMITS.rowsPerSide}개까지 입력할 수 있습니다.`);
    }
    rows.slice(0, LIMITS.rowsPerSide).forEach((raw, index) => {
      const row = sanitizeRow(raw, errors, `${side === 'bride' ? '신부측' : '신랑측'} ${index + 1}번째 계좌`);
      if (row) value.accounts[side].push(row);
    });
  }
  const contacts = Array.isArray(input.contacts) ? input.contacts : [];
  if (contacts.length > LIMITS.contacts) {
    errors.push(`연락처는 ${LIMITS.contacts}개까지 입력할 수 있습니다.`);
  }
  contacts.slice(0, LIMITS.contacts).forEach((raw, index) => {
    const contact = sanitizeContact(raw, errors, `${index + 1}번째 연락처`);
    if (contact) value.contacts.push(contact);
  });
  const bgm = cleanText(input.bgm, LIMITS.bgm);
  if (bgm && !/^[a-z0-9][a-z0-9-]*$/.test(bgm)) {
    errors.push('배경음악 값이 올바르지 않습니다.');
  } else if (bgm && Array.isArray(allowedBgm) && !allowedBgm.includes(bgm)) {
    errors.push('선택할 수 없는 배경음악입니다.');
  } else {
    value.bgm = bgm;
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value };
}

/** What guests are allowed to see. */
export function publicView(info) {
  const source = info && typeof info === 'object' ? info : emptyInfo();
  const view = { accounts: { bride: [], groom: [] }, contacts: [], bgm: '', updatedAt: source.updatedAt || null };
  for (const side of SIDES) {
    const rows = Array.isArray(source.accounts?.[side]) ? source.accounts[side] : [];
    for (const row of rows) {
      if (row && row.show !== false && row.number) {
        view.accounts[side].push({ role: row.role || '', bank: row.bank || '', number: row.number, holder: row.holder || '' });
      }
    }
  }
  for (const contact of Array.isArray(source.contacts) ? source.contacts : []) {
    if (contact && contact.show !== false && contact.phone) {
      view.contacts.push({ role: contact.role || '', name: contact.name || '', phone: contact.phone });
    }
  }
  if (typeof source.bgm === 'string') view.bgm = source.bgm;
  return view;
}

export async function loadInfo(env) {
  if (!env || !env.INVITE_KV) return emptyInfo();
  let raw = null;
  try {
    raw = await env.INVITE_KV.get(KV_KEY);
  } catch {
    return emptyInfo();
  }
  if (!raw) return emptyInfo();
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...emptyInfo(), ...parsed };
    }
  } catch {
    // fall through to an empty document; a corrupt value must not break the invitation
  }
  return emptyInfo();
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Constant-time comparison of two equal-length hex strings. */
export function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * The owner proves who they are with a long random key (sent as a Bearer token).
 * Only the key's SHA-256 hash is configured on the server (ADMIN_KEY_HASH).
 * If the hash is missing or malformed, nobody is treated as the owner.
 */
export async function isOwner(request, env) {
  const expected = String(env?.ADMIN_KEY_HASH || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) return false;
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer ([A-Za-z0-9_-]{20,128})$/.exec(header);
  if (!match) return false;
  return timingSafeEqualHex(await sha256Hex(match[1]), expected);
}

/** Browsers send Origin on cross-site writes; refuse anything that is not this site. */
export function isSameOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export async function readJsonBody(request) {
  const type = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!type.startsWith('application/json')) {
    return { ok: false, status: 415, error: 'JSON 형식으로 보내 주세요.' };
  }
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: '내용이 너무 큽니다.' };
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: '내용이 너무 큽니다.' };
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer)) };
  } catch {
    return { ok: false, status: 400, error: '내용을 읽을 수 없습니다.' };
  }
}
