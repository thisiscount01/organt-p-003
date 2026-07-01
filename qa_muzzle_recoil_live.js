'use strict';
/* ════════════════════════════════════════════════════════════════════════════
 * qa_muzzle_recoil_live.js — FRONTEND live proof for the loop-order fix.
 * Owner: Frontend.
 *
 * Proves, in the REAL browser build (real THREE matrices, real pointer-lock, real
 * left-click → doShoot → shotIntent → loop), that the muzzle flash spawns on the
 * RECOILING barrel tip, not the resting one — i.e. the loop consumes shotIntent →
 * Motion.triggerRecoil BEFORE Motion.update and spawns the muzzle AFTER the kicked
 * gun transform is applied (motion.js contract L270-273, 0-frame desync).
 *
 * How (non-invasive — no edits to index.html for the probe):
 *   • index.html does `import VFXSystem from '/vfx.js'`. ES modules are singletons
 *     per URL, so `import('/vfx.js')` from the page returns the SAME class the game
 *     instantiated. We wrap VFXSystem.prototype.spawnMuzzle: at the instant it is
 *     called (i.e. exactly when the loop spawns the flash), we read `this._camera`
 *     (the real player camera the live vfxSys holds) → its Group child is the gun
 *     group → its LOCAL position.z / rotation.x are the recoil offset for THIS
 *     frame. Gun is a child of the camera, so local z is pure recoil (aim/yaw can't
 *     pollute it).
 *
 * PASS when, on every real firing frame:
 *   gunLocalZ  >  GUN_BASE.z + 0.01   (kicked back toward camera — flash sits on the
 *                                      recoiled tip, NOT the resting z=-0.36)
 *   gunRotX    <  -0.01               (muzzle has climbed)
 *   and the gun returns to ~GUN_BASE.z after recovery (kick is the transient recoil,
 *   proving the firing-frame samples captured the genuine kicked state).
 * With the OLD loop order the gun would still read GUN_BASE.z at spawn time (kick lags
 * a frame) → this harness would FAIL.
 * ════════════════════════════════════════════════════════════════════════════ */
const { chromium } = require('playwright');
const path = require('path');
const PORT = process.env.QA_PORT || 3000;
const URL  = 'http://127.0.0.1:' + PORT;
const BROWSER_ENV = { ...process.env, LD_LIBRARY_PATH: path.join(__dirname, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '') };

const GUN_BASE_Z = -0.36;   // motion.js CFG.GUN_BASE.z
const KICK_MIN   = 0.01;    // must be kicked at least 1cm toward camera at spawn time

// Spy: count pointer-lock + record outgoing WS frames (boot/aim/shoot wiring).
const SPY = () => {
  const proto = HTMLCanvasElement.prototype, orig = proto.requestPointerLock;
  window.__lockCalls = 0;
  proto.requestPointerLock = function () { window.__lockCalls++; try { return orig.apply(this, arguments); } catch (e) {} };
  window.__sent = [];
  const os = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) { try { window.__sent.push(JSON.parse(d)); } catch (e) {} return os.apply(this, arguments); };
};

