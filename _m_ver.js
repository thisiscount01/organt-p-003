/* ════════════════════════════════════════════════════════════════════════════
 * motion.js — First-person motion physics & weapon animation (PURE module)
 * Owner: Motion Animator.  Depends on NOTHING (no THREE, no scene/camera/DOM).
 *
 * Why this exists:
 *   index.html integrated own-player movement by writing position DIRECTLY
 *   (px += dir*SPEED*dt). Velocity snapped 0→5→0 with no accel/friction/inertia,
 *   py was pinned to 1 (no view-bob / weight), and the gun used a constant idle
 *   sway divorced from movement & firing. Result = "skating on frictionless ice"
 *   plus dead weapon motion. This module replaces that inline logic with a
 *   velocity-vector state machine and movement-coupled weapon motion.
 *
 * Design guarantees (verified in motion.test.js, run with `node`):
 *   • Velocity is a separate vector. Acceleration toward a wish-dir + exponential
 *     friction (vel *= exp(-k·dt)) + a stop-snap threshold.
 *   • Key release  → speed strictly DECREASES every frame (0 constant-glide
 *     frames) and reaches exactly 0 in ≤150ms — at ANY framerate.
 *   • ALL integration is dt(seconds)-based. Exponential decay is exact under
 *     step composition: exp(-k·dt1)·exp(-k·dt2)=exp(-k·(dt1+dt2)), so the
 *     velocity at a given SIMULATED time is identical at 5fps or 60fps. Flash /
 *     stop response never stretch or shorten with framerate.
 *   • View-bob amplitude scales with speed and the bob phase only advances while
 *     moving → when standing still the camera Y does NOT bob (amp 0 AND phase
 *     frozen — double guarantee).
 *   • Recoil = position kick-back + pitch rotation + 80–120ms recovery curve,
 *     applied to the WEAPON only (never the camera/aim → no network desync).
 *   • motionState.{speed, landingImpact, recoilKick} is exposed for VFX to read
 *     as a camera-shake trigger. VFX cannot mutate movement physics.
 *
 * Public API (front-end calls only; see Motion.update for the one-call path):
 *   Motion.createState(opts)            → fresh motion state object
 *   Motion.integrateLocal(state,input,dt) → {pos,vel}   (mutates state)
 *   Motion.viewBob(t, speed)            → {x,y,roll}    (pure)
 *   Motion.weaponSway(state,input,dt)   → {x,y}         (mutates sway state)
 *   Motion.weaponRecoil(state,dt)       → {posY,posZ,rotX} (decays recoil)
 *   Motion.triggerRecoil(state,amount?) → void          (consume shotIntent)
 *   Motion.resetState(state,{pos,...})  → state         (respawn/init teleport resync)
 *   Motion.update(state,input,dt)       → frame {pos,vel,eyeOffsetY,camRoll,
 *                                                 gun,motionState}
 * ════════════════════════════════════════════════════════════════════════════ */
