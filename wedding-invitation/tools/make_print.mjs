#!/usr/bin/env node
// Printed invitation: a two-panel folded card (outside sheet + inside sheet) as print-ready PDFs
// and 600 dpi JPEGs. Everything personal comes from the site config and private/ files.
//
// Usage: node tools/make_print.mjs [--config private/site.config.json] [--out private/print]
//          [--panel 114x170] [--bleed 1] [--name card]
// --panel is the folded size in mm; the sheet is two panels wide. --bleed is the extra paper on
// every side (mm) that the print shop trims away; use the value from the shop's work guide.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const configPath = path.resolve(root, arg('config', 'private/site.config.json'));
const outDir = path.resolve(root, arg('out', 'private/print'));
const [panelW, panelH] = arg('panel', '114x170').split('x').map(Number);
const bleed = Number(arg('bleed', '1'));
const name = arg('name', 'card');
const style = arg('style', 'modern'); // soft: one gentle serif throughout; modern: light sans text with serif names
const config = JSON.parse(await readFile(configPath, 'utf8'));
const priv = path.dirname(configPath);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const font = (p) => pathToFileURL(path.join(root, '.cache/fonts', p)).href;
const fileUrl = (p) => pathToFileURL(p).href;

const [a, b] = config.order.map((k) => config.couple[k]);
const roles = { bride: '신부', groom: '신랑' };
const when = new Date(config.event.datetime);
const kst = new Date(when.getTime() + 9 * 3600e3);
const dotted = `${kst.getUTCFullYear()}. ${String(kst.getUTCMonth() + 1).padStart(2, '0')}. ${String(kst.getUTCDate()).padStart(2, '0')}`;
const venueName = [config.venue.denomination, config.venue.name].filter(Boolean).join(' ') + (config.venue.hall ? ' ' + config.venue.hall : '');
const ornaments = await readFile(path.join(root, 'src/assets/img/ornaments.svg'), 'utf8');
const hero = fileUrl(path.join(priv, 'photos', config.photos.hero));
const mapSvg = fileUrl(path.join(priv, 'map.svg'));

// QR code to the mobile invitation, drawn as vector squares.
const qrJson = execFileSync('python3', ['-c', `
import json, sys, qrcode
q = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, border=0, box_size=1)
q.add_data(sys.argv[1]); q.make(fit=True)
print(json.dumps(q.get_matrix()))`, config.site.url], { encoding: 'utf8' });
const matrix = JSON.parse(qrJson);
const qrRects = matrix.flatMap((row, y) => row.map((on, x) => (on ? `<rect x="${x}" y="${y}" width="1.02" height="1.02"/>` : ''))).join('');
const qrSvg = `<svg class="qr" viewBox="0 0 ${matrix.length} ${matrix.length}" shape-rendering="crispEdges">${qrRects}</svg>`;

const verse = (v, cls = '') => `<blockquote class="verse ${cls}"><p>「${esc(v.text)}」</p><cite>${esc(v.ref)}</cite></blockquote>`;
const orn = (id, cls = '') => `<svg class="orn orn--${id} ${cls}"><use href="#${id}"/></svg>`;
const ICONS = {
  subway: '<rect x="6" y="3.5" width="12" height="13.5" rx="3"/><path d="M6 11.5h12M9.5 14.3h.01M14.5 14.3h.01M9 17l-2 3.5M15 17l2 3.5M10 7h4"/>',
  bus: '<rect x="4.5" y="4" width="15" height="13" rx="2.5"/><path d="M4.5 11.5h15M8 14.4h.01M16 14.4h.01M7.5 17v2.5M16.5 17v2.5M12 4v7.5"/>',
  parking: '<rect x="4.5" y="4.5" width="15" height="15" rx="3.5"/><path d="M10 16V8h2.6a2.4 2.4 0 0 1 0 4.8H10"/>',
};
const icon = (key) => `<svg class="ico" viewBox="0 0 24 24">${ICONS[key]}</svg>`;
const t = config.venue.transport || {};
// Paper is wider than a phone: lines that were split for the phone are joined back here.
const joinLines = (key, lines) => (key === 'bus'
  ? lines.reduce((out, x) => { if (/^[0-9A-Za-z ·,\-]+$/.test(x) && out.length) out[out.length - 1] += '  ' + x; else out.push(x); return out; }, [])
  : [lines.join(' ')]);
