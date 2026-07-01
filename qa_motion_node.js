'use strict';
/* FRONTEND wiring integration harness (browserless).
 * Loads the REAL <script type="module"> body from index.html with THREE/DOM/VFX/Audio mocked
 * and the REAL motion.js, then drives the REAL state machine exactly like a browser:
 *   click "connect" -> WS open/join -> deliver 'init' -> gotoState(GAME)
 *   set pointerLockElement + fire pointerlockchange -> locked=true
 *   fire keydown/keyup/mousemove/mousedown -> drive loop() ticks (manual rAF, controlled dt)
 * Observes mState internals + the per-frame `frame` (via a thin Motion wrapper) AND the
 * outgoing WS move/shoot stream (the network/other-player-visible integrated position).
 * Proves: 0 throws through the wiring; inertial decel/no-glide; bob; recoil; resetState pin. */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const RealMotion = require('./motion.js');

// ── extract the module <script> body, strip imports (replaced by injected mocks) ──
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const open = html.indexOf('<script type="module">');
const bodyStart = html.indexOf('>', open) + 1;
const bodyEnd = html.indexOf('</script>', bodyStart);
let script = html.slice(bodyStart, bodyEnd);
script = script.replace(/^\s*import .*$/gm, '// [import stripped for harness]');

// ── observable hooks ──
let mStateRef = null, lastFrame = null, recoilTriggers = 0;
const Motion = Object.assign({}, RealMotion, {
  createState(o) { const s = RealMotion.createState(o); mStateRef = s; return s; },
  update(s, i, dt) { const f = RealMotion.update(s, i, dt); lastFrame = f; return f; },
  // Spy the trigger so the shoot test can assert recoil is armed ON the firing frame
  // regardless of loop order/dt (reading mState.recoil at a fixed instant is fragile:
  // the loop now arms recoil INSIDE the firing tick, and dt-clamp decays it the same
  // tick, so a level threshold gives false negatives — a call-count is order/dt-proof).
  triggerRecoil(s, a) { recoilTriggers++; return RealMotion.triggerRecoil(s, a); },
});

const sent = [];                 // outgoing WS frames
const errors = [];               // any thrown error during a driven step

// ── universal chainable proxy for THREE objects / contexts ──
function uni() {
  const f = function () { return P; };
  const P = new Proxy(f, {
    get(t, k) {
      if (k === 'x' || k === 'y' || k === 'z' || k === 'w') return 0;
      if (k === Symbol.toPrimitive) return () => 0;
      if (k === 'then') return undefined;            // not a thenable
      if (k === 'getWorldPosition') return (tgt) => tgt || P;
      return P;
    },
    set() { return true; },
    apply() { return P; },
    construct() { return uni(); },
  });
  return P;
}
const THREE = new Proxy(function () {}, {
  get(t, k) {
    // constants used as values (DoubleSide, RepeatWrapping, HalfFloatType, ...) -> harmless tokens
    return new Proxy(function () {}, { construct() { return uni(); }, apply() { return uni(); }, get() { return uni(); } });
  },
});

// ── minimal DOM ──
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
    fire(type, ev) { (handlers[type] || []).forEach(fn => fn(Object.assign({ preventDefault() {}, stopPropagation() {}, target: el }, ev))); },
  };
  return el;
}
const els = {};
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

// ── WebSocket mock ──
let wsInst = null;
class WS {
  constructor() { this.readyState = 1; wsInst = this; setTimeout(() => { if (this.onopen) this.onopen(); }, 0); }
  send(d) { try { sent.push(JSON.parse(d)); } catch (e) {} }
  close() { this.readyState = 3; }
}
WS.OPEN = 1;

// ── controllable clock + manual rAF ──
let clock = 0;
let theLoop = null;
const perf = { now: () => clock };
function rAF(cb) { if (!theLoop) theLoop = cb; return 1; }

const AudioManager = { resume() {}, play() {}, setListener() {}, stop() {} };
// Universal no-op VFX mock: any method → ()=>0. VFX is out-of-domain for this motion
// harness and its API keeps evolving (setMotionShake/spawnMuzzle/spawnImpact/update were
// added by the VFX integration). A Proxy means a future VFX API change can never silently
// break the motion regression the way a hand-listed method mock did.
function VFXSystem() { return new Proxy(this, { get: (_t, k) => (k === 'then' ? undefined : (() => 0)) }); }

