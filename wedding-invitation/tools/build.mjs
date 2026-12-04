#!/usr/bin/env node
// Builds the invitation into dist/ from src/ + a site config.
//
//   node tools/build.mjs [--config <path>] [--skip-og] [--quiet]
//
// Config: --config, else private/site.config.json when it exists, else site.config.example.json.
// Nothing personal lives in this file or in src/: every name, date, place and verse is read
// from the config while building, and the output (dist/) is git-ignored.
//
// Optional inputs (all git-ignored or generated):
//   private/photos/            -> gallery + hero photo   (override: INVITE_PHOTOS_DIR)
//   private/video/invitation.mp4 (+ poster.jpg)          (override: INVITE_VIDEO_DIR)
//   assets/audio/*.mp3         -> background music       (override: INVITE_AUDIO_DIR)
//   private/map.svg            -> the location sketch       (override: INVITE_MAP_FILE)
//   .cache/fonts/              -> font sources (python3 tools/fetch_fonts.py)
//
// A part that has no content (no photos, no film, no map, no music) is left out of the page.
//
// Node 22, built-in modules only. Spawns python3 for photos and font subsetting, and uses a local
// Chromium (Playwright, when installed) to draw the link-preview image.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "media-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
  "form-action 'self'; object-src 'none'";

const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);
const SIDES = ['bride', 'groom'];
const SIDE_TEXT = {
  bride: { role: '신부', group: '신부측', en: 'BRIDE' },
  groom: { role: '신랑', group: '신랑측', en: 'GROOM' },
};
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
// Wording that would make a finished invitation read like a draft.
const PROVISIONAL = /예정|\(안\)|시안|준비\s*중|TBD|coming soon|placeholder|lorem ipsum|Plate\s+[IVX]+\b/i;
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];
const WEEKDAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKDAYS_KO = ['일', '월', '화', '수', '목', '금', '토'];
const ORDINALS_EN = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
  'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth',
  'nineteenth', 'twentieth', 'twenty-first', 'twenty-second', 'twenty-third', 'twenty-fourth', 'twenty-fifth',
  'twenty-sixth', 'twenty-seventh', 'twenty-eighth', 'twenty-ninth', 'thirtieth', 'thirty-first'];

// Korean book name -> English, for the small Latin line under a verse reference.
// (Only the English name is ever written to the page.)
const BIBLE_BOOKS = {
  창세기: 'Genesis', 출애굽기: 'Exodus', 레위기: 'Leviticus', 민수기: 'Numbers', 신명기: 'Deuteronomy',
  여호수아: 'Joshua', 사사기: 'Judges', 룻기: 'Ruth', 사무엘상: '1 Samuel', 사무엘하: '2 Samuel',
  열왕기상: '1 Kings', 열왕기하: '2 Kings', 역대상: '1 Chronicles', 역대하: '2 Chronicles', 에스라: 'Ezra',
  느헤미야: 'Nehemiah', 에스더: 'Esther', 욥기: 'Job', 시편: 'Psalm', 잠언: 'Proverbs', 전도서: 'Ecclesiastes',
  아가: 'Song of Songs', 이사야: 'Isaiah', 예레미야: 'Jeremiah', 예레미야애가: 'Lamentations', 에스겔: 'Ezekiel',
  다니엘: 'Daniel', 호세아: 'Hosea', 요엘: 'Joel', 아모스: 'Amos', 오바댜: 'Obadiah', 요나: 'Jonah', 미가: 'Micah',
  나훔: 'Nahum', 하박국: 'Habakkuk', 스바냐: 'Zephaniah', 학개: 'Haggai', 스가랴: 'Zechariah', 말라기: 'Malachi',
  마태복음: 'Matthew', 마가복음: 'Mark', 누가복음: 'Luke', 요한복음: 'John', 사도행전: 'Acts', 로마서: 'Romans',
  고린도전서: '1 Corinthians', 고린도후서: '2 Corinthians', 갈라디아서: 'Galatians', 에베소서: 'Ephesians',
  빌립보서: 'Philippians', 골로새서: 'Colossians', 데살로니가전서: '1 Thessalonians',
  데살로니가후서: '2 Thessalonians', 디모데전서: '1 Timothy', 디모데후서: '2 Timothy', 디도서: 'Titus',
  빌레몬서: 'Philemon', 히브리서: 'Hebrews', 야고보서: 'James', 베드로전서: '1 Peter', 베드로후서: '2 Peter',
  요한일서: '1 John', 요한이서: '2 John', 요한삼서: '3 John', 유다서: 'Jude', 요한계시록: 'Revelation',
};

// ----------------------------------------------------------------------------- small helpers

const warnings = [];
const errors = [];
let quiet = false;

function log(message) {
  if (!quiet) console.log(message);
}
function warn(message) {
  warnings.push(message);
  console.warn(`warning: ${message}`);
}
function fail(message) {
  errors.push(message);
  console.error(`error: ${message}`);
}

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function text(value) {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}
function hashOf(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 8);
}
function kb(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}
function rel(file) {
  return path.relative(ROOT, file) || '.';
}
function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}
function emptyDir(dir) {
  // The folder itself is kept (a running dev server may be watching it); its contents are removed.
  fs.mkdirSync(dir, { recursive: true });
  for (const entry of fs.readdirSync(dir)) fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
}
function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

// ----------------------------------------------------------------------------- config

export function resolveConfigPath(explicit) {
  if (explicit) return path.resolve(explicit);
  const personal = path.join(ROOT, 'private', 'site.config.json');
  return fs.existsSync(personal) ? personal : path.join(ROOT, 'site.config.example.json');
}

export function loadConfig(file) {
  if (!fs.existsSync(file)) throw new Error(`config not found: ${file}`);
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (cause) {
    throw new Error(`config is not valid JSON (${rel(file)}): ${cause.message}`);
  }
  const problems = validateConfig(config);
  if (problems.length) {
    throw new Error(`config has ${problems.length} problem(s) (${rel(file)}):\n  - ${problems.join('\n  - ')}`);
  }
  return config;
}

