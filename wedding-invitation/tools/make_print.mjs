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
const t = config.venue.transport || {};
// Paper is wider than a phone: lines that were split for the phone are joined back here.
const joinLines = (key, lines) => (key === 'bus'
  ? lines.reduce((out, x) => { if (/^[0-9A-Za-z ·,\-]+$/.test(x) && out.length) out[out.length - 1] += '  ' + x; else out.push(x); return out; }, [])
  : [lines.join(' ')]);
const ways = [['지하철', 'subway'], ['버스', 'bus'], ['주차', 'parking']].filter(([, key]) => t[key] && t[key].length)
  .map(([label, key]) => `<div class="way"><dt>${label}</dt><dd>${joinLines(key, t[key]).map((x) => `<span>${esc(x)}</span>`).join('')}</dd></div>`).join('');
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
const sheetW = panelW * 2 + bleed * 2;
const sheetH = panelH + bleed * 2;
const css = `
${fontFaces}
@font-face{font-family:Latin;font-weight:300 700;src:url("${font('cormorantgaramond/CormorantGaramond[wght].ttf')}")}
@font-face{font-family:Latin;font-style:italic;font-weight:300 700;src:url("${font('cormorantgaramond/CormorantGaramond-Italic[wght].ttf')}")}
@font-face{font-family:Caps;font-weight:400 600;src:url("${font('ebgaramond/EBGaramond[wght].ttf')}")}
@page{size:${sheetW}mm ${sheetH}mm;margin:0}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${sheetW}mm;background:#fff;color:#27322A;font-family:Body,serif;font-weight:${bodyWeight};font-size:8.6pt;line-height:1.75;word-break:keep-all;-webkit-print-color-adjust:exact}
.sheet{width:${sheetW}mm;height:${sheetH}mm;padding:${bleed}mm;display:flex;page-break-after:always;overflow:hidden}
.panel{width:${panelW}mm;height:${panelH}mm;padding:11mm 11mm 10mm;display:flex;flex-direction:column;align-items:center;text-align:center}
.orn{color:#8E997C;fill:none;stroke:currentColor;flex:none}
.orn--sprig{width:21mm;height:5.6mm}.orn--branch{width:34mm;height:13.2mm}.orn--lily{width:13mm;height:16.7mm}
.eyebrow{font-family:Caps;font-size:6.6pt;letter-spacing:.34em;text-transform:uppercase;color:#55604A;margin-right:-.34em}
.rule{width:.25mm;height:7mm;background:#A98B57;opacity:.7;flex:none}
/* front */
.front{justify-content:space-between;padding-top:13mm;padding-bottom:13mm}
.arch{width:70mm;height:92mm;border-radius:35mm 35mm 0 0;overflow:hidden;position:relative;flex:none}
.arch img{width:100%;height:100%;object-fit:cover;object-position:${config.photos.heroFocus || '50% 34%'};display:block}
.archwrap{padding:1.6mm;border:.2mm solid #A98B57;border-radius:36.6mm 36.6mm 0 0;margin-top:5mm}
.names{font-family:Display;font-weight:${displayWeight};font-size:16pt;letter-spacing:.12em;margin-right:-.12em;display:flex;gap:4mm;align-items:baseline;margin-top:3mm}
.names i{font-family:Latin;font-style:italic;font-size:13pt;color:#85592F;letter-spacing:0}
.roles{display:flex;gap:23mm;font-size:6.6pt;letter-spacing:.3em;color:#55604A;margin-top:3.5mm}
.date{font-family:Latin;font-size:13pt;letter-spacing:.22em;margin-top:3mm}
.where{font-size:8pt;line-height:1.7;margin-top:1.5mm}
.where b{font-weight:500}
/* back */
.back{justify-content:space-between;padding-top:22mm;padding-bottom:13mm}
.verse p{font-family:Display;font-weight:${displayWeight};font-size:10.4pt;line-height:2.05;letter-spacing:.03em;white-space:pre-line}
.verse cite{display:block;font-style:normal;font-size:7.6pt;letter-spacing:.14em;color:#55604A;margin-top:3mm}
.verse--sm p{font-size:9.8pt}
.mobile{display:flex;flex-direction:column;align-items:center;gap:2.4mm}
.qr{width:21mm;height:21mm;fill:#27322A}
.mobile b{font-family:Display;font-weight:${displayWeight};font-size:8.6pt;letter-spacing:.12em;margin-right:-.12em}
.mobile span{font-size:6.8pt;color:#55604A;line-height:1.6}
.sdg{font-family:Latin;font-style:italic;font-size:9.5pt;color:#55604A;letter-spacing:.04em}
/* inside left */
.letter{justify-content:space-between;padding-top:14mm;padding-bottom:14mm}
.h{font-family:Display;font-size:12pt;letter-spacing:.16em;margin-right:-.16em;font-weight:${displayWeight};margin-top:1.5mm}
.greeting{font-size:8.9pt;line-height:2.15}
.family{font-size:8.8pt;display:flex;gap:2.2mm;align-items:baseline;justify-content:center;line-height:2.1}
.family i{font-style:normal;font-size:7.4pt;color:#55604A}
.family b{font-family:Display;font-weight:${style === 'modern' ? 500 : 700};font-size:11pt;letter-spacing:.08em}
/* inside right */
.place{justify-content:space-between;padding-top:14mm;padding-bottom:12mm}
.when{font-family:Display;font-weight:${displayWeight};font-size:10.4pt;letter-spacing:.02em;margin-top:2.5mm}
.venue{font-size:9pt;font-weight:500}
.addr{font-size:7.6pt;color:#55604A}
.map{width:60mm;height:75mm;border:.2mm solid #cfc8b6;padding:1mm;flex:none}
.map img{width:100%;height:100%;display:block}
.credit{font-size:5.2pt;color:#8a8a80;margin-top:.6mm;text-align:right;width:60mm}
.ways{width:100%;text-align:left;font-size:7.1pt;line-height:1.6;border-top:.2mm solid #cfc8b6}
.way{display:flex;gap:3mm;padding:1.3mm 0;border-bottom:.2mm solid #cfc8b6}
.way dt{flex:none;width:9.5mm;font-weight:${style === 'modern' ? 500 : 700}}
.way dd span{display:block}
`;

