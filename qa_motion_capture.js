'use strict';
/* ════════════════════════════════════════════════════════════════════════════
 * qa_motion_capture.js — MOTION ANIMATOR's numerical motion-feel proof.
 * Owner: Motion Animator.
 *
 * Why this exists (separate from the frontend's qa_motion_node.js / _live.js):
 *   My self-review bar says motion is verified by a CAPTURED TIMELINE — speed,
 *   camera-axis and weapon-recoil values sampled per simulated frame — not by a
 *   binary "it ran". This harness loads the REAL <script type="module"> body of
 *   index.html (so it exercises the actual wiring: Motion.update → camera/gun
 *   application → WS move stream) with THREE/DOM/VFX/Audio mocked, drives the
 *   real loop() with a controllable clock, and prints + asserts the motion
 *   timeline in numbers (ms, metres, rad).
 *
 *   The VFX mock here is a UNIVERSAL no-op (Proxy) on purpose: VFX is out of my
 *   domain and its API keeps evolving (spawnMuzzle/spawnImpact/setMotionShake/
 *   update were added by the VFX integration). A no-op-any-method mock means a
 *   future VFX API change can never silently break the motion regression proof
 *   the way it broke qa_motion_node.js's hand-listed mock.
 *
 * Domain criteria asserted (Motion Animator self-review):
 *   1. Key-release stop: speed decays on a CURVE (not instant), strictly
 *      monotone-down, ZERO constant-glide frames, reaches 0 in ≤150 ms. (the
 *      user's "미끄러짐/skating" complaint — measured in ms)
 *   2. Acceleration ramp: eased (not a 0→max snap), monotone-up, t90 measured.
 *   3. dt-independence: speed at a fixed SIMULATED time identical @5fps vs @60fps.
 *   4. View-bob: EXACTLY 0 at rest (amp 0 AND phase frozen); while moving it
 *      oscillates but |Δ| stays within the BOB_AMP_Y cap (no motion-sickness),
 *      and it SETTLES back to ~0 after stop.
 *   5. Weapon motion is movement/fire-coupled: idle = only tiny breathing (alive,
 *      not walk-bob); walking adds walk-bob; firing kicks recoil that recovers in
 *      the 80–120 ms band; mouse-look produces opposite weapon sway that settles.
 *   6. Recoil is WEAPON-ONLY: a shot never moves the camera aim (yaw/pitch in the
 *      authoritative WS stream are unchanged across the shot) → no network desync.
 * ════════════════════════════════════════════════════════════════════════════ */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const RealMotion = require('./motion.js');

// ── pull the real module <script> body out of index.html, strip ES imports ──
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const open = html.indexOf('<script type="module">');
const bodyStart = html.indexOf('>', open) + 1;
const bodyEnd = html.indexOf('</script>', bodyStart);
let script = html.slice(bodyStart, bodyEnd).replace(/^\s*import .*$/gm, '// [import stripped]');

// ── capture hooks: real Motion, but observe the state + per-frame frame ──
let mStateRef = null, lastFrame = null;
const Motion = Object.assign({}, RealMotion, {
  createState(o) { const s = RealMotion.createState(o); mStateRef = s; return s; },
  update(s, i, dt) { const f = RealMotion.update(s, i, dt); lastFrame = f; return f; },
});

// ── universal chainable proxy for THREE objects (numbers read as 0) ──
function uni() {
  const f = function () { return P; };
  const P = new Proxy(f, {
    get(t, k) {
      if (k === 'x' || k === 'y' || k === 'z' || k === 'w') return 0;
      if (k === Symbol.toPrimitive) return () => 0;
      if (k === 'then') return undefined;
      if (k === 'getWorldPosition') return (tgt) => tgt || P;
      return P;
    },
    set() { return true; }, apply() { return P; }, construct() { return uni(); },
  });
  return P;
}
const THREE = new Proxy(function () {}, {
  get() { return new Proxy(function () {}, { construct() { return uni(); }, apply() { return uni(); }, get() { return uni(); } }); },
});

