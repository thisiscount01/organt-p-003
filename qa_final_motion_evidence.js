'use strict';
/* ════════════════════════════════════════════════════════════════════════════
 * FINAL INTEGRATION RUN-VERIFICATION  (Motion Animator)
 * Drives the REAL game (index.html via server.js) in a REAL browser
 * (playwright+chromium/swiftshader) and captures DETERMINISTIC evidence.
 *
 * Headless swiftshader runs ~2-4fps and index.html clamps dt≤0.05/frame, so the
 * live rAF loop advances in slow-motion — too sparse for a dense displacement
 * curve. So the proof is split the rigorous way:
 *   • DENSE velocity curve / stop-time / recoil-recovery / view-bob / fps-
 *     independence  → run the REAL window.Motion module IN-PAGE at controlled dt
 *     (60fps & 5fps), the very bytes index.html loaded. Deterministic & instant.
 *     Gates mirror motion.test.js framing (5fps stop = "within first post-release
 *     frame", fps-independence = equal vel at fixed sim-time above snap).
 *   • WIRING proof (the live loop USES that module correctly) → real pointer-lock,
 *     real WASD makes the REAL loop's motionState.speed accelerate then decelerate
 *     monotonically to 0 (no glide), real left-click → `shoot` still emits + the
 *     real loop's recoilKick fires, 0 console/page errors, WebGL canvas renders.
 *   • C2 muzzle: 2 live fired-frame screenshots (qualitative round-glow). Numeric
 *     center/corner luminance = faithful FP probe (vfx_fp_run.js, VFX domain).
 *
 * Writes evidence/motion_timeline.csv, evidence/motion_curve_deterministic.json,
 * evidence/motion_evidence.json, evidence/*.png
 * ════════════════════════════════════════════════════════════════════════════ */
const { chromium } = require('playwright');
const fs   = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = process.env.QA_PORT || 3000;
const URL  = 'http://127.0.0.1:' + PORT;
const OUT  = path.join(ROOT, 'evidence');
const LDP  = path.join(ROOT, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

const INIT = () => {
  const wait = setInterval(() => {
    if (window.Motion && window.Motion.update && !window.__mt) {
      window.__mt = [];
      const orig = window.Motion.update;
      window.Motion.update = function (state, input, dt) {
        const f = orig(state, input, dt);
        window.__mt.push({ t: performance.now(), dt, speed: f.motionState.speed, eyeY: f.eyeOffsetY, gunZ: f.gun.z, recoil: f.motionState.recoilKick, land: f.motionState.landingImpact, fwd: (input && input.forward) || 0 });
        if (window.__mt.length > 6000) window.__mt.shift();
        return f;
      };
      clearInterval(wait);
    }
  }, 8);
  window.__sent = [];
  const os = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) { try { const j = JSON.parse(d); j.__t = performance.now(); window.__sent.push(j); } catch (e) {} return os.apply(this, arguments); };
};
const now = page => page.evaluate(() => performance.now());

