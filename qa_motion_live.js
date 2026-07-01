'use strict';
/* FRONTEND self-verification — motion.js wiring live on LOCAL solo->bot.
 * Proves the index.html integration end-to-end in a REAL browser:
 *  - page loads with motion.js (window.Motion) + 0 console/page errors through the flow
 *    (any wiring typo — frame.pos / frame.gun / Motion.triggerRecoil / resetState / CFG.EYE_BASE —
 *     throws inside the rAF loop → captured)
 *  - REAL pointer-lock grant (regression #2), REAL WASD move, injected look under lock
 *  - DECEL/INERTIA/NO-GLIDE from the actual WS `move` stream (the network/other-player-visible
 *    integrated position): on key-release speed is monotonic-decreasing to 0, no constant glide
 *  - REAL left-click → shoot frame still emitted (regression), recoil triggered w/o error
 *  - DEATH→RESPAWN: if the bot kills me, sent position pins to spawn (no rubber-band)
 *
 * NOTE: headless SW-GL + bloom runs the rAF loop slowly; all motion guarantees are dt(seconds)-
 * based so they hold per SIMULATED time. We therefore assert fps-robust invariants
 * (monotonic decel, eventual 0, no plateau) measured against per-sample Δt, not fixed frame counts. */
const { chromium } = require('playwright');
const PORT = process.env.QA_PORT || 3000;
const URL  = 'http://127.0.0.1:' + PORT;
const SENS = 0.0018;

const SPY = () => {
  // record requestPointerLock calls
  const proto = HTMLCanvasElement.prototype, orig = proto.requestPointerLock;
  window.__lockCalls = 0;
  proto.requestPointerLock = function () { window.__lockCalls++; try { return orig.apply(this, arguments); } catch (e) {} };
  // record outgoing WS frames with hi-res timestamps
  window.__sent = [];
  const os = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) { try { const j = JSON.parse(d); j.__t = performance.now(); window.__sent.push(j); } catch (e) {} return os.apply(this, arguments); };
};

const sentMoves = page => page.evaluate(() => window.__sent.filter(s => s && s.type === 'move').map(m => ({ x: m.x, z: m.z, yaw: m.yaw, pitch: m.pitch, t: m.__t })));
const lastMove  = page => page.evaluate(() => { const m = window.__sent.filter(s => s && s.type === 'move'); const l = m[m.length - 1]; return l ? { n: m.length, x: l.x, z: l.z, yaw: l.yaw, pitch: l.pitch } : { n: 0 }; });

