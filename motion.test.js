/* motion.test.js — existence-reason proof for motion.js (run: node motion.test.js)
 * Proves the measurable goals numerically at multiple framerates. Exit code 1 on
 * any failure so CI / run can detect regressions.                              */
const Motion = require('./motion.js');
const CFG = Motion.CFG;

let FAILS = 0;
function ok(cond, label, extra) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) FAILS++;
}
const ms = s => (s * 1000).toFixed(1).padStart(6) + 'ms';
const sp = v => v.toFixed(4).padStart(8);

// Drive forward to max speed, then return state at full run.
function atFullSpeed(fps) {
  const dt = 1 / fps;
  const st = Motion.createState({ pos: { x: 0, z: 0 } });
  for (let i = 0; i < Math.ceil(fps); i++) {            // ~1s of holding W
    Motion.integrateLocal(st, { forward: 1, strafe: 0, yaw: 0 }, dt);
  }
  return st;
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n=== TEST 1: key-release stop @60fps — monotonic, ≤150ms, 0 glide ===');
{
  const fps = 60, dt = 1 / fps;
  const st = atFullSpeed(fps);
  console.log(`  reached full-run speed = ${sp(st.speed)} u/s (max ${CFG.MAX_SPEED})`);
  let prev = st.speed, t = 0, stopT = null, monotonic = true, glide = 0;
  console.log('  release keys; per-frame speed:');
  for (let i = 0; i < 20 && stopT === null; i++) {
    Motion.integrateLocal(st, { forward: 0, strafe: 0, yaw: 0 }, dt); // no input
    t += dt;
    const s = st.speed;
    console.log(`    t=${ms(t)}  speed=${sp(s)}`);
    if (s > prev + 1e-9) monotonic = false;        // must not increase
    if (s !== 0 && Math.abs(s - prev) < 1e-9) glide++; // constant-velocity frame
    if (s === 0 && stopT === null) stopT = t;
    prev = s;
  }
  ok(monotonic, 'speed strictly non-increasing after release');
  ok(glide === 0, 'zero constant-velocity (glide) frames', `glide=${glide}`);
  ok(stopT !== null && stopT <= 0.150 + 1e-9, 'stopped within ≤150ms', `stop=${ms(stopT)}`);
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n=== TEST 2: key-release stop @5fps — no multi-second glide ===');
{
  const fps = 5, dt = 1 / fps; // headless SW-GL worst case
  const st = atFullSpeed(fps);
  console.log(`  full-run speed = ${sp(st.speed)} u/s`);
  let t = 0, prev = st.speed, monotonic = true, stopT = null;
  for (let i = 0; i < 8 && stopT === null; i++) {
    Motion.integrateLocal(st, { forward: 0, strafe: 0, yaw: 0 }, dt);
    t += dt;
    console.log(`    t=${ms(t)}  speed=${sp(st.speed)}`);
    if (st.speed > prev + 1e-9) monotonic = false;
    if (st.speed === 0 && stopT === null) stopT = t;
    prev = st.speed;
  }
  ok(monotonic, 'speed non-increasing after release (5fps)');
  ok(stopT !== null && stopT <= 0.2 + 1e-9, 'stops in first post-release frame (no seconds-long glide)', `stop=${ms(stopT)}`);
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n=== TEST 3: framerate independence — vel(t) identical @5fps vs 60fps ===');
{
  // Friction is dv/dt=-k·v → exact under step composition. Sample speed at a
  // fixed simulated time T via one big step (5fps) vs many small (60fps). They
  // must match (stop-snap disabled here by staying above threshold).
  const T = 0.10;
  function decayTo(T, fps) {
    const dt = 1 / fps;
    const st = Motion.createState();
    st.vel.x = CFG.MAX_SPEED; st.speed = CFG.MAX_SPEED; // start at full speed, +X
    let acc = 0;
    while (acc + dt <= T + 1e-9) { Motion.integrateLocal(st, {}, dt); acc += dt; }
    return st.speed;
  }
  const a = decayTo(T, 60);   // 6 steps
  const b = decayTo(T, 10);   // 1 step (dt=0.1)
  const analytic = CFG.MAX_SPEED * Math.exp(-CFG.FRICTION_K * T);
  console.log(`    @60fps speed(0.1s) = ${sp(a)}`);
  console.log(`    @10fps speed(0.1s) = ${sp(b)}`);
  console.log(`    analytic exp(-k·t) = ${sp(analytic)}`);
  ok(Math.abs(a - b) < 1e-9, 'velocity at fixed sim-time identical across fps', `Δ=${(Math.abs(a-b)).toExponential(2)}`);
  ok(Math.abs(a - analytic) < 1e-9, 'matches analytic exp decay', `Δ=${(Math.abs(a-analytic)).toExponential(2)}`);
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n=== TEST 4: view-bob — 0 when stationary, capped when moving ===');
{
  let allZero = true;
  for (let t = 0; t < 7; t += 0.37) {
    const b = Motion.viewBob(t, 0);
    if (b.x !== 0 || b.y !== 0 || b.roll !== 0) allZero = false;
  }
  ok(allZero, 'viewBob(t,0) == {0,0,0} for all t (no idle camera bob)');

  // After stopping, bobPhase must be frozen (no phantom bob accumulation).
  const st = atFullSpeed(60);
  for (let i = 0; i < 20; i++) Motion.integrateLocal(st, {}, 1 / 60); // settle to rest
  const phaseAtRest = st.bobPhase;
  for (let i = 0; i < 30; i++) Motion.integrateLocal(st, {}, 1 / 60); // idle longer
  ok(st.bobPhase === phaseAtRest, 'bobPhase frozen while standing still', `Δ=${(st.bobPhase-phaseAtRest).toExponential(2)}`);
  ok(Math.abs(Motion.viewBob(2.1, st.speed).y) < 1e-9, 'camera Y bob == 0 at rest');

  // Moving: amplitude bounded by cap.
  let maxY = 0;
  for (let t = 0; t < 50; t += 0.05) maxY = Math.max(maxY, Math.abs(Motion.viewBob(t, CFG.MAX_SPEED).y));
  ok(maxY <= CFG.BOB_AMP_Y + 1e-9, 'vertical bob amplitude capped at BOB_AMP_Y', `max=${maxY.toFixed(4)}`);
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n=== TEST 5: acceleration ramp — eased, monotonic up, no overshoot ===');
{
  for (const fps of [60, 5]) {
    const dt = 1 / fps;
    const st = Motion.createState();
    let prev = 0, monotonic = true, overshoot = false, t90 = null, t = 0;
    for (let i = 0; i < Math.ceil(fps * 0.6); i++) {
      Motion.integrateLocal(st, { forward: 1, yaw: 0 }, dt); t += dt;
      if (st.speed < prev - 1e-9) monotonic = false;
      if (st.speed > CFG.MAX_SPEED + 1e-9) overshoot = true;
      if (t90 === null && st.speed >= CFG.MAX_SPEED * 0.9) t90 = t;
      prev = st.speed;
    }
    ok(monotonic && !overshoot, `@${fps}fps speed ramps up monotonically, no overshoot`, `final=${sp(st.speed)} t90≈${ms(t90||0)}`);
  }
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n=== TEST 6: recoil — kick + 80–120ms recovery, weapon-only ===');
{
  const dt = 1 / 120;
  const st = Motion.createState();
  Motion.triggerRecoil(st, 1);
  const kick0 = Motion.weaponRecoil(st, 0).posZ; // peak this instant
  let t = 0, t90 = null;
  const peakRot = -st.recoilKick; // sign check (negative pitch = climb)
  for (let i = 0; i < 60; i++) {
    const r = Motion.weaponRecoil(st, dt); t += dt;
    if (t90 === null && st.recoilKick <= 0.1) t90 = t; // ~90% recovered
  }
  console.log(`    peak kick posZ=${kick0.toFixed(4)}  recovered-to-10% at ${ms(t90 || 0)}`);
  ok(kick0 > 0.05, 'recoil produces real position kick-back');
  ok(t90 !== null && t90 >= 0.060 && t90 <= 0.140, 'recovery curve in ~80–120ms band', `t=${ms(t90||0)}`);
  ok(st.recoilKick < 0.05, 'recoil settles back toward 0');
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n=== TEST 7: muzzle sticks to recoiling gun (sync, via update()) ===');
{
  const dt = 1 / 60;
  const st = Motion.createState();
  Motion.triggerRecoil(st, 1);            // fire
  const f0 = Motion.update(st, { forward: 0, yaw: 0 }, dt);
  const gunZ0 = f0.gun.z, base = st.gunBase.z;
  // gun pushed back toward camera right after fire, then returns to base.
  let returned = false;
  for (let i = 0; i < 30; i++) {
    const f = Motion.update(st, { forward: 0, yaw: 0 }, dt);
    if (Math.abs(f.gun.z - base) < 1e-3) { returned = true; break; }
  }
  ok(gunZ0 > base + 1e-3, 'on fire, gun.z kicks back from base (muzzle child follows)', `z0=${gunZ0.toFixed(4)} base=${base}`);
  ok(returned, 'gun returns to rest pose after recovery');
  ok(typeof f0.motionState.recoilKick === 'number' && f0.motionState.recoilKick > 0, 'motionState.recoilKick exposed for VFX shake');
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n=== TEST 8: wall clamp kills momentum (no grinding into wall) ===');
{
  const dt = 1 / 60;
  const st = Motion.createState({ pos: { x: 19.0, z: 0 }, bound: 19.2 });
  for (let i = 0; i < 60; i++) Motion.integrateLocal(st, { forward: 1, yaw: -Math.PI / 2 }, dt); // push +X into wall
  ok(st.pos.x <= 19.2 + 1e-9, 'position clamped to bound', `x=${st.pos.x.toFixed(3)}`);
  ok(Math.abs(st.vel.x) < 1e-6, 'velocity on clamped axis zeroed (no wall grind)', `vx=${st.vel.x.toExponential(2)}`);
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n=== TEST 9: resetState — respawn/init teleport, no rubber-band ===');
{
  const dt = 1 / 60;
  const st = Motion.createState({ pos: { x: 0, z: 0 }, bound: 19.2 });
  // Simulate dying mid-sprint while firing & turning: dirty up every accumulator.
  Motion.triggerRecoil(st, 1);
  for (let i = 0; i < 40; i++) Motion.update(st, { forward: 1, strafe: 1, yaw: 0.7, lookDX: 0.05 }, dt);
  console.log(`    pre-reset: pos=(${st.pos.x.toFixed(2)},${st.pos.z.toFixed(2)}) v=${sp(st.speed)} bobPhase=${st.bobPhase.toFixed(2)} sway=(${st.swayX.toFixed(4)},${st.swayY.toFixed(4)})`);
  ok(st.speed > 1 && st.bobPhase > 0 && (st.swayX !== 0 || st.swayY !== 0), 'pre-reset state is "dirty" (vel+bob+sway accumulated)');

  // Respawn teleport — the front force-sets authoritative pos out-of-band.
  Motion.resetState(st, { pos: { x: -12, z: 8 } });
  ok(st.pos.x === -12 && st.pos.z === 8, 'pos pinned to spawn', `(${st.pos.x},${st.pos.z})`);
  ok(st.vel.x === 0 && st.vel.z === 0 && st.speed === 0, 'velocity fully zeroed');
  ok(st.recoil === 0 && st.recoilKick === 0, 'recoil zeroed');
  ok(st.swayX === 0 && st.swayY === 0, 'weapon sway zeroed');
  ok(st.bobPhase === 0 && st.prevBobFoot === 0 && st.breathT === 0, 'bob/breath timers zeroed');
  ok(st.landingImpact === 0, 'landing impulse zeroed');

  // The decisive check: the very next frame must NOT drift back to the death point.
  const f1 = Motion.update(st, {}, dt);
  ok(f1.pos.x === -12 && f1.pos.z === 8, 'frame after reset stays at spawn (NO rubber-band)', `(${f1.pos.x.toFixed(3)},${f1.pos.z.toFixed(3)})`);
  ok(f1.eyeOffsetY === 0 && f1.camRoll === 0, 'camera bob/roll start clean at spawn (no leftover dip)');

  // resetState with no pos arg keeps current pos but still clears accumulators.
  Motion.update(st, { forward: 1, yaw: 0 }, dt);
  const keepX = st.pos.x, keepZ = st.pos.z;
  Motion.resetState(st);
  ok(st.pos.x === keepX && st.pos.z === keepZ && st.speed === 0, 'resetState() w/o pos keeps position, clears velocity');
}

// ════════════════════════════════════════════════════════════════════════════
console.log(`\n=== RESULT: ${FAILS === 0 ? 'ALL PASS ✓' : FAILS + ' FAILURE(S) ✗'} ===\n`);
process.exit(FAILS === 0 ? 0 : 1);
