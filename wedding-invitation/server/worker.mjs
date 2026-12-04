// Single-worker deployment: serves the built site out of the KV namespace and the two API routes.
// Used by tools/deploy_kv.mjs where direct asset upload is not available. __MANIFEST__ and
// __HEADERS__ are filled in at bundle time.
import * as info from '../functions/api/info.js';
import * as admin from '../functions/api/admin.js';

const MANIFEST = __MANIFEST__; // path -> { key, type, size, chunks, etag }
const HEADER_RULES = __HEADERS__; // [{ pattern, headers }]

function applyHeaders(pathname, headers) {
  for (const rule of HEADER_RULES) {
    const p = rule.pattern;
    const hit = p.endsWith('*') ? pathname.startsWith(p.slice(0, -1)) : pathname === p;
    if (hit) for (const [k, v] of Object.entries(rule.headers)) headers.set(k, v);
  }
  return headers;
}

async function api(mod, context) {
  const method = context.request.method;
  const name = 'onRequest' + method[0] + method.slice(1).toLowerCase();
  const handler = mod[name] || mod.onRequest;
  return handler(context);
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

function body(env, entry, start, end) {
  const chunkSize = entry.chunkSize;
  let index = Math.floor(start / chunkSize);
  const last = Math.floor(end / chunkSize);
  return new ReadableStream({
    async pull(controller) {
      if (index > last) { controller.close(); return; }
      const key = entry.chunks > 1 ? `${entry.key}#${index}` : entry.key;
      const buf = await env.INVITE_KV.get(key, { type: 'arrayBuffer', cacheTtl: 86400 });
      if (!buf) { controller.error(new Error('missing asset part')); return; }
      const base = index * chunkSize;
      const from = Math.max(start, base) - base;
      const to = Math.min(end, base + buf.byteLength - 1) - base + 1;
      controller.enqueue(new Uint8Array(buf, from, to - from));
      index += 1;
    },
  });
}

async function asset(request, env, pathname) {
  let path = pathname;
  if (path === '/') path = '/index.html';
  else if (!MANIFEST[path] && MANIFEST[path + '.html']) path += '.html';
  const entry = MANIFEST[path];
  if (!entry) {
    return new Response('찾으시는 페이지가 없습니다.', { status: 404, headers: applyHeaders(pathname, new Headers({ 'Content-Type': 'text/plain; charset=utf-8' })) });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const headers = new Headers({ 'Content-Type': entry.type, ETag: entry.etag, 'Accept-Ranges': 'bytes' });
  if (path.endsWith('.html')) headers.set('Cache-Control', 'no-cache');
  applyHeaders(pathname, headers);
  if (request.headers.get('If-None-Match') === entry.etag) return new Response(null, { status: 304, headers });
  const range = parseRange(request.headers.get('Range'), entry.size);
  if (range === 'invalid') {
    headers.set('Content-Range', `bytes */${entry.size}`);
    return new Response(null, { status: 416, headers });
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : entry.size - 1;
  headers.set('Content-Length', String(end - start + 1));
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${entry.size}`);
  const status = range ? 206 : 200;
  if (request.method === 'HEAD') return new Response(null, { status, headers });
  return new Response(body(env, entry, start, end), { status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const context = { request, env };
    let response;
    if (url.pathname === '/api/info') response = await api(info, context);
    else if (url.pathname === '/api/admin') response = await api(admin, context);
    else return asset(request, env, url.pathname);
    const out = new Response(response.body, response);
    for (const rule of HEADER_RULES) {
      if (rule.pattern === '/*') for (const [k, v] of Object.entries(rule.headers)) if (!out.headers.has(k)) out.headers.set(k, v);
    }
    return out;
  },
};