(function (root, factory) {
  const Motion = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = Motion; // node
  if (root) root.Motion = Motion;                                              // browser <script>
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  const clamp = (v, a, b) => (v < a ? a : (v > b ? b : v));
  const EPS = 1e-6;

  // ── Tunable config (all in SI-ish: meters/units, seconds, radians) ──────────
  const CFG = {
    // Locomotion
    MAX_SPEED:   5.0,   // u/s  — parity with original SPEED=5.0 (network unchanged)
    ACCEL:       38,    // u/s² — ramp to max in ~0.13s (ease-in weight)
    FRICTION_K:  20,    // 1/s  — exp friction coeff when no input
    STOP_SNAP:   0.45,  // u/s  — below this with no input → snap to 0 (≤150ms stop)

    // View-bob (camera) — capped to avoid motion sickness, 0 when stationary
    BOB_FREQ:    2.2,   // bob phase rate per (speed·sec); stride cadence ∝ speed
    BOB_AMP_Y:   0.05,  // m  — vertical bounce (±)
    BOB_AMP_X:   0.02,  // m  — lateral (folded into camRoll, not world translate)
    BOB_ROLL:    0.006, // rad (~0.34°) — subtle camera roll side-to-side

    // Landing / footplant impulse (signal for VFX shake; subtle by design)
    LAND_K:      9,     // 1/s — landingImpact decay
    LAND_FOOT:   0.10,  // footfall pulse (·speedNorm)
    LAND_THUD:   0.40,  // hard-stop "plant your feet" pulse
    LAND_DIP:    0.018, // m  — visible camera dip per unit landingImpact

    // Weapon sway (movement-coupled lag + walk-bob + idle breathing)
    SWAY_LOOK:   0.9,   // mouse-look → opposite weapon lag gain
    SWAY_MAX:    0.05,  // clamp for look-lag offset
    SWAY_K:      9,     // settle rate (higher = snappier settle when you stop turning)
    WSWAY_BOB_X: 0.012, // weapon lateral walk-bob (·speedNorm)
    WSWAY_BOB_Y: 0.009, // weapon vertical walk-bob (·speedNorm)
    WSWAY_IDLE_X:0.0016,// idle breathing X (always, tiny — "settled", not dead)
    WSWAY_IDLE_Y:0.0020,// idle breathing Y
    WSWAY_TILT:  0.30,  // sway.x → gun roll factor

    // Recoil (weapon-only kick + 80–120ms recovery)
    RECOIL_K:    26,    // 1/s — recovery; recoil≈0.07 by ~100ms, ~0.04 by 120ms
    RECOIL_BACK: 0.072, // m  — kick toward camera (+Z)
    RECOIL_UP:   0.014, // m  — muzzle climb
    RECOIL_PITCH:0.14,  // rad — weapon pitch up

    // Defaults
    EYE_BASE:    1.6,   // m above player origin (front composes camera.y = py+EYE_BASE+eyeOffsetY)
    GUN_BASE: { x: 0.19, y: -0.14, z: -0.36 },
  };

  // ── State factory ───────────────────────────────────────────────────────────
  function createState(opts) {
    opts = opts || {};
    const p = opts.pos || {};
    return {
      pos:  { x: +p.x || 0, z: +p.z || 0 },
      vel:  { x: 0, z: 0 },
      speed: 0,
      prevSpeed: 0,
      bound: (opts.bound == null ? Infinity : opts.bound), // half-extent clamp (front passes HA-0.8)
      // bob / weapon timers
      bobPhase: 0,
      prevBobFoot: 0,    // floor(bobPhase/π) tracker for footfall edges
      breathT: 0,
      swayX: 0, swayY: 0,
      // recoil
      recoil: 0,
      // exposed signals (read-only for VFX)
      landingImpact: 0,
      recoilKick: 0,
      gunBase: opts.gunBase || CFG.GUN_BASE,
    };
  }

  // ── Core: velocity-vector integration ───────────────────────────────────────
  // input: { forward:-1|0|1, strafe:-1|0|1, yaw:rad }  (raw key axes; yaw = look)
  // Returns {pos,vel}; mutates state.{pos,vel,speed,bobPhase,landingImpact,...}.
  function integrateLocal(state, input, dt) {
    input = input || {};
    dt = +dt || 0;
    const f = input.forward || 0, s = input.strafe || 0, yaw = input.yaw || 0;

    // World-space wish direction (matches index.html basis: fw=-sin,fr=-cos / right=cos,-sin)
    let wx = 0, wz = 0, mag = 0;
    if (f || s) {
      const fw = -Math.sin(yaw), fr = -Math.cos(yaw);
      const rw =  Math.cos(yaw), rr = -Math.sin(yaw);
      wx = fw * f + rw * s;
      wz = fr * f + rr * s;
      mag = Math.hypot(wx, wz);
      if (mag > EPS) { wx /= mag; wz /= mag; }
    }
    const moving = mag > EPS;

    let vx = state.vel.x, vz = state.vel.z;
    if (moving) {
      // Accelerate toward wish dir; clamp to MAX_SPEED (momentum carried across
      // direction changes → weighty inertia). No friction while input is held.
      vx += wx * CFG.ACCEL * dt;
      vz += wz * CFG.ACCEL * dt;
      const sp = Math.hypot(vx, vz);
      if (sp > CFG.MAX_SPEED) { const k = CFG.MAX_SPEED / sp; vx *= k; vz *= k; }
    } else {
      // Exponential friction (frame-rate independent & exact under composition),
      // then snap to rest below threshold → strictly monotonic, ≤150ms, 0 glide.
      const decay = Math.exp(-CFG.FRICTION_K * dt);
      vx *= decay; vz *= decay;
      if (Math.hypot(vx, vz) < CFG.STOP_SNAP) { vx = 0; vz = 0; }
    }

    // Integrate position (dt-based) and clamp to arena; kill velocity on a
    // clamped axis so you don't grind momentum into a wall.
    let nx = state.pos.x + vx * dt;
    let nz = state.pos.z + vz * dt;
    const b = state.bound;
    if (isFinite(b)) {
      if (nx < -b) { nx = -b; vx = 0; } else if (nx > b) { nx = b; vx = 0; }
      if (nz < -b) { nz = -b; vz = 0; } else if (nz > b) { nz = b; vz = 0; }
    }

    state.prevSpeed = state.speed;
    state.pos.x = nx; state.pos.z = nz;
    state.vel.x = vx; state.vel.z = vz;
    state.speed = Math.hypot(vx, vz);

    // Advance bob phase ONLY while moving (∝ speed) → frozen when stopped.
    state.bobPhase += state.speed * CFG.BOB_FREQ * dt;

    // Landing / footplant impulses (signal only; VFX scales it for micro-shake).
    state.landingImpact *= Math.exp(-CFG.LAND_K * dt);
    const speedN = clamp(state.speed / CFG.MAX_SPEED, 0, 1);
    const foot = Math.floor(state.bobPhase / Math.PI); // each foot = π of phase
    if (foot !== state.prevBobFoot && state.speed > 0.5) {
      state.landingImpact += CFG.LAND_FOOT * speedN;
      state.prevBobFoot = foot;
    } else if (state.speed < EPS) {
      state.prevBobFoot = foot; // keep in sync so first step after idle isn't a phantom edge
    }
    // Hard-stop thud: was moving fast, just snapped to rest this frame.
    if (state.prevSpeed > 1.5 && state.speed === 0) {
      state.landingImpact += CFG.LAND_THUD;
    }

    return { pos: state.pos, vel: state.vel };
  }

  // ── View-bob (pure) — t = state.bobPhase, speed in u/s ──────────────────────
  // Amplitude ∝ speed → exactly {0,0,0} when standing still.
  function viewBob(t, speed) {
    const amp = clamp((speed || 0) / CFG.MAX_SPEED, 0, 1);
    if (amp <= 0) return { x: 0, y: 0, roll: 0 };
    return {
      x:    Math.cos(t)       * CFG.BOB_AMP_X * amp, // lateral (optional)
      y:    Math.sin(t * 2)   * CFG.BOB_AMP_Y * amp, // vertical: 2 bounces / stride
      roll: Math.sin(t)       * CFG.BOB_ROLL  * amp, // subtle weight-shift roll
    };
  }

  // ── Weapon sway — look-lag + walk-bob + idle breathing ──────────────────────
  // input may carry lookDX/lookDY (radians this frame) for turn-lag; optional.
  function weaponSway(state, input, dt) {
    input = input || {}; dt = +dt || 0;
    const speedN = clamp(state.speed / CFG.MAX_SPEED, 0, 1);

    // Mouse-look lag: weapon trails opposite to the turn, then settles when still.
    const tx = clamp(-(input.lookDX || 0) * CFG.SWAY_LOOK, -CFG.SWAY_MAX, CFG.SWAY_MAX);
    const ty = clamp(-(input.lookDY || 0) * CFG.SWAY_LOOK, -CFG.SWAY_MAX, CFG.SWAY_MAX);
    const k = 1 - Math.exp(-CFG.SWAY_K * dt);     // fps-independent settle
    state.swayX += (tx - state.swayX) * k;
    state.swayY += (ty - state.swayY) * k;

    // Walk-bob on the weapon (∝ speed → 0 when stopped).
    const bobX = Math.cos(state.bobPhase)     * CFG.WSWAY_BOB_X * speedN;
    const bobY = Math.sin(state.bobPhase * 2) * CFG.WSWAY_BOB_Y * speedN;

    // Idle breathing — always present but tiny ("settled", not dead, not walking).
    state.breathT += dt;
    const breX = Math.sin(state.breathT * 1.1) * CFG.WSWAY_IDLE_X;
    const breY = Math.sin(state.breathT * 0.9) * CFG.WSWAY_IDLE_Y;

    return { x: state.swayX + bobX + breX, y: state.swayY + bobY + breY };
  }

  // ── Weapon recoil — decays the kick; 80–120ms recovery ──────────────────────
  function weaponRecoil(state, dt) {
    dt = +dt || 0;
    state.recoil *= Math.exp(-CFG.RECOIL_K * dt);
    if (state.recoil < 1e-3) state.recoil = 0;
    state.recoilKick = state.recoil; // expose for VFX (muzzle-light / shake)
    return {
      posY: state.recoil * CFG.RECOIL_UP,
      posZ: state.recoil * CFG.RECOIL_BACK,   // +Z = back toward camera
      rotX: -state.recoil * CFG.RECOIL_PITCH, // muzzle climbs
    };
  }

  // ── Consume a shot intent (mousedown sets a flag; loop calls this) ───────────
  function triggerRecoil(state, amount) {
    state.recoil = Math.min(1.25, (amount == null ? 1 : amount));
    state.recoilKick = state.recoil;
  }

  // ── Hard teleport resync (respawn / init) ────────────────────────────────────
  // The front owns authoritative position and force-sets it on respawn/init
  // (out-of-band of this module). Because update() overwrites px from frame.pos,
  // a stale pos OR residual velocity here would rubber-band the player back to
  // the death point next frame. Call this whenever the front teleports: it pins
  // pos and zeroes EVERY accumulator (vel, recoil, sway, bob phase, landing
  // impulse, exposed signals) so the next frame starts truly at rest.
  // opts: { pos?:{x,z}, bound?, gunBase? } — pos defaults to current if omitted.
  function resetState(state, opts) {
    opts = opts || {};
    const p = opts.pos;
    if (p) {
      if (p.x != null) state.pos.x = +p.x || 0;
      if (p.z != null) state.pos.z = +p.z || 0;
    }
    if (opts.bound != null)   state.bound   = opts.bound;
    if (opts.gunBase != null) state.gunBase = opts.gunBase;
    state.vel.x = 0; state.vel.z = 0;
    state.speed = 0; state.prevSpeed = 0;
    state.bobPhase = 0; state.prevBobFoot = 0; state.breathT = 0;
    state.swayX = 0; state.swayY = 0;
    state.recoil = 0;
    state.landingImpact = 0; state.recoilKick = 0;
    return state;
  }

  // ── One-call convenience: integrate + bob + sway + recoil → full frame ───────
  // Order honors the loop contract: weapon motion is computed here; the FRONT
  // applies frame.gun, then updateMatrixWorld → muzzleTip.getWorldPosition →
  // VFX.spawnMuzzle, so the flash sticks to the recoiling muzzle (0 desync).
  function update(state, input, dt) {
    integrateLocal(state, input, dt);
    const recoil = weaponRecoil(state, dt);
    const sway   = weaponSway(state, input, dt);
    const bob    = viewBob(state.bobPhase, state.speed);
    const dip    = state.landingImpact * CFG.LAND_DIP;
    const gb     = state.gunBase || CFG.GUN_BASE;

    return {
      pos: { x: state.pos.x, z: state.pos.z },
      vel: { x: state.vel.x, z: state.vel.z },
      eyeOffsetY: bob.y - dip,        // front: camera.y = py + EYE_BASE + eyeOffsetY
      camRoll:    bob.roll,           // front (optional): camera.rotation.z
      gun: {
        x:    gb.x + sway.x,
        y:    gb.y + sway.y + recoil.posY,
        z:    gb.z + recoil.posZ,
        rotX: recoil.rotX,
        rotZ: sway.x * CFG.WSWAY_TILT, // subtle tilt with lateral sway
      },
      motionState: {
        speed:         state.speed,
        landingImpact: state.landingImpact,
        recoilKick:    state.recoilKick,
      },
    };
  }

  return {
    CFG,
    createState,
    integrateLocal,
    viewBob,
    weaponSway,
    weaponRecoil,
    triggerRecoil,
    resetState,
    update,
  };
});