(async () => {
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [], recv = [];
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));
  page.on('websocket', ws => ws.on('framereceived', f => { try { const j = JSON.parse(f.payload); if (j.type !== 'state') recv.push(j); } catch (e) {} }));
  await page.addInitScript(SPY);

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });

  // sanity: window.Motion present (UMD classic script served + executed before module)
  const hasMotion = await page.evaluate(() => !!(window.Motion && window.Motion.update && window.Motion.CFG));
  console.log('MOTION_LOADED', hasMotion);

  await page.fill('#nick', 'MOTIONQA');
  await page.click('#btn-connect');

  // reach GAME (solo -> bot ~4-5s)
  await page.waitForFunction(() => { const g = document.getElementById('screen-game'); const cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 20000 });
  const initMsg = recv.find(m => m.type === 'init') || {};
  const spawn = initMsg.spawnPos || { x: -8, z: 0 };
  console.log('REACHED_GAME spawn=', JSON.stringify(spawn));

  // REAL click to lock (regression #2)
  await page.mouse.click(450, 260);
  await page.waitForTimeout(350);
  const locked = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
  console.log('POINTER_LOCK_GRANTED', locked, 'lockCalls=', await page.evaluate(() => window.__lockCalls));

  // wait for first move frames
  await page.waitForFunction(() => window.__sent.some(m => m && m.type === 'move'), { timeout: 8000 });

  // ── init resetState check: first move frames should sit at spawn (no drift) ──
  const firstFew = (await sentMoves(page)).slice(0, 6);
  const spawnPinOk = firstFew.length > 0 && firstFew.every(m => Math.hypot(m.x - spawn.x, m.z - spawn.z) < 0.6);
  console.log('INIT_SPAWN_PIN', spawnPinOk, 'first=', JSON.stringify(firstFew.slice(0, 3)));

  // ════ MOVE + DECEL/INERTIA/NO-GLIDE ════
  const m0 = await lastMove(page);
  await page.keyboard.down('KeyW');
  // hold ~600ms to ramp toward max speed
  await page.waitForTimeout(600);
  const mHold = await lastMove(page);
  const moveDist = Math.hypot(mHold.x - m0.x, mHold.z - m0.z);
  const tRelease = await page.evaluate(() => performance.now());
  await page.keyboard.up('KeyW');
  // sample the decel tail
  await page.waitForTimeout(450);
  const all = await sentMoves(page);
  // post-release samples
  const post = all.filter(m => m.t >= tRelease - 1);
  // per-interval speed = Δdist / Δt(s)
  const speeds = [];
  for (let i = 1; i < post.length; i++) {
    const dx = post[i].x - post[i - 1].x, dz = post[i].z - post[i - 1].z;
    const dtS = Math.max(1e-3, (post[i].t - post[i - 1].t) / 1000);
    speeds.push(Math.hypot(dx, dz) / dtS);
  }
  // invariants (fps-robust):
  //  - moved meaningfully while holding W
  //  - after release, speed is monotone non-increasing (allow tiny epsilon) → no re-accel
  //  - reaches ~0 (final speed near zero)
  //  - NO constant-velocity glide: not all post speeds equal & nonzero (the old skating bug)
  const movedOk = moveDist > 0.4;
  let mono = true;
  for (let i = 1; i < speeds.length; i++) if (speeds[i] > speeds[i - 1] + 0.25) mono = false; // 0.25u/s noise tol
  const finalSpeed = speeds.length ? speeds[speeds.length - 1] : 0;
  const stoppedOk = finalSpeed < 0.6;
  const nonzero = speeds.filter(s => s > 0.4);
  const glideBug = nonzero.length >= 3 && Math.max(...nonzero) - Math.min(...nonzero) < 0.3; // many equal nonzero = constant glide
  console.log('MOVE_DIST', moveDist.toFixed(3), 'movedOk', movedOk);
  console.log('DECEL_speeds(u/s)', speeds.map(s => s.toFixed(2)).join(' '));
  console.log('DECEL_monotone', mono, 'finalSpeed', finalSpeed.toFixed(3), 'stoppedOk', stoppedOk, 'constantGlideBug', glideBug);

  // ════ ROTATION (regression): injected mousemove under REAL lock → yaw delta ════
  const r0 = (await lastMove(page)).yaw;
  let yawNow = r0, rotated = false;
  for (let i = 0; i < 25; i++) {
    await page.evaluate(() => document.dispatchEvent(new MouseEvent('mousemove', { movementX: 120, movementY: 0, bubbles: true })));
    const m = await lastMove(page); yawNow = m.yaw;
    if (Math.abs(yawNow - r0) > 0.1) { rotated = true; break; }
    await page.waitForTimeout(100);
  }
  console.log('YAW_DELTA', (yawNow - r0).toFixed(4), 'rotated', rotated);

  // ════ SHOOT (regression + recoil trigger) ════
  const shotBefore = await page.evaluate(() => window.__sent.filter(s => s && s.type === 'shoot').length);
  await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' });
  await page.waitForTimeout(150);
  const shotAfter = await page.evaluate(() => window.__sent.filter(s => s && s.type === 'shoot').length);
  console.log('SHOOT_EMITTED', shotAfter > shotBefore, `(${shotBefore}->${shotAfter})`);

  // ════ DEATH → RESPAWN (no rubber-band) — provoke the bot, bounded window ════
  // Move to an open lane near center, face the bot, exchange fire; let the bot hit me.
  const killsOnMeBefore = recv.filter(m => m.type === 'kill' && m.victim === initMsg.yourId).length;
  const myId = initMsg.yourId, oppId = myId === 'p1' ? 'p2' : 'p1';
  // walk forward into the open for a moment
  await page.keyboard.down('KeyW'); await page.waitForTimeout(500); await page.keyboard.up('KeyW');
  let diedAt = 0, respawnPinOk = null;
  const tCombat = Date.now();
  while (Date.now() - tCombat < 22000) {
    // aim toward bot torso using last known opp state from recv 'state'? we only have non-state recv.
    // Simplform: sweep-fire — spam clicks while slowly turning so the bot (which hunts us) lands hits.
    await page.evaluate(() => document.dispatchEvent(new MouseEvent('mousemove', { movementX: 35, movementY: 0, bubbles: true })));
    await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' });
    const kills = recv.filter(m => m.type === 'kill' && m.victim === myId).length;
    if (kills > killsOnMeBefore) { diedAt = Date.now(); break; }
    await page.waitForTimeout(180);
  }
  if (diedAt) {
    // client respawns 600ms after the kill msg; wait past that and sample sent positions
    await page.waitForTimeout(1100);
    const tAfter = diedAt + 750; // after the 600ms client respawn teleport
    const postDeath = (await sentMoves(page)).filter(m => m.t && (m.t > 0));
    // take the last ~8 sent frames (well after respawn) and check they cluster at spawn
    const tail = postDeath.slice(-8);
    respawnPinOk = tail.length > 0 && tail.every(m => Math.hypot(m.x - spawn.x, m.z - spawn.z) < 1.2);
    console.log('DEATH@', diedAt - tCombat, 'ms into combat; RESPAWN_PIN(no rubber-band)', respawnPinOk, 'tail=', JSON.stringify(tail.slice(-3)));
  } else {
    console.log('DEATH not reached in window (bot did not finish a kill) — respawn resetState covered by unit test#9 + init-path pin above');
  }

  console.log('CONSOLE_ERRORS', cerr.length, 'PAGE_ERRORS', perr.length);
  if (cerr.length) console.log('CERR', JSON.stringify(cerr.slice(0, 4)));
  if (perr.length) console.log('PERR', JSON.stringify(perr.slice(0, 4)));

  // overall verdict
  const pass = hasMotion && locked && spawnPinOk && movedOk && mono && stoppedOk && !glideBug && rotated && (shotAfter > shotBefore) && (respawnPinOk !== false) && cerr.length === 0 && perr.length === 0;
  console.log('\n=== MOTION WIRING LIVE VERDICT:', pass ? 'PASS' : 'FAIL', '===');
  await browser.close();
  process.exit(pass ? 0 : 1);
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
