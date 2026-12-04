#!/usr/bin/env node
// Publish dist/ to Cloudflare Pages without the direct asset upload: the files are stored in the
// project's KV namespace (keyed by content hash) and one worker serves them together with the API.
// Needs CLOUDFLARE_ACCOUNT_ID; authentication comes from CLOUDFLARE_API_TOKEN or the session proxy.
// Usage: node tools/deploy_kv.mjs [--dry-run]
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const dryRun = process.argv.includes('--dry-run');
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!account) throw new Error('CLOUDFLARE_ACCOUNT_ID is not set');
const api = 'https://api.cloudflare.com/client/v4';
const auth = process.env.CLOUDFLARE_API_TOKEN ? { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } : {};
const CHUNK = 4 * 1024 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };

const toml = await readFile(path.join(root, 'wrangler.toml'), 'utf8');
const project = /^name\s*=\s*"([^"]+)"/m.exec(toml)[1];
const namespace = /\[\[kv_namespaces\]\][\s\S]*?id\s*=\s*"([^"]+)"/.exec(toml)[1];
const vars = Object.fromEntries([...(/\[vars\]([\s\S]*?)(?:\n\[|$)/.exec(toml)?.[1] ?? '').matchAll(/^(\w+)\s*=\s*"([^"]*)"/gm)].map((m) => [m[1], m[2]]));
const log = (step, detail) => console.log(`[${new Date().toISOString()}] ${step}${detail ? ' - ' + detail : ''}`);

async function call(method, url, init = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(api + url, { method, ...init, headers: { ...auth, ...(init.headers || {}) } });
    if (res.ok) return res;
    if (attempt >= 4 || (res.status < 500 && res.status !== 429)) throw new Error(`${method} ${url.replace(account, '<account>')} -> ${res.status} ${(await res.text()).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p)); else out.push(p);
  }
  return out;
}

function parseHeaders(text) {
  const rules = [];
  let current = null;
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { current = { pattern: line.trim(), headers: {} }; rules.push(current); }
    else if (current) { const i = line.indexOf(':'); current.headers[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  }
  return rules;
}

// 1. Manifest and the list of stored parts.
const manifest = {};
const parts = [];
for (const file of await walk(dist)) {
  const rel = '/' + path.relative(dist, file).split(path.sep).join('/');
  if (rel === '/_headers' || rel === '/_routes.json' || rel === '/_worker.js') continue;
  const data = await readFile(file);
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 32);
  const chunks = Math.max(1, Math.ceil(data.length / CHUNK));
  const key = `asset:${hash}`;
  manifest[rel] = { key, type: TYPES[path.extname(rel).toLowerCase()] || 'application/octet-stream', size: data.length, chunks, chunkSize: CHUNK, etag: `"${hash}"` };
  for (let i = 0; i < chunks; i += 1) parts.push({ key: chunks > 1 ? `${key}#${i}` : key, data: data.subarray(i * CHUNK, (i + 1) * CHUNK) });
}
log('manifest', `${Object.keys(manifest).length} files, ${parts.length} parts`);

// 2. Upload only the parts that are not stored yet (safe to re-run).
const existing = new Set();
for (let cursor = ''; ;) {
  const res = await (await call('GET', `/accounts/${account}/storage/kv/namespaces/${namespace}/keys?prefix=asset:&limit=1000${cursor ? '&cursor=' + cursor : ''}`)).json();
  for (const k of res.result) existing.add(k.name);
  cursor = res.result_info?.cursor; if (!cursor) break;
}
const missing = parts.filter((p) => !existing.has(p.key));
log('storage', `${existing.size} parts already stored, ${missing.length} to upload`);
if (!dryRun) {
  for (const p of missing) {
    await call('PUT', `/accounts/${account}/storage/kv/namespaces/${namespace}/values/${encodeURIComponent(p.key)}`, { body: p.data, headers: { 'Content-Type': 'application/octet-stream' } });
  }
  log('storage', 'upload finished');
}

// 3. Bundle the worker with the manifest baked in.
const rules = parseHeaders(await readFile(path.join(dist, '_headers'), 'utf8'));
await mkdir(path.join(root, '.cache'), { recursive: true });
const defines = path.join(root, '.cache', 'worker-defines.json');
await writeFile(defines, JSON.stringify({ manifest, rules }));
const bundle = path.join(root, '.cache', '_worker.js');
execFileSync(path.join(root, 'node_modules', '.bin', 'esbuild'), [path.join(root, 'server', 'worker.mjs'), '--bundle', '--format=esm', '--target=es2022',
  `--define:__MANIFEST__=${JSON.stringify(manifest)}`, `--define:__HEADERS__=${JSON.stringify(rules)}`, `--outfile=${bundle}`, '--log-level=warning'], { stdio: 'inherit' });
const workerCode = await readFile(bundle);
log('worker', `${(workerCode.length / 1024).toFixed(1)} KB`);
if (dryRun) { log('dry run', 'nothing published'); process.exit(0); }

// 4. Bindings, then the deployment itself.
const config = { kv_namespaces: { INVITE_KV: { namespace_id: namespace } }, env_vars: Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, { type: 'plain_text', value: v }])) };
await call('PATCH', `/accounts/${account}/pages/projects/${project}`, { body: JSON.stringify({ deployment_configs: { production: config, preview: config } }), headers: { 'Content-Type': 'application/json' } });
log('bindings', 'KV namespace and variables set');
const form = new FormData();
form.append('manifest', '{}');
form.append('branch', 'main');
form.append('_worker.js', new File([workerCode], '_worker.js', { type: 'application/javascript+module' }));
const dep = await (await call('POST', `/accounts/${account}/pages/projects/${project}/deployments`, { body: form })).json();
log('deployment', `${dep.result.id} ${dep.result.url}`);