const front = `<section class="panel front">
  <p class="eyebrow">Holy Matrimony</p>
  <div class="archwrap"><div class="arch"><img src="${hero}" alt=""></div></div>
  <div><div class="roles"><span>${roles[config.order[0]]}</span><span>${roles[config.order[1]]}</span></div>
  <p class="names"><span>${esc(a.name)}</span><i>&amp;</i><span>${esc(b.name)}</span></p></div>
  <div><p class="date">${dotted}</p><p class="where"><b>${esc(config.event.dateText)}</b><br>${esc(venueName)}</p></div>
</section>`;
const back = `<section class="panel back">
  ${orn('branch')}
  ${verse(config.verses.closing)}
  <div class="mobile">${qrSvg}<b>모바일 청첩장</b><span>사진과 영상, 오시는 길을<br>휴대폰으로 보실 수 있습니다</span></div>
  <p class="sdg">Soli Deo Gloria</p>
</section>`;
const letter = `<section class="panel letter">
  ${orn('lily')}
  ${verse(config.verses.opening, 'verse--sm')}
  <div class="rule"></div>
  <div><p class="eyebrow">Invitation</p><h2 class="h">모시는 글</h2></div>
  <p class="greeting">${config.greeting.map(esc).join('<br>')}</p>
  ${orn('sprig')}
  <div>${parents}</div>
</section>`;
const place = `<section class="panel place">
  <div><p class="eyebrow">The Day</p><h2 class="h">${esc(config.event.service || '예식')} 안내</h2></div>
  <div><p class="when">${esc(config.event.dateText)}</p><p class="venue">${esc(venueName)}</p><p class="addr">${esc(config.venue.address)}${config.venue.phone ? ' · ' + esc(config.venue.phone) : ''}</p></div>
  <div><div class="map"><img src="${mapSvg}" alt=""></div>${config.venue.mapCredit ? `<p class="credit">${esc(config.venue.mapCredit)}</p>` : ''}</div>
  <dl class="ways">${ways}</dl>
</section>`;
// Outside sheet: back panel on the left, front on the right. Inside sheet: letter left, place right.
const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>${css}</style></head><body>
<div style="display:none">${ornaments}</div>
<div class="sheet">${back}${front}</div><div class="sheet">${letter}${place}</div></body></html>`;

await mkdir(outDir, { recursive: true });
const htmlPath = path.join(outDir, `${name}.html`);
await writeFile(htmlPath, html);
const { chromium } = require('playwright');
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(fileUrl(htmlPath));
await page.evaluate(() => document.fonts.ready);
const overflow = await page.evaluate(() => [...document.querySelectorAll('.panel')].map((p) => p.scrollHeight - p.clientHeight));
const pdf = path.join(outDir, `${name}.pdf`);
await page.pdf({ path: pdf, width: `${sheetW}mm`, height: `${sheetH}mm`, printBackground: true, preferCSSPageSize: true });
await browser.close();
// 600 dpi JPEGs for shops that take images instead of PDF.
execFileSync('pdftoppm', ['-r', '600', '-jpeg', '-jpegopt', 'quality=95', pdf, path.join(outDir, name)]);
console.log(`sheet ${sheetW}x${sheetH} mm (trim ${panelW * 2}x${panelH}, fold at ${panelW}, bleed ${bleed}) -> ${pdf}`);
console.log('panel overflow (px, must be 0):', overflow.join(' '));