const ways = [['지하철', 'subway'], ['버스', 'bus'], ['주차', 'parking']].filter(([, key]) => t[key] && t[key].length)
  .map(([label, key]) => `<div class="way"><dt>${icon(key)}<span>${label}</span></dt><dd>${joinLines(key, t[key]).map((x) => `<span>${esc(x)}</span>`).join('')}</dd></div>`).join('');
const parents = [a, b].map((p) => `<p class="family"><span>${esc(p.father)} · ${esc(p.mother)}</span><i>의 ${esc(p.relation)}</i><b>${esc(p.given)}</b></p>`).join('');

const fontFaces = style === 'modern'
  ? `@font-face{font-family:Display;font-weight:100 900;src:url("${font('notoserifkr/NotoSerifKR[wght].ttf')}")}
@font-face{font-family:Body;font-weight:100 900;src:url("${font('notosanskr/NotoSansKR[wght].ttf')}")}`
  : `@font-face{font-family:Display;font-weight:400;src:url("${font('gowunbatang/GowunBatang-Regular.ttf')}")}
@font-face{font-family:Display;font-weight:700;src:url("${font('gowunbatang/GowunBatang-Bold.ttf')}")}
@font-face{font-family:Body;font-weight:400;src:url("${font('gowunbatang/GowunBatang-Regular.ttf')}")}
@font-face{font-family:Body;font-weight:500 700;src:url("${font('gowunbatang/GowunBatang-Bold.ttf')}")}`;
const displayWeight = style === 'modern' ? 300 : 400;
const bodyWeight = style === 'modern' ? 300 : 400;
const strong = style === 'modern' ? 500 : 700;
const sheetW = panelW * 2 + bleed * 2;
const sheetH = panelH + bleed * 2;

// Paper-grain tiles (soft fibres + fine speckle) baked into the two background colours.
await mkdir(outDir, { recursive: true });
const grainDir = path.join(root, '.cache', 'print');
await mkdir(grainDir, { recursive: true });
execFileSync('python3', ['-c', `
import sys, numpy as np
from PIL import Image, ImageFilter
rng = np.random.default_rng(7)
def wrap_blur(a, r):
    big = np.tile(a, (3, 3))
    img = Image.fromarray((big * 40 + 128).clip(0, 255).astype('uint8')).filter(ImageFilter.GaussianBlur(r))
    n = a.shape[0]
    return (np.asarray(img, dtype=float)[n:2 * n, n:2 * n] - 128) / 40
def tile(rgb, amount, name):
    n = 1024
    fine = wrap_blur(rng.normal(0, 1, (n, n)), 0.7)
    soft = wrap_blur(rng.normal(0, 1, (n, n)), 3) * 4
    g = fine * amount * 1.5 + soft * amount * 0.35
    out = np.clip(np.array(rgb, dtype=float)[None, None, :] + g[:, :, None], 0, 255).astype('uint8')
    Image.fromarray(out).save(sys.argv[1] + '/' + name, quality=92)
tile((243, 238, 226), 2.2, 'grain-light.jpg')
tile((43, 56, 46), 2.0, 'grain-dark.jpg')
`, grainDir]);
const grainLight = fileUrl(path.join(grainDir, 'grain-light.jpg'));
const grainDark = fileUrl(path.join(grainDir, 'grain-dark.jpg'));

