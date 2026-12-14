// Photographs the link-preview card (src/og.html, already rendered into dist/) as an 800 x 400 JPEG.
//
//   import { makeOg } from './make_og.mjs';
//   await makeOg({ htmlPath: 'dist/__og.html', outPath: 'dist/assets/img/og.jpg' });
//   node tools/make_og.mjs <card.html> <out.jpg>
//
// Everything happens on this machine with a headless Chromium (Playwright). When Playwright is not
// installed the function reports that instead of throwing, and the build falls back to a plain crop.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WIDTH = 800;
const HEIGHT = 400;
const MAX_BYTES = 250 * 1024;

async function loadChromium() {
  try {
    return (await import('playwright')).chromium;
  } catch {
    try {
      return createRequire(import.meta.url)('playwright').chromium;
    } catch {
      return null;
    }
  }
}

export async function makeOg({ htmlPath, outPath }) {
  if (!fs.existsSync(htmlPath)) return { ok: false, reason: `card not found: ${htmlPath}` };
  const chromium = await loadChromium();
  if (!chromium) return { ok: false, reason: 'Playwright is not installed' };
  let browser;
  try {
    browser = await chromium.launch();
  } catch (cause) {
    return { ok: false, reason: `Chromium could not start (${String(cause.message).split('\n')[0]})` };
  }
  try {
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
    // The card is a local file and may only read local files.
    await page.route('**/*', (route) => (route.request().url().startsWith('file:') ? route.continue() : route.abort()));
    await page.goto(pathToFileURL(path.resolve(htmlPath)).href, { waitUntil: 'load' });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((img) => (img.decode ? img.decode().catch(() => {}) : null)));
    });
    const broken = await page.evaluate(() => [...document.images].filter((img) => !img.naturalWidth).length);
    if (broken) return { ok: false, reason: 'the photo of the card could not be loaded' };
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    let quality = 88;
    let data = await page.screenshot({ type: 'jpeg', quality });
    while (data.length > MAX_BYTES && quality > 60) {
      quality -= 6;
      data = await page.screenshot({ type: 'jpeg', quality });
    }
    fs.writeFileSync(outPath, data);
    return { ok: true, width: WIDTH, height: HEIGHT, bytes: data.length, quality };
  } catch (cause) {
    return { ok: false, reason: String(cause.message).split('\n')[0] };
  } finally {
    await browser.close();
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const [htmlPath, outPath] = process.argv.slice(2);
  if (!htmlPath || !outPath) {
    console.error('usage: node tools/make_og.mjs <card.html> <out.jpg>');
    process.exit(2);
  }
  const result = await makeOg({ htmlPath, outPath });
  console.log(result.ok ? `${outPath}: ${result.width}x${result.height}, ${result.bytes} bytes` : `not drawn: ${result.reason}`);
  process.exit(result.ok ? 0 : 1);
}