const sandbox = {
  THREE, AudioManager, VFXSystem, Motion,
  window: { devicePixelRatio: 1, innerWidth: 900, innerHeight: 520, addEventListener() {}, Motion },
  document: doc,
  WebSocket: WS,
  performance: perf,
  requestAnimationFrame: rAF,
  location: { protocol: 'http:', host: '127.0.0.1:3000' },
  navigator: { userAgent: 'harness' },
  console, Math, Date, JSON, Float32Array, Array, Object, setTimeout, clearTimeout, isFinite, parseInt, parseFloat,
};
sandbox.globalThis = sandbox;

// ── evaluate the real module body ──
try {
  vm.runInNewContext(script, sandbox, { filename: 'index.html#module' });
} catch (e) { console.log('MODULE_EVAL_THREW', e.stack || e); process.exit(1); }
console.log('MODULE_EVAL_OK (scene setup + wiring ran, no throw)');
if (!theLoop) { console.log('NO_LOOP_CAPTURED'); process.exit(1); }

// ── helpers ──
const tick = (ms) => { clock += ms; try { theLoop(clock); } catch (e) { errors.push(String(e.stack || e)); } };
const moves = () => sent.filter(s => s.type === 'move');
const shoots = () => sent.filter(s => s.type === 'shoot');
const lastMove = () => { const m = moves(); return m[m.length - 1]; };
const delay = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // 1) connect: click btn-connect -> wsConnect -> new WS -> onopen(join)
  fire(getEl('btn-connect'), 'click', {});
  await delay(5);                                   // let WS onopen microtask + join fire
  // 2) deliver init (solo path mirrors server 'init')
  const initMsg = { type: 'init', yourId: 'p1', opponentName: 'BOT', maxKills: 5, spawnPos: { x: -8, y: 1, z: 0 } };
  wsInst.onmessage({ data: JSON.stringify(initMsg) });
  const spawn = initMsg.spawnPos;
  // 3) lock: pointerLockElement = canvas + fire pointerlockchange
  const canvas = getEl('game-canvas');
  canvas.requestPointerLock();                       // sets locked=true via real handler
  // prime a few idle ticks (GAME, locked, no keys) -> should stay pinned at spawn (init resetState)
  clock = 1000; theLoop(clock);
  for (let i = 0; i < 5; i++) tick(16);
  const idle = moves().slice(-5);
  const initPin = idle.length && idle.every(m => Math.hypot(m.x - spawn.x, m.z - spawn.z) < 0.01);
  console.log('INIT_SPAWN_PIN', initPin, 'pos=', idle.length ? `(${idle[idle.length-1].x.toFixed(2)},${idle[idle.length-1].z.toFixed(2)})` : 'none', 'speed=', mStateRef.speed.toFixed(3));

  // 4) MOVE: press W, ramp ~0.4s @60fps, watch speed climb to MAX
  fire(doc, 'keydown', { code: 'KeyW' });
  const rampSpeeds = [];
  for (let i = 0; i < 24; i++) { tick(1000 / 60); rampSpeeds.push(mStateRef.speed); }
  const ramped = mStateRef.speed > 4.9;
  const monoUp = rampSpeeds.every((s, i) => i === 0 || s >= rampSpeeds[i - 1] - 1e-9);
  const bobMoving = Math.abs(lastFrame.eyeOffsetY) > 0 || Math.abs(mStateRef.bobPhase) > 0;
  const mAfterRamp = lastMove();
  console.log('MOVE_RAMP speed=', mStateRef.speed.toFixed(3), 'ramped(>4.9)', ramped, 'monotoneUp', monoUp, 'bobActive', bobMoving);

  // 5) RELEASE: decel must be strictly decreasing, 0 glide, <=150ms stop  (through the real wiring)
  fire(doc, 'keyup', { code: 'KeyW' });
  const decel = []; let stopT = null; let t = 0;
  for (let i = 0; i < 18; i++) { tick(1000 / 60); t += 1000 / 60; decel.push(mStateRef.speed); if (mStateRef.speed === 0 && stopT === null) stopT = t; }
  let strictlyDown = true, glide = 0;
  for (let i = 1; i < decel.length; i++) {
    if (decel[i] > decel[i - 1] + 1e-9) strictlyDown = false;
    if (decel[i] > 0.01 && Math.abs(decel[i] - decel[i - 1]) < 1e-9) glide++; // constant-velocity frame
  }
  console.log('DECEL', decel.map(s => s.toFixed(2)).join(' '));
  console.log('DECEL_strictlyDown', strictlyDown, 'stopMs', stopT ? stopT.toFixed(1) : '>300', 'glideFrames', glide, 'restEyeOff', lastFrame.eyeOffsetY.toExponential(2), 'restRoll', lastFrame.camRoll);
  // At rest: stride view-bob is EXACTLY 0 (camRoll==0 proves bob amp 0 & phase frozen). The tiny
  // residual eyeOffsetY is the intended hard-stop landing dip (LAND_THUD) decaying toward 0 — settle, not bob.
  const bobRest = lastFrame.camRoll === 0 && Math.abs(lastFrame.eyeOffsetY) < 0.02;

  // 6) ROTATION regression: injected mousemove under lock -> yaw changes in move stream
  const yaw0 = lastMove().yaw;
  fire(doc, 'mousemove', { movementX: 200, movementY: 0 });
  tick(1000 / 60);
  const yaw1 = lastMove().yaw;
  console.log('YAW_DELTA', (yaw1 - yaw0).toFixed(4), 'rotated', Math.abs(yaw1 - yaw0) > 0.01);

  // 7) SHOOT regression + recoil trigger
  clock += 500;                                       // clear SHOOT_CD gate
  const sBefore = shoots().length;
  const recoilTrigBefore = recoilTriggers;
  fire(doc, 'mousedown', { button: 0 });              // doShoot raises shotIntent only
  tick(1000 / 60);                                    // firing frame: loop consumes intent → triggerRecoil → update → gun kicked
  const recoilOn = recoilTriggers > recoilTrigBefore; // recoil was armed ON the firing frame (order/dt-independent)
  const gunKick = lastFrame.gun.z;                    // recoil pushes gun +Z (toward camera) above base -0.36
  const sAfter = shoots().length;
  // let recoil recover ~120ms and confirm it decays back toward base
  for (let i = 0; i < 8; i++) tick(1000 / 60);
  const recovered = mStateRef.recoil < 0.2;
  console.log('SHOOT_EMITTED', sAfter > sBefore, `(${sBefore}->${sAfter})`, 'recoilTriggered', recoilOn, 'gunKickZ', gunKick.toFixed(3), 'recoveredBy120ms', recovered);
  const gunShapeOk = ['x','y','z','rotX','rotZ'].every(k => typeof lastFrame.gun[k] === 'number') &&
                     typeof lastFrame.eyeOffsetY === 'number' && typeof lastFrame.camRoll === 'number' &&
                     typeof lastFrame.motionState.speed === 'number';

  // 8) DEATH -> RESPAWN: move away, deliver kill(victim=me), let 600ms client respawn fire, verify pin
  fire(doc, 'keydown', { code: 'KeyW' });
  for (let i = 0; i < 20; i++) tick(1000 / 60);       // walk away from spawn
  fire(doc, 'keyup', { code: 'KeyW' });
  for (let i = 0; i < 4; i++) tick(1000 / 60);
  const awayPos = { x: mStateRef.pos.x, z: mStateRef.pos.z };
  const movedAway = Math.hypot(awayPos.x - spawn.x, awayPos.z - spawn.z) > 1.0;
  wsInst.onmessage({ data: JSON.stringify({ type: 'kill', killer: 'p2', victim: 'p1', kills: { p1: 0, p2: 1 } }) });
  await delay(700);                                   // real 600ms client respawn setTimeout fires here
  const beforeTickPos = { x: mStateRef.pos.x, z: mStateRef.pos.z };  // after resetState pin
  for (let i = 0; i < 6; i++) tick(1000 / 60);        // next frames must NOT rubber-band back to awayPos
  const finalPos = { x: mStateRef.pos.x, z: mStateRef.pos.z };
  const respawnPin = Math.hypot(finalPos.x - spawn.x, finalPos.z - spawn.z) < 0.01 && mStateRef.speed === 0;
  console.log('RESPAWN movedAway', movedAway, 'awayPos', `(${awayPos.x.toFixed(2)},${awayPos.z.toFixed(2)})`,
    'afterReset', `(${beforeTickPos.x.toFixed(2)},${beforeTickPos.z.toFixed(2)})`,
    'finalAfter6frames', `(${finalPos.x.toFixed(2)},${finalPos.z.toFixed(2)})`, 'PIN(noRubberBand)', respawnPin);

  console.log('STEP_ERRORS', errors.length, errors.slice(0, 3).join(' | '));

  const pass = initPin && ramped && monoUp && bobMoving && strictlyDown && (stopT && stopT <= 150) &&
    glide === 0 && bobRest && Math.abs(yaw1 - yaw0) > 0.01 && (sAfter > sBefore) && recoilOn && (gunKick > -0.36) &&
    recovered && gunShapeOk && movedAway && respawnPin && errors.length === 0;
  console.log('\n=== WIRING INTEGRATION VERDICT:', pass ? 'PASS' : 'FAIL', '===');
  process.exit(pass ? 0 : 1);
})().catch(e => { console.log('HARNESS_FATAL', e.stack || e); process.exit(1); });