export function validateConfig(config) {
  const problems = [];
  if (!isObject(config)) return ['the config must be a JSON object'];
  const need = (dotted, label = dotted) => {
    let node = config;
    for (const key of dotted.split('.')) node = isObject(node) ? node[key] : undefined;
    if (!text(node)) problems.push(`${label} is required (a non-empty text)`);
    return text(node);
  };

  const url = need('site.url');
  if (url) {
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) problems.push('site.url must start with https:// (or http://)');
    } catch {
      problems.push(`site.url is not a valid URL: ${url}`);
    }
  }

  const order = config.order;
  if (!Array.isArray(order) || order.length !== 2 || !SIDES.every((side) => order.includes(side))) {
    problems.push('order must list both "bride" and "groom", e.g. ["bride", "groom"]');
  }
  for (const side of SIDES) {
    need(`couple.${side}.name`);
    need(`couple.${side}.given`);
    const person = isObject(config.couple) && isObject(config.couple[side]) ? config.couple[side] : {};
    if ((text(person.father) || text(person.mother)) && !text(person.relation)) {
      problems.push(`couple.${side}.relation is required when a parent is named (e.g. "장녀", "차남")`);
    }
  }

  const datetime = need('event.datetime');
  if (datetime) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(datetime)
      || Number.isNaN(new Date(datetime).getTime())) {
      problems.push('event.datetime must be an ISO date-time with an offset, e.g. "2030-05-18T12:00:00+09:00"');
    }
  }
  need('event.dateText');
  need('event.service');

  need('venue.name');
  need('venue.address');
  const venue = isObject(config.venue) ? config.venue : {};
  for (const key of ['lat', 'lng']) {
    if (typeof venue[key] !== 'number' || !Number.isFinite(venue[key])) problems.push(`venue.${key} must be a number`);
  }
  if (typeof venue.lat === 'number' && Math.abs(venue.lat) > 90) problems.push('venue.lat must be between -90 and 90');
  if (typeof venue.lng === 'number' && Math.abs(venue.lng) > 180) problems.push('venue.lng must be between -180 and 180');
  for (const key of ['naverPlaceId', 'kakaoPlaceId']) {
    if (text(venue[key]) && !/^\d+$/.test(text(venue[key]))) problems.push(`venue.${key} must be digits only (or empty)`);
  }
  if (venue.transport !== undefined && !isObject(venue.transport)) problems.push('venue.transport must be an object');
  if (venue.mapCredit !== undefined && typeof venue.mapCredit !== 'string') problems.push('venue.mapCredit must be a text');

  for (const key of ['opening', 'closing']) {
    need(`verses.${key}.text`);
    need(`verses.${key}.ref`);
  }
  for (const key of ['greeting', 'film']) {
    const verse = isObject(config.verses) ? config.verses[key] : undefined;
    if (verse !== undefined && (!isObject(verse) || !text(verse.text) || !text(verse.ref))) {
      problems.push(`verses.${key} needs both "text" and "ref" (or remove it)`);
    }
  }

  if (!Array.isArray(config.greeting) || !config.greeting.length || !config.greeting.every((line) => text(line))) {
    problems.push('greeting must be a list of non-empty lines');
  }

  if (config.music !== undefined) {
    if (!isObject(config.music) || (config.music.tracks !== undefined && !Array.isArray(config.music.tracks))) {
      problems.push('music.tracks must be a list');
    } else {
      (config.music.tracks || []).forEach((track, index) => {
        if (!isObject(track) || !/^[a-z0-9][a-z0-9-]*$/.test(text(track.id))) {
          problems.push(`music.tracks[${index}].id must use lower-case letters, digits and hyphens`);
        } else if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.mp3$/.test(text(track.file))) {
          problems.push(`music.tracks[${index}].file must be a plain .mp3 file name`);
        } else if (!text(track.title)) {
          problems.push(`music.tracks[${index}].title is required`);
        }
      });
    }
  }
  if (config.credits !== undefined && !(Array.isArray(config.credits) && config.credits.every((line) => text(line)))) {
    problems.push('credits must be a list of non-empty lines (or remove it)');
  }
  return problems;
}

// ----------------------------------------------------------------------------- template engine
//
//   {{path.to.value}}           HTML-escaped value        {{{path}}}   raw value
//   {{#if path}}..{{else}}..{{/if}}    {{#unless path}}..{{/unless}}
//   {{#each list}}..{{/each}}   inside: fields of the item, {{this}}, {{@index}}, {{@number}}, {{@first}}, {{@last}}
//   {{> relative/file.svg}}     the file's contents, inserted as they are (relative to src/)