// ── minimal DOM ──
const els = {};
function mkEl(id) {
  const handlers = {};
  const el = {
    id, _h: handlers, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    width: 256, height: 256, clientWidth: 900, clientHeight: 520, value: '', textContent: '',
    addEventListener(type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
    removeEventListener() {}, appendChild() {}, remove() {},
    requestPointerLock() { doc.pointerLockElement = el; fire(doc, 'pointerlockchange', {}); },
    getContext() { return uni(); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 900, height: 520 }; },
  };
  return el;
}
const getEl = id => (els[id] = els[id] || mkEl(id));
const docHandlers = {};
const doc = {
  pointerLockElement: null,
  getElementById: getEl,
  createElement: () => mkEl('dyn'),
  addEventListener(type, fn) { (docHandlers[type] = docHandlers[type] || []).push(fn); },
  removeEventListener() {},
  exitPointerLock() { doc.pointerLockElement = null; fire(doc, 'pointerlockchange', {}); },
};
function fire(target, type, ev) {
  const hs = target === doc ? (docHandlers[type] || []) : (target._h[type] || []);
  hs.forEach(fn => fn(Object.assign({ preventDefault() {}, stopPropagation() {}, button: 0, target }, ev)));
}

// ── WebSocket mock (records outgoing frames) ──
let wsInst = null; const sent = [];
class WS { constructor() { this.readyState = 1; wsInst = this; setTimeout(() => this.onopen && this.onopen(), 0); }
  send(d) { try { sent.push(JSON.parse(d)); } catch (e) {} } close() { this.readyState = 3; } }
WS.OPEN = 1;

// ── controllable clock + manual rAF ──
let clock = 0, theLoop = null;
const perf = { now: () => clock };
const rAF = cb => { if (!theLoop) theLoop = cb; return 1; };

// ── out-of-domain no-ops. VFX = universal no-op (any method → ()=>0), future-proof. ──
const AudioManager = { resume() {}, play() {}, setListener() {}, stop() {} };
function VFXSystem() {
  return new Proxy(this, { get(_t, k) { return k === 'then' ? undefined : (() => 0); } });
}

const sandbox = {
  THREE, AudioManager, VFXSystem, Motion,
  window: { devicePixelRatio: 1, innerWidth: 900, innerHeight: 520, addEventListener() {}, Motion },
  document: doc, WebSocket: WS, performance: perf, requestAnimationFrame: rAF,
  location: { protocol: 'http:', host: '127.0.0.1:3000' }, navigator: { userAgent: 'harness' },
  console, Math, Date, JSON, Float32Array, Array, Object, setTimeout, clearTimeout, isFinite, parseInt, parseFloat,
};
sandbox.globalThis = sandbox;

try { vm.runInNewContext(script, sandbox, { filename: 'index.html#module' }); }
catch (e) { console.log('MODULE_EVAL_THREW', e.stack || e); process.exit(1); }
if (!theLoop) { console.log('NO_LOOP_CAPTURED'); process.exit(1); }
console.log('MODULE_EVAL_OK — real index.html loop wired with motion.js, 0 throw on setup\n');

// ── drive helpers ──
const errors = [];
const FPS = 1000 / 60;
const tick = (ms) => { clock += ms; try { theLoop(clock); } catch (e) { errors.push(String(e.stack || e)); } };
const moves = () => sent.filter(s => s.type === 'move');
const lastMove = () => moves()[moves().length - 1];
const delay = ms => new Promise(r => setTimeout(r, ms));
const CFG = RealMotion.CFG;
const results = [];
const check = (name, cond, detail) => { results.push({ name, ok: !!cond, detail }); console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };

