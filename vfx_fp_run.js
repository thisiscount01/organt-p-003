'use strict';
/* Faithful muzzle-flash fidelity probe runner. Serves vfx_fp.html, drives the REAL
 * VFXSystem at the REAL in-game muzzle geometry, captures clean frames at several ages.
 * Reads as the user would SEE it: a soft round glow on the barrel vs a hard white quad. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = __dirname;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };
const LDP = path.join(ROOT, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/vfx_fp.html';
  const fp = path.join(ROOT, p);
  if (!fp.startsWith(ROOT) || !fs.existsSync(fp)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});

(async () => {
  await new Promise(r => server.listen(0, r));
  const port = server.address().port;
  const browser = await chromium.launch({
    args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    env: { ...process.env, LD_LIBRARY_PATH: LDP },
  });
  const page = await browser.newPage({ viewport: { width: 900, height: 520 } });
  const errs = [];
  page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));
  await page.goto(`http://localhost:${port}/vfx_fp.html`, { waitUntil: 'load' });
  await page.waitForFunction('window.__ready === true', { timeout: 20000 });

  const ages = [{ a: 0.008, f: 'fp_age08.png' }, { a: 0.022, f: 'fp_age22.png' }, { a: 0.045, f: 'fp_age45.png' }];
  for (const { a, f } of ages) {
    const m = await page.evaluate(age => { window.__fp.reset(); window.__fp.fire(); return window.__fp.renderAtAge(age); }, a);
    await page.screenshot({ path: path.join(ROOT, f) });
    console.log(`age=${(a * 1000) | 0}ms  bbox=${JSON.stringify(m.bbox)} bright=${m.bright} satRatio=${m.satRatio} fillRatio=${m.fillRatio} contrast=${m.contrast} centerLum=${m.centerLum} cornerLum=${m.cornerLum}  -> ${f}`);
  }
  // worst-case rapid-fire burst (4 shots over a few frames), captured at peak
  const burst = await page.evaluate(() => { window.__fp.reset(); window.__fp.fireBurst(4); return window.__fp.renderAtAge(0.008); });
  await page.screenshot({ path: path.join(ROOT, 'fp_burst.png') });
  console.log(`BURST(4) bbox=${JSON.stringify(burst.bbox)} bright=${burst.bright} satRatio=${burst.satRatio} fillRatio=${burst.fillRatio} contrast=${burst.contrast}  -> fp_burst.png`);

  console.log('ERRORS', errs.length, errs.slice(0, 3).join(' | '));
  await browser.close(); server.close();
})().catch(e => { console.error('RUNNER ERROR:', e && e.stack || e); process.exit(2); });
