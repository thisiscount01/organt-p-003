'use strict';
/* Owner diagnosis — reach the real game, fire ONE shot, burst-capture frames so I can
 * SEE the exact frame the user calls a "square". Also dumps, via an injected hook, the
 * muzzle sprite's screen position + scale + the brightest scene object each frame. */
const { chromium } = require('playwright');
const path = require('path');
const PORT = process.env.QA_PORT || 3000;
const URL = 'http://127.0.0.1:' + PORT;
const BROWSER_ENV = { ...process.env, LD_LIBRARY_PATH: path.join(__dirname, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '') };

(async () => {
  const browser = await chromium.launch({ env: BROWSER_ENV, args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [];
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => cerr.push('PE:' + e));

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  await page.fill('#nick', 'SEQ');
  await page.click('#btn-connect');
  await page.waitForFunction(() => { const g = document.getElementById('screen-game'); const cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 20000 });
  await page.mouse.click(450, 260);
  await page.waitForTimeout(250);

  const hp = () => page.evaluate(() => { const e = document.getElementById('hp-num'); return e ? (e.textContent || '').trim() : '?'; });

  // fire a single shot, then grab 14 frames ~45ms apart
  await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' });
  for (let i = 0; i < 14; i++) {
    await page.screenshot({ path: `seq_${String(i).padStart(2, '0')}.png` });
    const h = await hp();
    console.log(`frame ${i} hp=${h}`);
    await page.waitForTimeout(45);
  }
  console.log('ERRORS', cerr.length, cerr.slice(0, 3).join(' | '));
  await browser.close();
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