(async () => {
  const browser = await chromium.launch({ env: BROWSER_ENV, args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [], recv = [];
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));
  page.on('websocket', ws => ws.on('framereceived', f => { try { const j = JSON.parse(f.payload); recv.push(j); } catch (e) {} }));
  await page.addInitScript(SPY);

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  console.log('PAGE_LOADED load-errors=', cerr.length + perr.length);

  await page.fill('#nick', 'MZQA');
  await page.click('#btn-connect');
  await page.waitForFunction(() => { const g = document.getElementById('screen-game'); const cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 20000 });
  console.log('REACHED_GAME');

  // Install the spawnMuzzle probe on the SAME singleton class the game uses.
  const installed = await page.evaluate(async () => {
    const mod = await import('/vfx.js');
    const VFXSystem = mod.default;
    if (!VFXSystem || !VFXSystem.prototype || !VFXSystem.prototype.spawnMuzzle) return false;
    window.__muzzleSpawns = [];
    window.__gunRef = null;
    const orig = VFXSystem.prototype.spawnMuzzle;
    VFXSystem.prototype.spawnMuzzle = function (pos, dir) {
      try {
        const cam = this._camera;
        const gun = cam && cam.children ? cam.children.find(c => c.type === 'Group') : null;
        window.__gunRef = gun; // keep a handle to poll the rested z later
        window.__muzzleSpawns.push({
          // muzzle world position the loop computed THIS frame (after gun transform)
          muzWX: pos.x, muzWY: pos.y, muzWZ: pos.z,
          // gun LOCAL transform at the exact spawn instant = this frame's recoil offset
          gunLocalZ: gun ? gun.position.z : null,
          gunLocalY: gun ? gun.position.y : null,
          gunRotX:   gun ? gun.rotation.x : null,
        });
      } catch (e) { window.__muzzleErr = String(e && e.stack || e); }
      return orig.apply(this, arguments);
    };
    return true;
  });
  console.log('PROBE_INSTALLED', installed);
  if (!installed) { console.log('=== MUZZLE-RECOIL LIVE VERDICT: FAIL (probe not installed) ==='); await browser.close(); process.exit(1); }

  // Real click → pointer lock.
  await page.mouse.click(450, 260);
  await page.waitForTimeout(350);
  const locked = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
  console.log('POINTER_LOCK_GRANTED', locked, 'lockCalls=', await page.evaluate(() => window.__lockCalls));

  // Fire several REAL shots, spaced past SHOOT_CD (180ms). Each real left-click →
  // doShoot raises shotIntent → next loop tick consumes it (recoil armed → update →
  // gun applied → spawnMuzzle). We let a few rAF ticks pass per shot (SW-GL is slow).
  for (let i = 0; i < 6; i++) {
    await page.mouse.down({ button: 'left' });
    await page.mouse.up({ button: 'left' });
    await page.waitForTimeout(280);
  }
  // wait for the captured shots to register on the spawn probe
  await page.waitForFunction(() => (window.__muzzleSpawns || []).length >= 3, { timeout: 8000 }).catch(() => {});

  const spawns = await page.evaluate(() => window.__muzzleSpawns || []);
  const muzErr = await page.evaluate(() => window.__muzzleErr || null);
  const shotsSent = await page.evaluate(() => window.__sent.filter(s => s && s.type === 'shoot').length);
  console.log('SHOTS_SENT', shotsSent, 'MUZZLE_SPAWNS_CAPTURED', spawns.length, muzErr ? ('PROBE_ERR ' + muzErr) : '');

  // After firing, hold still so recoil recovers, then read the RESTED gun z (proves
  // the captured spawn-frame z was the transient kick, not a permanent offset).
  await page.waitForTimeout(600);
  const restedZ = await page.evaluate(() => { const g = window.__gunRef; return g ? g.position.z : null; });
  const restedRotX = await page.evaluate(() => { const g = window.__gunRef; return g ? g.rotation.x : null; });
  console.log('RESTED gun.localZ=', restedZ != null ? restedZ.toFixed(4) : restedZ, 'gun.rotX=', restedRotX != null ? restedRotX.toFixed(4) : restedRotX);

  // ── assertions ──────────────────────────────────────────────────────────────
  let pass = true;
  const fail = (m) => { pass = false; console.log('  FAIL ', m); };
  const ok   = (m) => console.log('  PASS ', m);

  if (spawns.length < 3) fail(`expected ≥3 muzzle spawns captured, got ${spawns.length}`);
  else ok(`captured ${spawns.length} live muzzle spawns through the real loop`);

  if (muzErr) fail('probe threw inside spawnMuzzle: ' + muzErr);

  // every firing-frame gun must already be KICKED at the instant the flash spawns
  const kicked = spawns.filter(s => s.gunLocalZ != null && s.gunLocalZ > GUN_BASE_Z + KICK_MIN);
  const climbed = spawns.filter(s => s.gunRotX != null && s.gunRotX < -0.01);
  spawns.forEach((s, i) => console.log(`    spawn[${i}] gunLocalZ=${s.gunLocalZ != null ? s.gunLocalZ.toFixed(4) : s.gunLocalZ} (base ${GUN_BASE_Z}) rotX=${s.gunRotX != null ? s.gunRotX.toFixed(4) : s.gunRotX} muzWorldY=${s.muzWY != null ? s.muzWY.toFixed(3) : s.muzWY}`));
  if (spawns.length && kicked.length === spawns.length) ok(`flash spawns on the RECOILED tip on EVERY firing frame (gunLocalZ > ${GUN_BASE_Z + KICK_MIN} on all ${spawns.length})`);
  else if (spawns.length) fail(`${spawns.length - kicked.length}/${spawns.length} spawns had the gun still at rest (kick lagged a frame — old loop order)`);
  if (spawns.length && climbed.length === spawns.length) ok(`muzzle has climbed (rotX<-0.01) on every firing frame`);
  else if (spawns.length) fail(`${spawns.length - climbed.length}/${spawns.length} spawns had no muzzle climb`);

  // kick is transient: gun returns toward rest after recovery
  if (restedZ != null && Math.abs(restedZ - GUN_BASE_Z) < 0.01) ok(`gun returns to rest after recovery (localZ≈${GUN_BASE_Z}) — captured kick was the transient recoil`);
  else fail(`gun did not return to rest (localZ=${restedZ}) — recoil not recovering`);

  if (cerr.length || perr.length) fail(`console/page errors: ${cerr.length}/${perr.length} ${JSON.stringify(cerr.slice(0,3))}`);
  else ok('0 console/page errors across the live session');

  console.log('\n=== MUZZLE-RECOIL LIVE VERDICT:', pass ? 'PASS' : 'FAIL', '===');
  await browser.close();
  process.exit(pass ? 0 : 1);
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