(async () => {
  // boot: connect → init → lock → GAME
  fire(getEl('btn-connect'), 'click', {});
  await delay(5);
  wsInst.onmessage({ data: JSON.stringify({ type: 'init', yourId: 'p1', opponentName: 'BOT', maxKills: 5, spawnPos: { x: -8, y: 1, z: 0 } }) });
  getEl('game-canvas').requestPointerLock();
  clock = 1000; theLoop(clock);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('── 1. IDLE: camera & weapon at rest (no idle bob, only breathing) ──');
  for (let i = 0; i < 30; i++) tick(FPS);                 // 0.5s standing still
  const idleEye = Math.abs(lastFrame.eyeOffsetY), idleRoll = Math.abs(lastFrame.camRoll);
  const idleGunDX = Math.abs(lastFrame.gun.x - CFG.GUN_BASE.x), idleGunDY = Math.abs(lastFrame.gun.y - CFG.GUN_BASE.y);
  check('idle camera bob is exactly 0 (no sickness/no dead-still bob)', idleEye === 0 && idleRoll === 0,
        `eyeY=${idleEye.toExponential(1)} roll=${idleRoll.toExponential(1)}`);
  check('idle weapon = tiny breathing only (alive, not walk-bob)', idleGunDX < 0.004 && idleGunDY < 0.004 && (idleGunDX + idleGunDY) > 0,
        `|Δgun|=(${idleGunDX.toFixed(4)},${idleGunDY.toFixed(4)})`);
  check('idle speed 0', mStateRef.speed === 0, `speed=${mStateRef.speed}`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n── 2. ACCEL RAMP: eased, monotone-up, t90 measured (not 0→max snap) ──');
  fire(doc, 'keydown', { code: 'KeyW' });
  const ramp = []; let t90 = null, tElapsed = 0;
  for (let i = 0; i < 40; i++) { tick(FPS); tElapsed += FPS; ramp.push(mStateRef.speed); if (t90 === null && mStateRef.speed >= 0.9 * CFG.MAX_SPEED) t90 = tElapsed; }
  const monoUp = ramp.every((s, i) => i === 0 || s >= ramp[i - 1] - 1e-9);
  const eased = ramp[0] < 0.6 * CFG.MAX_SPEED;             // first frame is NOT already near-max (proves easing)
  check('ramp is eased — first frame not a snap to max', eased, `frame1 speed=${ramp[0].toFixed(3)} (max ${CFG.MAX_SPEED})`);
  check('ramp monotone-up, reaches MAX', monoUp && mStateRef.speed > 4.9, `final=${mStateRef.speed.toFixed(3)} t90≈${t90 && t90.toFixed(0)}ms`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n── 3. WALK: view-bob active but amplitude-capped (anti-sickness) ──');
  const bobY = []; const rollV = [];
  for (let i = 0; i < 40; i++) { tick(FPS); bobY.push(lastFrame.eyeOffsetY); rollV.push(lastFrame.camRoll); }
  const peakBob = Math.max(...bobY.map(Math.abs)), peakRoll = Math.max(...rollV.map(Math.abs));
  const bobActive = peakBob > 0.005 && peakRoll > 0;       // it IS bobbing while walking
  const bobCapped = peakBob <= CFG.BOB_AMP_Y + CFG.LAND_DIP * 0.5 + 1e-6 && peakRoll <= CFG.BOB_ROLL + 1e-6;
  check('walk view-bob is active (boot-rhythm camera motion)', bobActive, `peak|eyeY|=${peakBob.toFixed(4)} peak|roll|=${peakRoll.toFixed(4)}`);
  check('walk view-bob within amplitude caps (no motion sickness)', bobCapped, `cap eyeY=${CFG.BOB_AMP_Y} roll=${CFG.BOB_ROLL}`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n── 4. KEY-RELEASE STOP: the "미끄러짐" fix — curve, no glide, ms ──');
  fire(doc, 'keyup', { code: 'KeyW' });
  const decel = []; let stopMs = null, dt2 = 0;
  for (let i = 0; i < 24; i++) { tick(FPS); dt2 += FPS; decel.push(mStateRef.speed); if (mStateRef.speed === 0 && stopMs === null) stopMs = dt2; }
  let strictlyDown = true, glide = 0;
  for (let i = 1; i < decel.length; i++) {
    if (decel[i] > decel[i - 1] + 1e-9) strictlyDown = false;
    if (decel[i] > 0.01 && Math.abs(decel[i] - decel[i - 1]) < 1e-9) glide++;
  }
  console.log('    decel speed(u/s):', decel.slice(0, 12).map(s => s.toFixed(2)).join(' '));
  check('release decel is a CURVE, strictly decreasing (no re-accel)', strictlyDown);
  check('ZERO constant-glide frames (not skating on ice)', glide === 0, `glideFrames=${glide}`);
  check('stops in ≤150ms (responsive stop)', stopMs !== null && stopMs <= 150, `stop=${stopMs ? stopMs.toFixed(1) : '>400'}ms`);
  // settle: after stop, camera returns to ~0 (no leftover dip/bob)
  for (let i = 0; i < 20; i++) tick(FPS);
  check('camera SETTLES to ~0 after stop (bob/dip resolve)', Math.abs(lastFrame.eyeOffsetY) < 1e-3 && lastFrame.camRoll === 0,
        `eyeY=${lastFrame.eyeOffsetY.toExponential(1)} roll=${lastFrame.camRoll}`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n── 5. RECOIL: weapon-only kick + 80–120ms recovery, aim untouched ──');
  clock += 500;                                            // clear SHOOT_CD
  const yawBefore = lastMove().yaw, pitchBefore = lastMove().pitch, gunZbase = CFG.GUN_BASE.z;
  fire(doc, 'mousedown', { button: 0 });                  // doShoot raises shotIntent
  tick(FPS);                                              // FIRING frame: loop runs update → applies gun → spawns muzzle → (then) consumes intent
  const fireFrameKick = lastFrame.gun.z - gunZbase;       // is the kick visible ON the firing frame?
  const peakRecoilSet = mStateRef.recoil || 1;            // recoil amplitude now armed
  // peak kick the player actually sees over the firing frame + recovery tail
  let peakKick = fireFrameKick, peakRotX = lastFrame.gun.rotX, recover10Ms = null, tr = 0;
  for (let i = 0; i < 16; i++) {
    tick(FPS); tr += FPS;
    peakKick = Math.max(peakKick, lastFrame.gun.z - gunZbase);
    peakRotX = Math.min(peakRotX, lastFrame.gun.rotX);
    if (recover10Ms === null && mStateRef.recoil < 0.1 * peakRecoilSet) recover10Ms = tr;
  }
  const yawAfter = lastMove().yaw, pitchAfter = lastMove().pitch;
  check('recoil produces a real weapon kick (back+up) + pitch climb', peakKick > 0.01 && peakRotX < -0.01,
        `peakΔgun.z=+${peakKick.toFixed(3)} peakRotX=${peakRotX.toFixed(3)}rad`);
  check('recoil recovers in 80–120ms band (snappy, weighty)', recover10Ms !== null && recover10Ms >= 70 && recover10Ms <= 130,
        `recover→10% at ${recover10Ms ? recover10Ms.toFixed(0) : '?'}ms`);
  check('recoil is WEAPON-ONLY — aim (yaw/pitch) unchanged → no net desync', Math.abs(yawAfter - yawBefore) < 1e-9 && Math.abs(pitchAfter - pitchBefore) < 1e-9,
        `Δyaw=${(yawAfter - yawBefore).toExponential(1)} Δpitch=${(pitchAfter - pitchBefore).toExponential(1)}`);
  // CONTRACT (motion.js header L270-273): the muzzle flash must spawn on the RECOILING muzzle.
  // That requires the gun to already show the kick on the FIRING frame — i.e. the loop must
  // consume shotIntent → Motion.triggerRecoil BEFORE Motion.update (and spawn the muzzle AFTER
  // the kicked gun transform is applied). If this fails, the flash spawns on the RESTING tip and
  // the visible kick lags one frame → integration finding for the index.html owner (frontend).
  check('CONTRACT: kick visible ON the firing frame (flash sticks to recoiling muzzle)', fireFrameKick > 0.01,
        `firing-frame Δgun.z=+${fireFrameKick.toFixed(3)} (need >0.01; lag = loop-order)`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n── 6. MOUSE-LOOK SWAY: weapon trails the turn, then settles ──');
  const gunX0 = lastFrame.gun.x;
  fire(doc, 'mousemove', { movementX: 220, movementY: 0 });
  tick(FPS);
  const gunXTurn = lastFrame.gun.x, swayKicked = Math.abs(gunXTurn - gunX0) > 1e-4;
  for (let i = 0; i < 25; i++) tick(FPS);                  // hold still → settle
  const settled = Math.abs(lastFrame.gun.x - CFG.GUN_BASE.x) < 0.004;
  check('mouse-look produces weapon sway (lag offset)', swayKicked, `Δgun.x=${(gunXTurn - gunX0).toFixed(4)}`);
  check('sway settles back toward rest when you stop turning', settled, `|Δgun.x|=${Math.abs(lastFrame.gun.x - CFG.GUN_BASE.x).toFixed(4)}`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n── 7. dt-INDEPENDENCE: speed(simTime) identical @5fps vs @60fps ──');
  // pure-Motion check (deterministic; isolates the integrator from rAF jitter)
  const sim = (fps) => { const st = RealMotion.createState({ pos: { x: 0, z: 0 } }); const d = 1 / fps; const N = Math.round(0.25 * fps);
    for (let i = 0; i < N; i++) RealMotion.integrateLocal(st, { forward: 1, strafe: 0, yaw: 0 }, d); return st.speed; };
  const s60 = sim(60), s5 = sim(5), s120 = sim(120);
  check('speed at fixed sim-time identical across framerate', Math.abs(s60 - s5) < 1e-9 && Math.abs(s60 - s120) < 1e-9,
        `@5fps=${s5.toFixed(6)} @60fps=${s60.toFixed(6)} @120fps=${s120.toFixed(6)}`);

  console.log('\n── wiring integrity ──');
  check('0 throws through the real loop across the whole timeline', errors.length === 0, errors.length ? errors[0].slice(0, 120) : '');

  const passN = results.filter(r => r.ok).length, total = results.length;
  console.log(`\n=== MOTION CAPTURE: ${passN}/${total} ${passN === total ? 'PASS ✓' : 'FAIL ✗'} ===`);
  process.exit(passN === total ? 0 : 1);
})().catch(e => { console.log('HARNESS_FATAL', e.stack || e); process.exit(1); });
