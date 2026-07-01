'use strict';
/* Backend visual diagnosis — capture CLEAN, ALIVE frames of the real game camera:
 *   1. gun viewmodel at rest (no death overlay)
 *   2. the muzzle flash on a real self-fire (no death overlay)
 * Goal: see exactly what the player sees when firing — is the flash a soft round
 * glow on the barrel, or a hard square "in front of the eyes"? Screenshots are the
 * user-visible ground truth; we keep only frames where HP>0 (no red death overlay). */
const { chromium } = require('playwright');
const path = require('path');
const PORT = process.env.QA_PORT || 3000;
const URL  = 'http://127.0.0.1:' + PORT;
const BROWSER_ENV = { ...process.env, LD_LIBRARY_PATH: path.join(__dirname, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '') };

(async () => {
  const browser = await chromium.launch({ env: BROWSER_ENV, args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [];
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  await page.fill('#nick', 'VISQA');
  await page.click('#btn-connect');
  await page.waitForFunction(() => { const g = document.getElementById('screen-game'); const cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 20000 });
  await page.mouse.click(450, 260);
  await page.waitForTimeout(250);
  const locked = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
  console.log('LOCK', locked);

  // Read live HP straight from the HUD text so we only trust ALIVE frames.
  const hp = () => page.evaluate(() => { const e = document.getElementById('hp-num') || document.querySelector('[id*="hp"]'); return e ? (e.textContent || '').trim() : '?'; });
  // Find any element whose id mentions hp so the selector above is correct.
  console.log('HP_ELEMENTS', await page.evaluate(() => Array.from(document.querySelectorAll('[id]')).map(e => e.id).filter(id => /hp/i.test(id)).join(',')));

  // Look slightly down so the gun + a wall fill the frame (avoid pure-sky frames).
  await page.evaluate(() => document.dispatchEvent(new MouseEvent('mousemove', { movementX: 0, movementY: -40, bubbles: true })));
  await page.waitForTimeout(120);
  console.log('REST_HP', await hp());
  await page.screenshot({ path: 'qa_vis_rest.png' });

  // Fire 3 quick shots, grabbing a frame right at the first flash.
  for (let i = 0; i < 3; i++) {
    await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' });
    if (i === 0) { await page.waitForTimeout(30); console.log('FLASH_HP', await hp()); await page.screenshot({ path: 'qa_vis_flash.png' }); }
    await page.waitForTimeout(200);
  }
  await page.screenshot({ path: 'qa_vis_flash2.png' });
  console.log('AFTER_HP', await hp());
  console.log('ERRORS', cerr.length + perr.length, cerr.slice(0,3).join(' | '));
  await browser.close();
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
