'use strict';
/* Probe: does chrome-headless-shell actually GRANT pointer lock on a real
 * page.mouse.click at the live overlay? Decides test architecture. */
const { chromium } = require('playwright');
const URL = 'https://fps-game-1v1.onrender.com';

(async () => {
  const browser = await chromium.launch({
    args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
  });
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [];
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));

  await page.addInitScript(() => {
    window.__lockCalls = 0; window.__plcFired = 0;
    const proto = HTMLCanvasElement.prototype;
    const orig = proto.requestPointerLock;
    proto.requestPointerLock = function () { window.__lockCalls++; try { return orig.apply(this, arguments); } catch (e) {} };
    document.addEventListener('pointerlockchange', () => { window.__plcFired++; });
  });

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  await page.fill('#nick', 'QA_PROBE');
  const t0 = Date.now();
  await page.click('#btn-connect');
  await page.waitForFunction(() => {
    const g = document.getElementById('screen-game');
    const cp = document.getElementById('click-prompt');
    return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden');
  }, { timeout: 30000 });
  console.log('MATCH_MS', Date.now() - t0);

  const cx = 480, cy = 270;
  const top = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return { tag: el && el.tagName, id: el && el.id, inPrompt: !!(el && el.closest && el.closest('#click-prompt')) };
  }, [cx, cy]);
  console.log('ELEMENT_AT_CENTER', JSON.stringify(top));

  await page.mouse.click(cx, cy);
  // poll real grant for up to 3.5s
  let granted = false;
  for (let i = 0; i < 35; i++) {
    granted = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
    if (granted) break;
    await page.waitForTimeout(100);
  }
  const st = await page.evaluate(() => ({
    lockCalls: window.__lockCalls, plcFired: window.__plcFired,
    ple: document.pointerLockElement ? (document.pointerLockElement.id || document.pointerLockElement.tagName) : null,
    promptHidden: document.getElementById('click-prompt').classList.contains('hidden'),
  }));
  console.log('REQUEST_POINTER_LOCK_CALLS', st.lockCalls);
  console.log('POINTERLOCKCHANGE_FIRED', st.plcFired);
  console.log('POINTER_LOCK_ELEMENT', st.ple);
  console.log('REAL_GRANT', granted);
  console.log('PROMPT_HIDDEN', st.promptHidden);
  console.log('CONSOLE_ERRORS', cerr.length, JSON.stringify(cerr.slice(0, 5)));
  console.log('PAGE_ERRORS', perr.length, JSON.stringify(perr.slice(0, 5)));
  await browser.close();
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