const hour = kst.getUTCHours();
const clock = `${hour % 12 || 12}:${String(kst.getUTCMinutes()).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
const weekday = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][kst.getUTCDay()];
const monthDay = `${String(kst.getUTCMonth() + 1).padStart(2, '0')}.${String(kst.getUTCDate()).padStart(2, '0')}`;

const css = `
${fontFaces}
@font-face{font-family:Latin;font-weight:300 700;src:url("${font('cormorantgaramond/CormorantGaramond[wght].ttf')}")}
@font-face{font-family:Latin;font-style:italic;font-weight:300 700;src:url("${font('cormorantgaramond/CormorantGaramond-Italic[wght].ttf')}")}
@font-face{font-family:Caps;font-weight:400 600;src:url("${font('ebgaramond/EBGaramond[wght].ttf')}")}
@page{size:${sheetW}mm ${sheetH}mm;margin:0}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${sheetW}mm;color:#27322A;font-family:Body,serif;font-weight:${bodyWeight};font-size:9pt;line-height:1.75;word-break:keep-all;-webkit-print-color-adjust:exact}
.sheet{width:${sheetW}mm;height:${sheetH}mm;position:relative;page-break-after:always;overflow:hidden;background:#F3EEE2 url("${grainLight}") 0 0/70mm 70mm}
.dark{position:absolute;left:0;top:0;width:${bleed + panelW}mm;height:100%;background:#2B382E url("${grainDark}") 0 0/70mm 70mm}
.panel{position:absolute;top:${bleed}mm;width:${panelW}mm;height:${panelH}mm;padding:12mm 11mm 11mm;display:flex;flex-direction:column;align-items:center;text-align:center;overflow:hidden}
.panel--l{left:${bleed}mm}.panel--r{left:${bleed + panelW}mm}
.panel>*{position:relative}
.frame{position:absolute!important;inset:5.5mm;border:.2mm solid rgba(169,139,87,.55);pointer-events:none}
.frame::after{content:"";position:absolute;inset:.9mm;border:.1mm solid rgba(169,139,87,.35)}
.orn{color:#8E997C;fill:none;stroke:currentColor;flex:none}
.orn--sprig{width:21mm;height:5.6mm}.orn--branch{width:34mm;height:13.2mm}.orn--lily{width:13mm;height:16.7mm}.orn--crossed{width:27mm;height:9mm}
.ghost{position:absolute!important;opacity:.2;stroke-width:.6}
.eyebrow{font-family:Caps;font-size:6.8pt;letter-spacing:.34em;text-transform:uppercase;color:#55604A;margin-right:-.34em}
.rule{width:.25mm;height:7mm;background:#A98B57;opacity:.7;flex:none}
/* front */
.front{justify-content:space-between;padding:12.5mm 9mm 12mm}
.photo{position:relative;width:80mm;height:104mm;flex:none}
.photo .shade{position:absolute;left:5.5mm;top:5mm;width:76mm;height:99mm;border-radius:38mm 38mm 0 0;background:#C9CFBA}
.photo .line{position:absolute;left:-2.2mm;top:-2.2mm;width:80.4mm;height:106.2mm;border-radius:40.2mm 40.2mm 0 0;border:.2mm solid #A98B57;border-bottom:0}
.arch{position:absolute;left:0;top:0;width:76mm;height:100mm;border-radius:38mm 38mm 0 0;overflow:hidden}
.arch img{width:100%;height:100%;object-fit:cover;object-position:${config.photos.heroFocus || '50% 34%'};display:block}
.names{font-family:Display;font-weight:${displayWeight};font-size:17pt;letter-spacing:.12em;margin-right:-.12em;display:flex;gap:4mm;align-items:baseline;justify-content:center}
.names i{font-family:Latin;font-style:italic;font-size:14pt;color:#85592F;letter-spacing:0}
.dateline{display:flex;align-items:center;gap:3.5mm;font-family:Latin;font-size:11.5pt;letter-spacing:.2em;margin-top:2.2mm;justify-content:center}
.dateline::before,.dateline::after{content:"";width:9mm;height:.2mm;background:#A98B57}
.where{font-size:8pt;line-height:1.7;margin-top:1.6mm;color:#3b463c}
/* back */
.back{justify-content:space-between;padding-top:20mm;padding-bottom:13mm;color:#EFE9DA}
.back .orn{color:#C9B286}
.back .verse cite{color:#B9BDA6}
.verse p{font-family:Display;font-weight:${displayWeight};font-size:10.6pt;line-height:2.05;letter-spacing:.03em;white-space:pre-line}
.verse cite{display:block;font-style:normal;font-size:7.6pt;letter-spacing:.14em;color:#55604A;margin-top:3mm}
.verse--sm p{font-size:10pt}
.mobile{display:flex;flex-direction:column;align-items:center;gap:2.6mm}
.qrbox{background:#F3EEE2;padding:2.6mm;border-radius:2.4mm;line-height:0}
.qr{width:20mm;height:20mm;fill:#27322A}
.mobile b{font-family:Display;font-weight:${displayWeight};font-size:8.8pt;letter-spacing:.14em;margin-right:-.14em}
.mobile span{font-size:6.8pt;color:#B9BDA6;line-height:1.6}
.sdg{font-family:Latin;font-style:italic;font-size:9.5pt;color:#C9B286;letter-spacing:.04em}
/* inside left */
.letter{justify-content:space-between;padding-top:15mm;padding-bottom:15mm}
.h{font-family:Display;font-size:12.5pt;letter-spacing:.16em;margin-right:-.16em;font-weight:${displayWeight};margin-top:1.5mm}
.greeting{font-size:9.2pt;line-height:2.1}
.family{font-size:9pt;display:flex;gap:2.2mm;align-items:baseline;justify-content:center;line-height:2.1}
.family i{font-style:normal;font-size:7.4pt;color:#55604A}
.family b{font-family:Display;font-weight:${strong};font-size:11.5pt;letter-spacing:.08em}
/* inside right */
.place{justify-content:space-between;padding:14mm 12mm 12.5mm}
.ticket{display:flex;align-items:stretch;justify-content:center;margin-top:1mm}
.ticket div{padding:0 4.2mm;display:flex;flex-direction:column;justify-content:center;font-family:Caps;font-size:6.6pt;letter-spacing:.24em;color:#55604A;line-height:1.5}
.ticket div+div{border-left:.2mm solid #A98B57}
.ticket .big{font-family:Latin;font-size:21pt;letter-spacing:.06em;color:#27322A;line-height:1;padding:0 5mm}
.when{font-family:Display;font-weight:${displayWeight};font-size:10pt;letter-spacing:.02em;margin-top:2.6mm}
.venue{font-size:9pt;font-weight:${strong}}
.addr{font-size:7.4pt;color:#55604A}
.map{width:58mm;height:72.5mm;border:.2mm solid #b9ae93;padding:1mm;flex:none;background:#FBF8F0}
.map img{width:100%;height:100%;display:block}
.credit{font-size:5pt;color:#8a8a80;margin-top:.5mm;text-align:right;width:58mm}
.ways{width:100%;text-align:left;font-size:7.1pt;line-height:1.6;border-top:.2mm solid #b9ae93}
.way{display:flex;gap:2.5mm;padding:1.2mm 0;border-bottom:.2mm solid #b9ae93;align-items:flex-start}
.way dt{flex:none;width:15mm;font-weight:${strong};display:flex;align-items:center;gap:1.3mm}
.ico{width:3.6mm;height:3.6mm;fill:none;stroke:#55604A;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;flex:none}
.way dd span{display:block}
`;

const front = `<section class="panel panel--r front">
  <p class="eyebrow">Holy Matrimony</p>
  <div class="photo"><div class="shade"></div><div class="arch"><img src="${hero}" alt=""></div><div class="line"></div></div>
  ${orn('crossed')}
  <div><p class="names"><span>${esc(a.name)}</span><i>&amp;</i><span>${esc(b.name)}</span></p>
  <p class="dateline">${dotted}</p><p class="where">${esc(config.event.dateText)} · ${esc(venueName)}</p></div>
</section>`;
const back = `<section class="panel panel--l back">
  <svg class="orn orn--branch ghost" style="width:120mm;height:46.7mm;left:-18mm;bottom:-6mm;opacity:.13;color:#C9B286"><use href="#branch"/></svg>
  ${orn('branch')}
  ${verse(config.verses.closing)}
  <div class="mobile"><div class="qrbox">${qrSvg}</div><b>모바일 청첩장</b><span>사진과 영상, 오시는 길을<br>휴대폰으로 보실 수 있습니다</span></div>
  <p class="sdg">Soli Deo Gloria</p>
</section>`;
const letter = `<section class="panel panel--l letter">
  <div class="frame"></div>
  <svg class="orn orn--lily ghost" style="width:62mm;height:79.8mm;right:-13mm;bottom:-9mm"><use href="#lily"/></svg>
  ${orn('lily')}
  ${verse(config.verses.opening, 'verse--sm')}
  <div class="rule"></div>
  <div><p class="eyebrow">Invitation</p><h2 class="h">모시는 글</h2></div>
  <p class="greeting">${config.greeting.map(esc).join('<br>')}</p>
  ${orn('sprig')}
  <div>${parents}</div>
</section>`;
const place = `<section class="panel panel--r place">
  <div class="frame"></div>
  <div><p class="eyebrow">The Day</p><h2 class="h">${esc(config.event.service || '예식')} 안내</h2></div>
  <div><div class="ticket"><div>${kst.getUTCFullYear()}</div><div class="big">${monthDay}</div><div>${weekday}<br>${clock}</div></div>
  <p class="when">${esc(config.event.dateText)}</p><p class="venue">${esc(venueName)}</p><p class="addr">${esc(config.venue.address)}${config.venue.phone ? ' · ' + esc(config.venue.phone) : ''}</p></div>
  <div><div class="map"><img src="${mapSvg}" alt=""></div>${config.venue.mapCredit ? `<p class="credit">${esc(config.venue.mapCredit)}</p>` : ''}</div>
  <dl class="ways">${ways}</dl>
</section>`;
// Outside sheet: back panel on the left, front on the right. Inside sheet: letter left, place right.
const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>${css}</style></head><body>
<div style="position:absolute;width:0;height:0;overflow:hidden">${ornaments}</div>
<div class="sheet"><div class="dark"></div>${back}${front}</div><div class="sheet">${letter}${place}</div></body></html>`;

const htmlPath = path.join(outDir, `${name}.html`);
await writeFile(htmlPath, html);
const { chromium } = require('playwright');
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(fileUrl(htmlPath));
await page.evaluate(() => document.fonts.ready);
const overflow = await page.evaluate(() => [...document.querySelectorAll('.panel')].map((p) => {
  const box = p.getBoundingClientRect();
  const pad = 5 * 96 / 25.4; // nothing but ornaments within 5 mm of the trim
  return [...p.children].filter((c) => !c.matches('.ghost,.frame')).map((c) => c.getBoundingClientRect())
    .filter((r) => r.top < box.top + pad - 1 || r.bottom > box.bottom - pad + 1 || r.left < box.left + pad - 1 || r.right > box.right - pad + 1).length;
}));
const pdf = path.join(outDir, `${name}.pdf`);
await page.pdf({ path: pdf, width: `${sheetW}mm`, height: `${sheetH}mm`, printBackground: true, preferCSSPageSize: true });
await browser.close();
// 600 dpi JPEGs for shops that take images instead of PDF.
execFileSync('pdftoppm', ['-r', '600', '-jpeg', '-jpegopt', 'quality=95', pdf, path.join(outDir, name)], { stdio: ['ignore', 'ignore', 'ignore'] });
console.log(`sheet ${sheetW}x${sheetH} mm (trim ${panelW * 2}x${panelH}, fold at ${panelW}, bleed ${bleed}) -> ${pdf}`);
console.log('blocks outside the safe area (must be 0):', overflow.join(' '));
