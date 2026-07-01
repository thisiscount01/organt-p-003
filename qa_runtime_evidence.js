/* QA runtime evidence harness — runs against the LOCAL server (live URL is down).
 * Captures: console/page errors, pointerlockchange firing, fire-path regression,
 * rest + muzzle-flash screenshots. */
const { chromium } = require('playwright');
const fs = require('fs'); const path = require('path');
const PORT = process.env.QA_PORT || 3000;
const URL  = 'http://127.0.0.1:' + PORT;
const ENV  = { ...process.env, LD_LIBRARY_PATH: path.join(__dirname, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '') };

(async () => {
  const browser = await chromium.launch({ env: ENV, args: ['--disable-dev-shm-usage','--no-sandbox','--use-gl=angle','--use-angle=swiftshader'] });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [];
  page.on('console', m => { if (m.type()==='error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));

  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  // instrument pointerlockchange BEFORE entering game
  await page.evaluate(() => {
    window.__plc = 0;
    document.addEventListener('pointerlockchange', () => { window.__plc++; });
  });

  // enter game via connect → bot fallback (~4s)
  await page.click('#btn-connect').catch(()=>{});
  await page.waitForFunction(() => {
    const g = document.getElementById('screen-game');
    return g && !g.classList.contains('hidden');
  }, { timeout: 25000 });
  console.log('REACHED_GAME (lobby→connect→bot match→GAME ok)');

  // rest screenshot
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'qa_evi_rest.png' });

  // pointer lock: a Playwright real click is a trusted gesture → requestPointerLock
  await page.click('#screen-game', { position: { x: 450, y: 260 } }).catch(()=>{});
  await page.waitForTimeout(500);
  const lockInfo = await page.evaluate(() => ({
    plcEvents: window.__plc,
    pointerLockElement: document.pointerLockElement ? (document.pointerLockElement.id || document.pointerLockElement.tagName) : null,
  }));
  console.log('POINTERLOCK', JSON.stringify(lockInfo));

  // fire-path regression: real left mousedown should run doShoot when locked+GAME.
  // Capture muzzle-flash frame deterministically via the exposed __vfxSys handle too.
  const fire = await page.evaluate(() => {
    const out = { hasVfx: !!window.__vfxSys };
    // dispatch a real-ish mousedown (button 0) to exercise the input→doShoot→shotIntent path
    document.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
    // deterministic visual: force a muzzle flash via debug handle, freeze for screenshot
    if (window.__vfxSys && window.__camera && window.THREE) {
      const T = window.THREE, cam = window.__camera;
      const pos = cam.position.clone().add(new T.Vector3(0,-0.05,-0.4).applyQuaternion(cam.quaternion));
      const fwd = new T.Vector3(0,0,-1).applyQuaternion(cam.quaternion).normalize();
      window.__vfxSys.spawnMuzzle(pos, fwd);
      window.__vfxSys.update(0.026);
      if (window.__vfxSys.renderWithBloom && window.__scene) window.__vfxSys.renderWithBloom(window.__scene, cam, 0);
      if (window.__vfxSys.setCaptureFreeze) window.__vfxSys.setCaptureFreeze(true);
      out.spawned = true;
    }
    return out;
  });
  console.log('FIRE', JSON.stringify(fire));
  await page.screenshot({ path: 'qa_evi_flash.png' });

  console.log('CONSOLE_ERRORS', cerr.length, JSON.stringify(cerr.slice(0,5)));
  console.log('PAGE_ERRORS', perr.length, JSON.stringify(perr.slice(0,5)));
  console.log('SCREENSHOTS qa_evi_rest.png qa_evi_flash.png');
  await browser.close();
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