(async () => {
  const browser = await chromium.launch({
    env: { ...process.env, LD_LIBRARY_PATH: LDP },
    args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const ctx  = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [], recv = [];
  page.on('console',  m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));
  page.on('websocket', ws => ws.on('framereceived', f => { try { const j = JSON.parse(f.payload); if (j.type !== 'state') recv.push(j); } catch (e) {} }));
  await page.addInitScript(INIT);

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  const hasMotion = await page.evaluate(() => !!(window.Motion && window.Motion.update && window.Motion.CFG));
  const CFG = await page.evaluate(() => window.Motion.CFG);
  console.log('MOTION_LOADED', hasMotion, '| STOP_SNAP', CFG.STOP_SNAP, 'MAX_SPEED', CFG.MAX_SPEED, 'FRICTION_K', CFG.FRICTION_K, 'RECOIL_K', CFG.RECOIL_K, 'GUN_BASE.z', CFG.GUN_BASE.z);

  // ════════════════════════════════════════════════════════════════════════
  // DETERMINISTIC — run the REAL in-page Motion module (no render → instant).
  // Gates mirror motion.test.js framing per-fps.
  // ════════════════════════════════════════════════════════════════════════
  const det = await page.evaluate(() => {
    const M = window.Motion, MAX = M.CFG.MAX_SPEED;
    function run(fps) {
      const dt = 1 / fps;
      const st = M.createState({ pos: { x: 0, z: 0 }, bound: 19.2 });
      // accel (hold W 0.6s)
      const accel = []; let accMono = true, prevA = -1, overshoot = false;
      for (let i = 0; i < Math.ceil(fps * 0.6); i++) { const f = M.update(st, { forward: 1, strafe: 0, yaw: 0 }, dt); accel.push(+f.motionState.speed.toFixed(4)); if (f.motionState.speed < prevA - 1e-9) accMono = false; if (f.motionState.speed > MAX + 1e-6) overshoot = true; prevA = f.motionState.speed; }
      // bob WHILE moving at max speed (eyeY must oscillate)
      const bobMove = []; for (let i = 0; i < fps; i++) { const f = M.update(st, { forward: 1, strafe: 0, yaw: 0 }, dt); bobMove.push(f.eyeOffsetY); }
      // decel (release) → monotone non-increasing, snap to 0, no glide; sim-time to stop
      const decel = []; let dMono = true, glide = 0, sim = 0, stopMs = null, prevD = st.speed;
      for (let i = 0; i < Math.round(2 / dt); i++) { const f = M.update(st, { forward: 0, strafe: 0, yaw: 0 }, dt); sim += dt * 1000; const sp = f.motionState.speed; decel.push(+sp.toFixed(4)); if (sp > prevD + 1e-9) dMono = false; if (sp > 0.3 && Math.abs(sp - prevD) < 1e-5) glide++; if (stopMs === null && sp === 0) stopMs = +sim.toFixed(1); prevD = sp; if (sp === 0 && i > 1) break; }
      // bob WHILE idle from rest (NO landing contamination — fresh state, never moved)
      const stIdle = M.createState({ pos: { x: 0, z: 0 }, bound: 19.2 }); let bobIdleMax = 0;
      for (let i = 0; i < fps; i++) { const f = M.update(stIdle, { forward: 0, strafe: 0, yaw: 0 }, dt); bobIdleMax = Math.max(bobIdleMax, Math.abs(f.eyeOffsetY)); }
      // recoil: fire then recovery to <10% peak
      M.triggerRecoil(st); const peak = st.recoil; const rcurve = []; let rsim = 0, recovMs = null, kicked = false;
      for (let i = 0; i < Math.round(0.3 / dt); i++) { const f = M.update(st, { forward: 0, strafe: 0, yaw: 0 }, dt); rsim += dt * 1000; rcurve.push(+f.gun.z.toFixed(4)); if (f.gun.z > M.CFG.GUN_BASE.z + 1e-3) kicked = true; if (recovMs === null && f.motionState.recoilKick < peak * 0.1) recovMs = +rsim.toFixed(1); }
      const std = a => { const m = a.reduce((x, y) => x + y, 0) / a.length; return Math.sqrt(a.reduce((x, y) => x + (y - m) * (y - m), 0) / a.length); };
      return { fps, accelCurve: accel, accMono, overshoot, bobMoveStd: +std(bobMove).toFixed(5), bobIdleMax: +bobIdleMax.toFixed(8), decelCurve: decel, dMono, glideFrames: glide, stopMs, recoilGunZCurve: rcurve, recoilKicked: kicked, recoilRecovMs: recovMs };
    }
    // fps-independence: vel at fixed sim-time (above snap, friction only) identical across fps
    function decayTo(T, fps) { const dt = 1 / fps; const st = M.createState({ pos: { x: 0, z: 0 } }); st.vel.x = MAX; st.vel.z = 0; st.speed = MAX; const n = Math.round(T / dt); for (let i = 0; i < n; i++) M.update(st, { forward: 0, strafe: 0, yaw: 0 }, dt); return st.speed; }
    const indepA = decayTo(0.1, 60), indepB = decayTo(0.1, 10);
    return { f60: run(60), f5: run(5), fpsIndep: { t: 0.1, v60: +indepA.toFixed(6), v10: +indepB.toFixed(6), delta: +Math.abs(indepA - indepB).toExponential(2) } };
  });

  // per-fps gates (mirror motion.test.js)
  const gate60 = (c) => c.accelCurve[0] < 5 * 0.85 && c.accelCurve[c.accelCurve.length - 1] > 5 * 0.85 && c.accMono && !c.overshoot && c.dMono && c.glideFrames === 0 && c.stopMs != null && c.stopMs <= 150 && c.bobMoveStd > 0.01 && c.bobIdleMax === 0 && c.recoilKicked && c.recoilRecovMs >= 60 && c.recoilRecovMs <= 160;
  const gate5  = (c) => c.accMono && !c.overshoot && c.dMono && c.glideFrames === 0 && c.stopMs != null && c.stopMs <= 200 + 1e-9 && c.bobIdleMax === 0; // 5fps: stop within first post-release frame; no stretch
  const fpsIndepOk = parseFloat(det.fpsIndep.delta) < 1e-6;
  const detPass = gate60(det.f60) && gate5(det.f5) && fpsIndepOk;

  console.log('\n── DETERMINISTIC CURVE (real in-page Motion) ──');
  for (const c of [det.f60, det.f5]) {
    console.log(`  @${c.fps}fps accel:[${c.accelCurve.slice(0, 8).join(' ')}...]->${c.accelCurve[c.accelCurve.length - 1]}  mono=${c.accMono} overshoot=${c.overshoot}`);
    console.log(`  @${c.fps}fps decel:[${c.decelCurve.slice(0, 9).join(' ')}]  mono=${c.dMono} glide=${c.glideFrames} stop=${c.stopMs}ms`);
    console.log(`  @${c.fps}fps bob: moveStd=${c.bobMoveStd} idleMax=${c.bobIdleMax} (idle want 0)  | recoil kicked=${c.recoilKicked} recovery=${c.recoilRecovMs}ms`);
  }
  console.log(`  FPS-INDEP vel(0.1s): @60=${det.fpsIndep.v60} @10=${det.fpsIndep.v10} Δ=${det.fpsIndep.delta} (want ~0)`);
  console.log('  DETERMINISTIC_PASS', detPass, '| gate60', gate60(det.f60), 'gate5', gate5(det.f5), 'fpsIndep', fpsIndepOk);
  fs.writeFileSync(path.join(OUT, 'motion_curve_deterministic.json'), JSON.stringify(det, null, 2));

  // ════════════════════════════════════════════════════════════════════════
  // LIVE WIRING
  // ════════════════════════════════════════════════════════════════════════
  await page.fill('#nick', 'MOTIONFINAL');
  await page.click('#btn-connect');
  await page.waitForFunction(() => { const g = document.getElementById('screen-game'); const cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 20000 });
  const initMsg = recv.find(m => m.type === 'init') || {};
  const spawn = initMsg.spawnPos || { x: -8, z: 0 };
  await page.mouse.click(450, 260);
  await page.waitForTimeout(300);
  const locked = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
  const gl = await page.evaluate(() => { const c = document.getElementById('game-canvas'); const g = c.getContext('webgl2') || c.getContext('webgl'); return g ? { ok: true, w: g.drawingBufferWidth, h: g.drawingBufferHeight } : { ok: false }; });
  console.log('\n── LIVE WIRING ──');
  console.log('  REACHED_GAME spawn=', JSON.stringify(spawn), '| POINTER_LOCK', locked, '| WEBGL', JSON.stringify(gl));
  await page.waitForFunction(() => window.__mt && window.__mt.length > 1, { timeout: 8000 });

  // Hold W long enough for the slow headless loop to run several real frames.
  const tHold0 = await now(page);
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(1600);
  const tRel = await now(page);
  await page.keyboard.up('KeyW');
  await page.waitForTimeout(1400);
  const mt = await page.evaluate(t => window.__mt.filter(s => s.t >= t - 1), tHold0);
  const holdFrames = mt.filter(s => s.fwd !== 0);
  const relFrames  = mt.filter(s => s.t >= tRel - 1 && s.fwd === 0);
  const liveAccelMax = holdFrames.reduce((m, s) => Math.max(m, s.speed), 0);
  let liveDecMono = true; for (let i = 1; i < relFrames.length; i++) if (relFrames[i].speed > relFrames[i - 1].speed + 1e-6) liveDecMono = false;
  let liveGlide = 0; for (let i = 1; i < relFrames.length; i++) if (relFrames[i].speed > 0.3 && Math.abs(relFrames[i].speed - relFrames[i - 1].speed) < 1e-5) liveGlide++;
  const liveReached0 = relFrames.some(s => s.speed === 0);
  console.log('  HOLD frames=', holdFrames.length, 'maxSpeed=', liveAccelMax.toFixed(3), '(accelerated>1:', liveAccelMax > 1, ')');
  console.log('  REL speeds:', relFrames.map(s => s.speed.toFixed(2)).join(' '), '| mono', liveDecMono, '| reached0', liveReached0, '| glide', liveGlide);

  // real fire → shoot emits (regression) + recoilKick in real loop
  const shotB = await page.evaluate(() => window.__sent.filter(s => s.type === 'shoot').length);
  const tFire = await now(page);
  await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' });
  await page.waitForTimeout(400);
  const shotA = await page.evaluate(() => window.__sent.filter(s => s.type === 'shoot').length);
  const liveRecoilPeak = (await page.evaluate(t => window.__mt.filter(s => s.t >= t - 1), tFire)).reduce((m, s) => Math.max(m, s.recoil), 0);
  console.log('  SHOOT_EMITTED', shotA > shotB, `(${shotB}->${shotA})`, '| live loop recoilKick:', liveRecoilPeak.toFixed(3));

  // 2 live screenshots (rest + fired)
  await page.evaluate(() => document.dispatchEvent(new MouseEvent('mousemove', { movementX: 0, movementY: -28, bubbles: true })));
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(OUT, 'live_rest.png') });
  await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' });
  await page.waitForTimeout(30);
  await page.screenshot({ path: path.join(OUT, 'live_fired.png') });

  const allMt = await page.evaluate(() => window.__mt.slice());
  fs.writeFileSync(path.join(OUT, 'motion_timeline.csv'),
    ['t_ms,dt,speed,eyeY,gunZ,recoil,land,fwd'].concat(allMt.map(s => [s.t.toFixed(1), s.dt.toFixed(4), s.speed.toFixed(4), s.eyeY.toFixed(5), s.gunZ.toFixed(4), s.recoil.toFixed(4), s.land.toFixed(4), s.fwd].join(','))).join('\n'));

  const C3_pass = gl.ok && gl.w > 0 && gl.h > 0 && cerr.length === 0 && perr.length === 0;
  const wiring_pass = hasMotion && locked && (liveAccelMax > 1) && liveDecMono && liveReached0 && liveGlide === 0 && (shotA > shotB) && (liveRecoilPeak > 0.05);

  fs.writeFileSync(path.join(OUT, 'motion_evidence.json'), JSON.stringify({
    when: new Date().toISOString(),
    deterministicCurve: { pass: detPass, gate60: gate60(det.f60), gate5: gate5(det.f5), fpsIndep: det.fpsIndep, f60: det.f60, f5: det.f5 },
    liveWiring: { pass: wiring_pass, hasMotion, pointerLock: locked, webgl: gl, spawn, holdFrames: holdFrames.length, liveAccelMax: +liveAccelMax.toFixed(3), liveDecelSpeeds: relFrames.map(s => +s.speed.toFixed(3)), liveDecMono, liveReached0, liveGlide, shootEmitted: shotA > shotB, liveRecoilPeak: +liveRecoilPeak.toFixed(3) },
    errors: { console: cerr.length, page: perr.length, consoleSample: cerr.slice(0, 4), pageSample: perr.slice(0, 4) },
    verdict: { deterministicCurve: detPass, liveWiring: wiring_pass, errorsWebGL: C3_pass },
  }, null, 2));

  console.log('\nCONSOLE_ERRORS', cerr.length, 'PAGE_ERRORS', perr.length);
  if (cerr.length) console.log('CERR', JSON.stringify(cerr.slice(0, 4)));
  if (perr.length) console.log('PERR', JSON.stringify(perr.slice(0, 4)));

  const PASS = detPass && wiring_pass && C3_pass;
  console.log('\n=== FINAL MOTION INTEGRATION VERDICT:', PASS ? 'PASS' : 'FAIL', '===');
  console.log('   deterministicCurve:', detPass, '| liveWiring:', wiring_pass, '| errors+webgl:', C3_pass);
  await browser.close();
  process.exit(PASS ? 0 : 1);
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(2); });