const TAG = /\{\{\{\s*([^{}]+?)\s*\}\}\}|\{\{\s*([#/>]?)\s*([^{}]*?)\s*\}\}/g;

function parseTemplate(source, name) {
  const root = { type: 'root', children: [] };
  const stack = [root];
  let branch = root.children;
  let last = 0;
  const lineOf = (index) => source.slice(0, index).split('\n').length;
  for (const match of source.matchAll(TAG)) {
    if (match.index > last) branch.push({ type: 'text', value: source.slice(last, match.index) });
    last = match.index + match[0].length;
    const line = lineOf(match.index);
    if (match[1] !== undefined) {
      branch.push({ type: 'raw', path: match[1], line });
      continue;
    }
    const [, , sigil, body] = match;
    if (sigil === '>') {
      branch.push({ type: 'include', file: body, line });
    } else if (sigil === '#') {
      const [kind, arg] = body.split(/\s+/);
      if (!['if', 'unless', 'each'].includes(kind) || !arg) {
        throw new Error(`${name}:${line}: unknown block {{#${body}}}`);
      }
      const node = { type: kind, path: arg, children: [], otherwise: [], line };
      branch.push(node);
      stack.push(node);
      branch = node.children;
    } else if (sigil === '/') {
      const node = stack.pop();
      if (!node || node.type !== body) throw new Error(`${name}:${line}: {{/${body}}} does not close a block`);
      const parent = stack[stack.length - 1];
      branch = parent.type === 'root' ? parent.children : parent.inElse ? parent.otherwise : parent.children;
    } else if (body === 'else') {
      const node = stack[stack.length - 1];
      if (!node || node.type === 'root' || node.type === 'each') throw new Error(`${name}:${line}: stray {{else}}`);
      node.inElse = true;
      branch = node.otherwise;
    } else {
      branch.push({ type: 'value', path: body, line });
    }
  }
  if (last < source.length) branch.push({ type: 'text', value: source.slice(last) });
  if (stack.length > 1) throw new Error(`${name}:${stack[stack.length - 1].line}: block is never closed`);
  return root.children;
}

function lookup(scopes, dotted) {
  const parts = dotted.split('.');
  const head = parts[0];
  let value;
  let found = false;
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const scope = scopes[i];
    if (head === 'this') {
      if ('this' in scope) {
        value = scope.this;
        found = true;
        break;
      }
    } else if (head in scope) {
      value = scope[head];
      found = true;
      break;
    } else if (isObject(scope.this) && head in scope.this) {
      value = scope.this[head];
      found = true;
      break;
    }
  }
  if (!found) return undefined;
  for (const key of parts.slice(1)) {
    if (value === null || value === undefined) return undefined;
    value = value[key];
  }
  return value;
}

function truthy(value) {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

function renderNodes(nodes, scopes, context) {
  let out = '';
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        out += node.value;
        break;
      case 'value':
      case 'raw': {
        const value = lookup(scopes, node.path);
        if (value === undefined || value === null) {
          throw new Error(`${context.name}:${node.line}: nothing to print for {{${node.path}}}`);
        }
        out += node.type === 'raw' ? String(value) : escapeHtml(value);
        break;
      }
      case 'include': {
        const file = path.join(context.base, node.file);
        if (!fs.existsSync(file)) throw new Error(`${context.name}:${node.line}: include not found: ${node.file}`);
        context.includes.add(path.resolve(file));
        out += fs.readFileSync(file, 'utf8').replace(/^<\?xml[^>]*\?>\s*/, '').trim();
        break;
      }
      case 'if':
      case 'unless': {
        const on = truthy(lookup(scopes, node.path)) === (node.type === 'if');
        out += renderNodes(on ? node.children : node.otherwise, scopes, context);
        break;
      }
      case 'each': {
        const list = lookup(scopes, node.path);
        if (list === undefined || list === null) break;
        if (!Array.isArray(list)) throw new Error(`${context.name}:${node.line}: {{#each ${node.path}}} is not a list`);
        list.forEach((item, index) => {
          const scope = { this: item, '@index': index, '@number': index + 1, '@first': index === 0, '@last': index === list.length - 1 };
          out += renderNodes(node.children, [...scopes, scope], context);
        });
        break;
      }
      default:
        throw new Error(`unknown template node: ${node.type}`);
    }
  }
  return out;
}

function includesOf(nodes, base, found = new Set()) {
  for (const node of nodes) {
    if (node.type === 'include') found.add(path.resolve(base, node.file));
    if (node.children) includesOf(node.children, base, found);
    if (node.otherwise) includesOf(node.otherwise, base, found);
  }
  return found;
}

/**
 * Render a template file under src/ with the model.
 * Returns { html, includes }: includes = every partial the template names, used or not.
 */
export function renderTemplate(file, model) {
  const name = rel(file);
  const context = { name, base: SRC, includes: new Set() };
  const tree = parseTemplate(fs.readFileSync(file, 'utf8'), name);
  const html = renderNodes(tree, [model], context);
  return { html, includes: includesOf(tree, SRC) };
}

// ----------------------------------------------------------------------------- text shaping

/** Display width of a text in "full-width character" units (Hangul = 1, Latin about half, space about a third). */
function units(value) {
  let total = 0;
  for (const ch of value) {
    if (ch === ' ') total += 0.32;
    else if (ch.codePointAt(0) < 0x2000) total += 0.56;
    else total += 1;
  }
  return total;
}

const CLAUSE_END = /[라며면고다요][,.;:!?]?$|[,.;:!?]$/;
const TOPIC_END = /[은는]$/;

/**
 * Break a verse into balanced lines that fit a narrow phone. A line break written into the
 * config text ("\n") always wins; otherwise breaks are chosen between words so that lines are of
 * similar length, preferring the end of a clause.
 */
export function verseLines(value, maxUnits) {
  const manual = String(value).split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (manual.length > 1) return manual;
  const words = (manual[0] || '').split(' ').filter(Boolean);
  if (words.length <= 1) return [words.join(' ')];
  const total = units(words.join(' ')) + 2; // + the two quotation brackets
  const fewest = Math.max(1, Math.ceil(total / maxUnits));
  let best = null;
  const lineUnits = (from, to, first, lastLine) => units(words.slice(from, to).join(' ')) + (first ? 1 : 0) + (lastLine ? 1 : 0);
  const search = (count, start, breaks) => {
    if (breaks.length === count - 1) {
      const edges = [0, ...breaks, words.length];
      const widths = [];
      for (let i = 0; i < count; i += 1) widths.push(lineUnits(edges[i], edges[i + 1], i === 0, i === count - 1));
      const widest = Math.max(...widths);
      const narrowest = Math.min(...widths);
      let cost = widest + 0.5 * (widest - narrowest) + (count - fewest) * 1.5;
      if (widest > maxUnits) cost += 40 * (widest - maxUnits);
      for (const at of breaks) {
        if (CLAUSE_END.test(words[at - 1])) cost -= 5;
        else if (TOPIC_END.test(words[at - 1])) cost -= 1.5;
      }
      if (!best || cost < best.cost - 1e-9) best = { cost, edges };
      return;
    }
    for (let at = start; at < words.length; at += 1) search(count, at + 1, [...breaks, at]);
  };
  for (let count = fewest; count <= Math.min(words.length, fewest + 1); count += 1) search(count, 1, []);
  const lines = [];
  for (let i = 0; i < best.edges.length - 1; i += 1) lines.push(words.slice(best.edges[i], best.edges[i + 1]).join(' '));
  return lines;
}

function englishReference(ref) {
  const match = /^(\S+)\s*(\d[\d\s:.,\-~–—]*)$/.exec(String(ref).trim());
  if (!match || !BIBLE_BOOKS[match[1]]) return '';
  return `${BIBLE_BOOKS[match[1]]} ${match[2].replace(/\s+/g, '').replace(/~/g, '-')}`;
}

function verseModel(verse, maxUnits) {
  if (!isObject(verse) || !text(verse.text)) return null;
  return {
    lines: verseLines(verse.text, maxUnits),
    ref: text(verse.ref),
    refEn: englishReference(verse.ref),
  };
}

// ----------------------------------------------------------------------------- date (always Asia/Seoul)

function kstParts(datetime) {
  const shifted = new Date(new Date(datetime).getTime() + KST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

function eventModel(config) {
  const p = kstParts(config.event.datetime);
  const two = (n) => String(n).padStart(2, '0');
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const cells = [];
  const firstWeekday = new Date(Date.UTC(p.year, p.month - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
  for (let i = 0; i < firstWeekday; i += 1) cells.push({ label: '', empty: true, sun: false, on: false });
  for (let day = 1; day <= daysInMonth; day += 1) {
    cells.push({ label: String(day), empty: false, sun: (firstWeekday + day - 1) % 7 === 0, on: day === p.day });
  }
  while (cells.length % 7) cells.push({ label: '', empty: true, sun: false, on: false });
  return {
    datetime: text(config.event.datetime),
    dateText: text(config.event.dateText),
    service: text(config.event.service),
    numeric: `${p.year}. ${two(p.month)}. ${two(p.day)}`,
    sub: `${WEEKDAYS_EN[p.weekday].slice(0, 3).toUpperCase()} · ${hour12}:${two(p.minute)} ${p.hour < 12 ? 'AM' : 'PM'}`,
    english: `${WEEKDAYS_EN[p.weekday]}, the ${ORDINALS_EN[p.day - 1]} of ${MONTHS_EN[p.month - 1]}`,
    monthEn: MONTHS_EN[p.month - 1],
    year: String(p.year),
    calendarLabel: `${p.year}년 ${p.month}월 달력. ${p.day}일 ${WEEKDAYS_KO[p.weekday]}요일이 ${text(config.event.service)} 날입니다.`,
    weekdays: WEEKDAYS_KO.map((label, index) => ({ label, sun: index === 0 })),
    cells,
  };
}

// ----------------------------------------------------------------------------- media

function listPhotoFiles(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs.readdirSync(dir).filter((name) => !name.startsWith('.') && PHOTO_EXTS.has(path.extname(name).toLowerCase()));
}

/** Runs tools/process_photos.py. Returns { hero, photos } with bare file names, or an empty result. */
function processPhotos(photosDir, configPath, outDir) {
  const empty = { hero: null, photos: [], og: null };
  const files = listPhotoFiles(photosDir);
  if (!files.length) return empty;
  const script = path.join(ROOT, 'tools', 'process_photos.py');
  if (!fs.existsSync(script)) {
    warn(`${files.length} photo(s) found but tools/process_photos.py is missing: building without photos`);
    return empty;
  }
  log(`photos: processing ${files.length} file(s) from ${rel(photosDir)}`);
  const run = spawnSync('python3', [script, '--photos', photosDir, '--config', configPath, '--out', outDir], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  // The script prints the original file names; they are not echoed here on purpose.
  if (run.error || run.status !== 0) {
    const reason = run.error ? run.error.message : (run.stderr || '').trim().split('\n').slice(-3).join(' | ');
    warn(`process_photos.py failed (${reason || `exit ${run.status}`}): building without photos`);
    fs.rmSync(outDir, { recursive: true, force: true });
    return empty;
  }
  for (const line of (run.stderr || '').split('\n')) if (line.startsWith('warning:')) warn(`photos: ${line.slice(8).trim()}`);
  const manifestFile = path.join(outDir, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (cause) {
    warn(`photos: manifest.json could not be read (${cause.message}): building without photos`);
    fs.rmSync(outDir, { recursive: true, force: true });
    return empty;
  }
  fs.rmSync(manifestFile, { force: true }); // site.json is the published copy
  const usable = (entry) => isObject(entry) && text(entry.src) && text(entry.thumb)
    && Number(entry.width) > 0 && Number(entry.height) > 0
    && fs.existsSync(path.join(outDir, path.basename(entry.src))) && fs.existsSync(path.join(outDir, path.basename(entry.thumb)));
  const photos = (Array.isArray(manifest.photos) ? manifest.photos : []).filter((entry) => {
    if (usable(entry)) return true;
    warn('photos: an entry of manifest.json is incomplete and was skipped');
    return false;
  }).map((entry) => ({
    id: text(entry.id),
    src: path.basename(entry.src),
    thumb: path.basename(entry.thumb),
    width: Number(entry.width),
    height: Number(entry.height),
    orientation: text(entry.orientation) || (entry.width >= entry.height ? 'landscape' : 'portrait'),
  }));
  let hero = null;
  if (isObject(manifest.hero)) hero = photos.find((photo) => photo.id === text(manifest.hero.id)) || null;
  let og = null;
  if (hero && text(manifest.hero.og) && fs.existsSync(path.join(outDir, path.basename(manifest.hero.og)))) {
    og = path.join(outDir, path.basename(manifest.hero.og));
  }
  log(`photos: ${photos.length} processed${hero ? `, hero = ${hero.id}` : ''}`);
  return { hero, photos, og };
}

function jpegSize(file) {
  // Reads the frame header (SOFn) of a JPEG. Returns null when it cannot be found.
  const data = fs.readFileSync(file);
  let pos = 2;
  while (pos + 9 < data.length && data[pos] === 0xff) {
    const marker = data[pos + 1];
    const size = data.readUInt16BE(pos + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: data.readUInt16BE(pos + 5), width: data.readUInt16BE(pos + 7) };
    }
    pos += 2 + size;
  }
  return null;
}

function svgSize(file) {
  const head = fs.readFileSync(file, 'utf8').slice(0, 4000);
  const tag = /<svg\b[^>]*>/i.exec(head);
  if (!tag) return null;
  const viewBox = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(tag[0]);
  if (viewBox) return { width: Number(viewBox[1]), height: Number(viewBox[2]) };
  const width = /\bwidth\s*=\s*["']([\d.]+)(px)?["']/i.exec(tag[0]);
  const height = /\bheight\s*=\s*["']([\d.]+)(px)?["']/i.exec(tag[0]);
  return width && height ? { width: Number(width[1]), height: Number(height[1]) } : null;
}

/** Rows of thumbnails that keep every photo's own proportions (no cropping, no layout shift). */
function galleryRows(photos, url) {
  const ratioOf = (photo) => photo.width / photo.height;
  const pack = (list, lead) => {
    const rows = [];
    let row = [];
    let sum = 0;
    const flush = () => {
      if (row.length) rows.push({ items: row, sum });
      row = [];
      sum = 0;
    };
    list.forEach((photo, at) => {
      const ratio = ratioOf(photo);
      const opening = at < lead; // the first `lead` photos share the opening row
      if (row.length && !opening && (at === lead || (row.length >= 2 && sum >= 1.25) || row.length === 3 || sum + ratio > 2.6)) flush();
      row.push(photo);
      sum += ratio;
    });
    flush();
    return rows;
  };
  let rows = pack(photos, 0);
  // A photo left alone on the last line looks forgotten: open with a row of three instead when that settles it.
  if (rows.length > 1 && rows[rows.length - 1].items.length === 1 && photos.length >= 5
    && photos.slice(0, 3).reduce((sum, photo) => sum + ratioOf(photo), 0) <= 2.6) {
    const again = pack(photos, 3);
    if (again[again.length - 1].items.length > 1) rows = again;
  }
  let index = 0;
  return rows.map((entry) => {
    const narrow = entry.sum < 1 ? Math.round(Math.max(48, Math.min(100, (entry.sum / 1.34) * 100))) : 100;
    return {
      style: narrow < 100 ? `width:${narrow}%` : '',
      items: entry.items.map((photo) => {
        const share = ((photo.width / photo.height) / entry.sum) * (narrow / 100);
        const scale = Math.min(1, 640 / Math.max(photo.width, photo.height));
        const thumbWidth = Math.max(1, Math.round(photo.width * scale));
        const item = {
          index,
          number: index + 1,
          href: url(`assets/photos/${photo.src}`),
          thumb: url(`assets/photos/${photo.thumb}`),
          srcset: `${url(`assets/photos/${photo.thumb}`)} ${thumbWidth}w, ${url(`assets/photos/${photo.src}`)} ${photo.width}w`,
          sizes: `(max-width: 480px) calc((100vw - 40px) * ${share.toFixed(3)}), ${Math.round(440 * share)}px`,
          width: photo.width,
          height: photo.height,
          grow: (photo.width / photo.height).toFixed(4),
        };
        index += 1;
        return item;
      }),
    };
  });
}

// ----------------------------------------------------------------------------- model

function personModel(config, side) {
  const person = config.couple[side];
  const parents = [text(person.father), text(person.mother)].filter(Boolean).join(' · ');
  return {
    side,
    role: SIDE_TEXT[side].role,
    group: SIDE_TEXT[side].group,
    groupEn: SIDE_TEXT[side].en,
    name: text(person.name),
    given: text(person.given),
    english: text(person.english),
    father: text(person.father),
    mother: text(person.mother),
    parents,
    relation: text(person.relation),
  };
}

function venueModel(config) {
  const venue = config.venue;
  const name = text(venue.name);
  const address = text(venue.address);
  const full = [text(venue.denomination), name].filter(Boolean).join(' ');
  const naverId = text(venue.naverPlaceId);
  const kakaoId = text(venue.kakaoPlaceId);
  const transport = isObject(venue.transport) ? venue.transport : {};
  const guide = [['subway', '지하철'], ['bus', '버스'], ['parking', '주차']]
    .map(([key, label]) => {
      const lines = (Array.isArray(transport[key]) ? transport[key] : [transport[key]]).map(text).filter(Boolean);
      return { label, first: lines[0] || '', rest: lines.slice(1) };
    })
    .filter((row) => row.first);
  const phone = text(venue.phone);
  return {
    name,
    denomination: text(venue.denomination),
    hall: text(venue.hall),
    full: [full, text(venue.hall)].filter(Boolean).join(' '),
    address,
    phone,
    telHref: phone ? `tel:${phone.replace(/[^0-9+]/g, '')}` : '',
    naverUrl: naverId
      ? `https://map.naver.com/p/entry/place/${naverId}`
      : `https://map.naver.com/p/search/${encodeURIComponent(`${name} ${address}`)}`,
    kakaoUrl: kakaoId
      ? `https://place.map.kakao.com/${kakaoId}`
      : `https://map.kakao.com/link/to/${encodeURIComponent(name)},${venue.lat},${venue.lng}`,
    tmapUrl: `tmap://route?goalname=${encodeURIComponent(name)}&goalx=${venue.lng}&goaly=${venue.lat}`,
    guide,
    hasGuide: guide.length > 0,
  };
}

/**
 * Everything the templates print. `media` describes what was found for this build:
 *   { hero, photos, video: { src, poster } | null, tracks: [{ id, title, file }], defaultTrack, map, og, url }
 */
export function buildModel(config, media = {}) {
  const url = media.url || ((file) => `/${file}`);
  const people = config.order.map((side) => personModel(config, side));
  const event = eventModel(config);
  const venue = venueModel(config);
  const siteUrl = text(config.site.url).replace(/\/+$/, '');
  const namesJoined = people.map((person) => person.name).join(' · ');
  const givenJoined = people.map((person) => person.given).join(' · ');
  const title = `${namesJoined} ${event.service}에 초대합니다`;
  const description = `${event.dateText} · ${venue.name}`;

  const photos = media.photos || [];
  const hero = media.hero || null;
  const galleryPhotos = photos; // every photo, in order; the hero photo opens the gallery as well
  const tracks = media.tracks || [];
  const defaultTrack = tracks.find((track) => track.id === media.defaultTrack) || tracks[0] || null;
  const filmVerse = verseModel(isObject(config.verses) ? config.verses.film : null, 14);
  const og = media.og || { width: 800, height: 400, version: '' };

  let heroPhoto = null;
  if (hero) {
    const scale = Math.min(1, 640 / Math.max(hero.width, hero.height));
    heroPhoto = {
      src: url(`assets/photos/${hero.src}`),
      srcset: `${url(`assets/photos/${hero.thumb}`)} ${Math.round(hero.width * scale)}w, ${url(`assets/photos/${hero.src}`)} ${hero.width}w`,
      width: hero.width,
      height: hero.height,
      alt: `${people.map((person) => `${person.role} ${person.name}`).join(', ')}의 사진`,
    };
  }

  const credits = [...(Array.isArray(config.credits) ? config.credits.map(text) : [])];

  return {
    title,
    description,
    siteUrl,
    pageUrl: `${siteUrl}/`,
    ogImage: `${siteUrl}/assets/img/og.jpg${og.version ? `?v=${og.version}` : ''}`,
    ogImageWidth: og.width,
    ogImageHeight: og.height,
    noindex: !(isObject(config.site) && config.site.noindex === false),
    people,
    first: people[0],
    second: people[1],
    namesJoined,
    givenJoined,
    event,
    venue,
    verses: {
      opening: verseModel(config.verses.opening, 12.5),
      greeting: verseModel(config.verses.greeting, 14),
      film: filmVerse,
      closing: verseModel(config.verses.closing, 12.5),
    },
    greeting: config.greeting.map(text),
    hero: { photo: heroPhoto },
    film: {
      video: media.video || null,
      verseAlone: !media.video && Boolean(filmVerse),
    },
    gallery: {
      rows: galleryPhotos.length ? galleryRows(galleryPhotos, url) : null,
      count: galleryPhotos.length,
    },
    map: media.map && media.map.src ? media.map : null,
    og: {
      // paths relative to dist/, because the card is rendered from a file
      photo: hero ? `assets/photos/${hero.src}` : '',
      focus: text(isObject(config.photos) ? config.photos.heroFocus : '') || '50% 34%',
      english: people.map((person) => person.english).filter(Boolean).join(' & '),
    },
    music: defaultTrack ? { src: url(`assets/audio/${defaultTrack.file}`), title: defaultTrack.title } : null,
    credits,
  };
}

// ----------------------------------------------------------------------------- build steps

function parseArgs(argv) {
  const args = { config: '', skipOg: false, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config') {
      args.config = argv[i + 1] || '';
      i += 1;
      if (!args.config) throw new Error('--config needs a path');
    } else if (arg.startsWith('--config=')) {
      args.config = arg.slice('--config='.length);
    } else if (arg === '--skip-og') {
      args.skipOg = true;
    } else if (arg === '--quiet') {
      args.quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function copySource() {
  // Templates are rendered, not copied; SVG partials that were inlined are dropped afterwards.
  const skip = new Set([path.join(SRC, 'index.html'), path.join(SRC, 'og.html')]);
  let count = 0;
  for (const file of walk(SRC)) {
    if (skip.has(file) || path.basename(file).startsWith('.')) continue;
    copyFile(file, path.join(DIST, path.relative(SRC, file)));
    count += 1;
  }
  return count;
}

function collectMusic(config, audioDir) {
  const listed = isObject(config.music) && Array.isArray(config.music.tracks) ? config.music.tracks : [];
  const onDisk = fs.existsSync(audioDir)
    ? fs.readdirSync(audioDir).filter((name) => name.toLowerCase().endsWith('.mp3') && !name.startsWith('.'))
    : [];
  for (const name of onDisk) copyFile(path.join(audioDir, name), path.join(DIST, 'assets', 'audio', name));
  const tracks = [];
  for (const track of listed) {
    if (onDisk.includes(text(track.file))) {
      tracks.push({ id: text(track.id), title: text(track.title), file: text(track.file) });
    } else {
      warn(`music: "${text(track.id)}" is listed in the config but ${rel(path.join(audioDir, text(track.file)))} does not exist: track dropped`);
    }
  }
  const used = new Set(tracks.map((track) => track.file));
  for (const name of onDisk) if (!used.has(name)) warn(`music: ${name} is not listed in config.music.tracks (copied, but unused)`);
  let defaultTrack = isObject(config.music) ? text(config.music.default) : '';
  if (tracks.length && !tracks.some((track) => track.id === defaultTrack)) {
    if (defaultTrack) warn(`music: default track "${defaultTrack}" is not available: using "${tracks[0].id}"`);
    defaultTrack = tracks[0].id;
  }
  if (!tracks.length) {
    defaultTrack = '';
    if (listed.length) warn('music: no track file exists, so the page is built without music');
  }
  return { tracks, defaultTrack };
}

function collectVideo(videoDir) {
  const film = path.join(videoDir, 'invitation.mp4');
  if (!fs.existsSync(film)) return null;
  const size = fs.statSync(film).size;
  if (size > 25 * 1024 * 1024) {
    fail(`video: ${rel(film)} is ${kb(size)}; Cloudflare Pages refuses files over 25 MiB`);
    return null;
  }
  copyFile(film, path.join(DIST, 'assets', 'video', 'invitation.mp4'));
  const poster = path.join(videoDir, 'poster.jpg');
  const hasPoster = fs.existsSync(poster);
  if (hasPoster) copyFile(poster, path.join(DIST, 'assets', 'video', 'poster.jpg'));
  else warn('video: poster.jpg is missing next to invitation.mp4 (the film shows no still before it is played)');
  return { file: 'invitation.mp4', poster: hasPoster ? 'poster.jpg' : '', ...videoSize(film) };
}

/** Frame size of the film (ffprobe); the usual 4:5 portrait frame when it cannot be read. */
function videoSize(file) {
  const run = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
    '-of', 'csv=p=0:s=x', file], { encoding: 'utf8' });
  const match = /^(\d+)x(\d+)/.exec((run.stdout || '').trim());
  if (!run.error && run.status === 0 && match && Number(match[1]) > 0 && Number(match[2]) > 0) {
    return { width: Number(match[1]), height: Number(match[2]) };
  }
  warn('video: the frame size could not be read (ffprobe); assuming 1080 x 1350');
  return { width: 1080, height: 1350 };
}

function collectMap(config, mapFile) {
  if (!fs.existsSync(mapFile)) return null;
  const file = path.join(DIST, 'assets', 'img', 'map.svg');
  copyFile(mapFile, file);
  const size = svgSize(file);
  if (!size) warn('map: could not read the size of the map (viewBox); assuming 800 x 1000');
  const source = fs.readFileSync(file, 'utf8');
  if (/<script\b|\son[a-z]+\s*=|(?:href|src)\s*=\s*["']\s*(?:https?:)?\/\//i.test(source)) {
    warn('map: the SVG contains a script, an event handler or an outside link (the page shows it as an image, so none of them run)');
  }
  let credit = text(config.venue.mapCredit);
  if (!credit) {
    const inFile = /data-credit\s*=\s*"([^"]+)"/.exec(source);
    credit = inFile ? inFile[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim() : '';
  }
  if (!credit && /openstreetmap/i.test(source)) credit = '지도 © OpenStreetMap 기여자';
  return { width: size ? size.width : 800, height: size ? size.height : 1000, credit };
}

/** Appends ?v=<content hash> to local asset URLs in attributes of every HTML file and url() of every CSS file. */
function bustCaches(skipCss) {
  const versionFor = (fromFile, target) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target) || /[?#]/.test(target)) return null;
    const file = target.startsWith('/')
      ? path.join(DIST, target)
      : path.resolve(path.dirname(fromFile), target);
    if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
    return hashOf(file);
  };
  let touched = 0;
  const all = walk(DIST);
  for (const file of all.filter((name) => name.endsWith('.css') && !skipCss.has(name))) {
    const before = fs.readFileSync(file, 'utf8');
    const after = before.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, quote, target) => {
      if (target.startsWith('data:')) return whole;
      const version = versionFor(file, target);
      if (!version) return whole;
      touched += 1;
      return `url(${quote}${target}?v=${version}${quote})`;
    });
    if (after !== before) fs.writeFileSync(file, after);
  }
  for (const file of all.filter((name) => name.endsWith('.html'))) {
    const before = fs.readFileSync(file, 'utf8');
    const after = before.replace(/(\s(?:href|src|poster|data-[a-z-]+)=")((?:\.{0,2}\/)*assets\/[^"\s]+)(")/g, (whole, head, target, tail) => {
      const version = versionFor(file, target);
      if (!version) return whole;
      touched += 1;
      return `${head}${target}?v=${version}${tail}`;
    });
    if (after !== before) fs.writeFileSync(file, after);
  }
  return touched;
}

function writeHeaders(noindex) {
  const lines = [
    '# Written by tools/build.mjs (Cloudflare Pages _headers).',
    '/*',
    `  Content-Security-Policy: ${CSP}`,
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    ...(noindex ? ['  X-Robots-Tag: noindex, nofollow'] : []),
    '  Permissions-Policy: geolocation=(), camera=(), microphone=()',
    '',
    '/assets/*',
    '  Cache-Control: public, max-age=3600',
    '',
    '/admin*',
    '  Referrer-Policy: no-referrer',
    '  Cache-Control: no-store',
    '',
  ];
  fs.writeFileSync(path.join(DIST, '_headers'), lines.join('\n'));
}

function buildFonts(configPath, scan) {
  const script = path.join(ROOT, 'tools', 'build_fonts.py');
  const args = [script, '--config', configPath,
    '--out', path.join(DIST, 'assets', 'fonts'), '--css', path.join(DIST, 'assets', 'css', 'fonts.css')];
  for (const target of scan) args.push('--scan', target);
  const run = spawnSync('python3', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (run.stdout && !quiet) process.stdout.write(run.stdout.replace(/^/gm, '  '));
  if (run.error || run.status !== 0) {
    const reason = run.error ? run.error.message : (run.stderr || '').trim().split('\n').slice(-4).join('\n    ');
    fail(`fonts: tools/build_fonts.py failed\n    ${reason}`);
    // Keep the page usable with system fonts rather than leaving a broken stylesheet link.
    const css = path.join(DIST, 'assets', 'css', 'fonts.css');
    if (!fs.existsSync(css)) {
      fs.mkdirSync(path.dirname(css), { recursive: true });
      fs.writeFileSync(css, '/* fonts were not built */\n');
    }
    return false;
  }
  return true;
}

function summary(started) {
  const files = walk(DIST).map((file) => ({ file, size: fs.statSync(file).size }));
  const total = files.reduce((sum, entry) => sum + entry.size, 0);
  const group = (test) => files.filter((entry) => test(path.relative(DIST, entry.file))).reduce((sum, entry) => sum + entry.size, 0);
  console.log('');
  console.log(`dist/: ${files.length} files, ${kb(total)}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  const rows = [
    ['html', group((name) => name.endsWith('.html'))],
    ['css + js', group((name) => /\.(css|js)$/.test(name))],
    ['fonts', group((name) => name.startsWith(`assets${path.sep}fonts`))],
    ['images', group((name) => name.startsWith(`assets${path.sep}img`))],
    ['photos', group((name) => name.startsWith(`assets${path.sep}photos`))],
    ['audio', group((name) => name.startsWith(`assets${path.sep}audio`))],
    ['video', group((name) => name.startsWith(`assets${path.sep}video`))],
  ];
  for (const [label, size] of rows) if (size) console.log(`  ${label.padEnd(9)} ${kb(size).padStart(10)}`);
  console.log('largest:');
  for (const entry of [...files].sort((a, b) => b.size - a.size).slice(0, 8)) {
    console.log(`  ${kb(entry.size).padStart(10)}  ${path.relative(DIST, entry.file)}`);
  }
  if (warnings.length) {
    console.log(`warnings (${warnings.length}):`);
    for (const message of warnings) console.log(`  - ${message}`);
  } else {
    console.log('warnings: none');
  }
  if (errors.length) {
    console.log(`errors (${errors.length}):`);
    for (const message of errors) console.log(`  - ${message}`);
  }
}

export async function build(options = {}) {
  const started = Date.now();
  quiet = Boolean(options.quiet);
  const configPath = resolveConfigPath(options.config);
  const config = loadConfig(configPath);
  log(`config: ${rel(configPath)}`);

  for (const required of ['index.html', 'assets/css/style.css', 'assets/js/app.js']) {
    if (!fs.existsSync(path.join(SRC, required))) throw new Error(`src/${required} is missing`);
  }

  emptyDir(DIST);
  const copied = copySource();
  log(`src: ${copied} file(s) copied`);

  // --- media found for this build
  const photosDir = path.resolve(ROOT, process.env.INVITE_PHOTOS_DIR || path.join('private', 'photos'));
  const videoDir = path.resolve(ROOT, process.env.INVITE_VIDEO_DIR || path.join('private', 'video'));
  const audioDir = path.resolve(ROOT, process.env.INVITE_AUDIO_DIR || path.join('assets', 'audio'));
  const photoOut = path.join(DIST, 'assets', 'photos');
  const { hero, photos, og: photoOg } = processPhotos(photosDir, configPath, photoOut);
  const video = collectVideo(videoDir);
  const { tracks, defaultTrack } = collectMusic(config, audioDir);
  const mapInfo = collectMap(config, path.resolve(ROOT, process.env.INVITE_MAP_FILE || path.join('private', 'map.svg')));

  const versions = new Map();
  const url = (file) => {
    const full = path.join(DIST, file);
    if (!versions.has(file)) versions.set(file, fs.existsSync(full) ? hashOf(full) : '');
    const version = versions.get(file);
    return `/${file}${version ? `?v=${version}` : ''}`;
  };

  // --- link preview image: drawn below from src/og.html once the fonts exist; the plain crop of
  //     the hero photo made by process_photos.py is kept only as a fallback
  const ogFile = path.join(DIST, 'assets', 'img', 'og.jpg');
  let og = { width: 800, height: 400, version: '' };

  const media = {
    url,
    hero,
    photos,
    tracks,
    defaultTrack,
    video: video ? {
      src: url(`assets/video/${video.file}`),
      poster: video.poster ? url(`assets/video/${video.poster}`) : '',
      width: video.width,
      height: video.height,
    } : null,
    map: mapInfo ? { src: '/assets/img/map.svg', ...mapInfo } : null,
    og,
  };

  // --- fonts need the finished text, the text needs nothing from the fonts: render, subset, then the card
  const indexTemplate = path.join(SRC, 'index.html');
  const included = new Set();
  const renderIndex = () => {
    const { html, includes } = renderTemplate(indexTemplate, buildModel(config, media));
    for (const file of includes) included.add(file);
    fs.writeFileSync(path.join(DIST, 'index.html'), html);
  };
  renderIndex();

  const ogTemplate = path.join(SRC, 'og.html');
  const ogPage = path.join(DIST, '__og.html');
  if (fs.existsSync(ogTemplate)) {
    const { html, includes } = renderTemplate(ogTemplate, buildModel(config, media));
    for (const file of includes) included.add(file);
    fs.writeFileSync(ogPage, html);
  }

  const fontsOk = buildFonts(configPath, [SRC, DIST]);

  if (options.skipOg) {
    warn('og: --skip-og was given, so the link preview card was not drawn');
  } else if (!fs.existsSync(ogTemplate)) {
    warn('og: src/og.html is missing, so the link preview card was not drawn');
  } else {
    try {
      const { makeOg } = await import(pathToFileURL(path.join(ROOT, 'tools', 'make_og.mjs')).href);
      const result = await makeOg({ htmlPath: ogPage, outPath: ogFile });
      if (result.ok) {
        log(`og: ${rel(ogFile)} ${result.width}x${result.height}, ${kb(result.bytes)} (quality ${result.quality})`);
        if (!fontsOk) warn('og: drawn without the invitation fonts');
      } else {
        warn(`og: link preview card not drawn (${result.reason})`);
      }
    } catch (cause) {
      warn(`og: link preview card not drawn (${cause.message})`);
    }
  }
  fs.rmSync(ogPage, { force: true });
  if (!fs.existsSync(ogFile) && photoOg) {
    copyFile(photoOg, ogFile);
    warn('og: using the plain crop of the hero photo as the link preview image');
  }
  if (photoOg) fs.rmSync(photoOg, { force: true });
  if (!fs.existsSync(ogFile)) {
    warn('og: dist/assets/img/og.jpg does not exist; link previews will have no image');
  } else {
    const size = jpegSize(ogFile);
    og = { width: size ? size.width : 800, height: size ? size.height : 400, version: hashOf(ogFile) };
    if (fs.statSync(ogFile).size > 300 * 1024) warn(`og: og.jpg is ${kb(fs.statSync(ogFile).size)} (over 300 KB)`);
  }

  // The page was rendered before og.jpg existed: render again so the preview URL carries its version.
  media.og = og;
  renderIndex();

  // SVG partials that were inlined into the page are not needed as files.
  for (const file of included) {
    if (file.startsWith(SRC + path.sep)) fs.rmSync(path.join(DIST, path.relative(SRC, file)), { force: true });
  }

  // --- public data for the scripts (the owner page reads it too)
  const person = (side) => ({
    name: text(config.couple[side].name),
    given: text(config.couple[side].given),
    father: text(config.couple[side].father),
    mother: text(config.couple[side].mother),
  });
  const site = {
    order: config.order,
    people: { bride: person('bride'), groom: person('groom') },
    event: { datetime: text(config.event.datetime) },
    venue: {
      name: text(config.venue.name),
      address: text(config.venue.address),
      lat: config.venue.lat,
      lng: config.venue.lng,
      naverPlaceId: text(config.venue.naverPlaceId),
      kakaoPlaceId: text(config.venue.kakaoPlaceId),
    },
    music: {
      default: defaultTrack,
      tracks: tracks.map((track) => ({ id: track.id, title: track.title, src: url(`assets/audio/${track.file}`) })),
    },
    photos: photos.map((photo) => ({
      id: photo.id,
      src: url(`assets/photos/${photo.src}`),
      thumb: url(`assets/photos/${photo.thumb}`),
      width: photo.width,
      height: photo.height,
      orientation: photo.orientation,
    })),
    video: media.video,
  };
  fs.writeFileSync(path.join(DIST, 'assets', 'site.json'), `${JSON.stringify(site, null, 2)}\n`);

  const busted = bustCaches(new Set([path.join(DIST, 'assets', 'css', 'fonts.css')]));
  log(`cache busting: ${busted} local URL(s) versioned`);

  writeHeaders(buildModel(config, media).noindex);

  // --- last checks on what was written
  const html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) fail('index.html contains an inline <script>, which the Content-Security-Policy blocks');
  if (/\son[a-z]+\s*=\s*["']/i.test(html.replace(/<svg[\s\S]*?<\/svg>/g, ''))) fail('index.html contains an inline event handler');
  const external = [...html.matchAll(/\s(?:src|srcset|poster)="(https?:)?\/\/[^"]+"/g)];
  if (external.length) fail(`index.html loads something from another host: ${external[0][0].trim()}`);
  for (const match of html.matchAll(/\s(?:href|src|poster)="\/(assets\/[^"?#]+)/g)) {
    if (!fs.existsSync(path.join(DIST, match[1]))) fail(`index.html refers to a missing file: /${match[1]}`);
  }
  // The published pages are final: nothing provisional may be left in what a visitor reads.
  for (const page of walk(DIST).filter((name) => name.endsWith('.html'))) {
    const visible = fs.readFileSync(page, 'utf8').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ');
    const found = PROVISIONAL.exec(visible);
    if (found) fail(`${rel(page)} contains provisional wording: "${found[0]}"`);
  }
  for (const entry of walk(DIST)) {
    if (fs.statSync(entry).size > 25 * 1024 * 1024) fail(`${rel(entry)} is larger than 25 MiB (Cloudflare Pages limit)`);
  }

  summary(started);
  return { ok: errors.length === 0, warnings: [...warnings], errors: [...errors] };
}

// ----------------------------------------------------------------------------- command line

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (cause) {
    console.error(`error: ${cause.message}`);
    console.error('usage: node tools/build.mjs [--config <path>] [--skip-og] [--quiet]');
    process.exit(2);
  }
  if (args.help) {
    console.log('usage: node tools/build.mjs [--config <path>] [--skip-og] [--quiet]');
    process.exit(0);
  }
  build(args).then((result) => {
    process.exit(result.ok ? 0 : 1);
  }, (cause) => {
    console.error(`error: ${cause.message}`);
    process.exit(1);
  });
}
