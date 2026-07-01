// ═══════════════════════════════════════════════════════════════════════════════
// vfx.js  —  VFX System for 1v1 FPS  (VFX 전문가 owner)
// ES Module, ZERO external assets — every texture is runtime-generated CanvasTexture.
//
// API (see bottom of file for full integration guide):
//   import VFXSystem from '/vfx.js';
//   const vfxSys = new VFXSystem({ THREE, scene, renderer, camera });
//
//   ── per-event (call from game logic) ──────────────────────────────────────────
//   vfxSys.spawnMuzzle(muzzlePos, dir)    — soft additive fire core + sparks + faint
//                                            smoke at the (recoiling) muzzle tip.
//                                            ALSO fires the muzzle PointLight burst.
//                                            muzzlePos,dir : THREE.Vector3 (world).
//   vfxSys.spawnImpact(point, normal)     — impact flash + outward spark STREAK cone (along
//                                            normal) + smoke puff. point,normal : THREE.Vector3.
//   vfxSys.spawnTracer(from, to)          — short additive bullet-tracer streak from the muzzle
//                                            (from) to a far aim point (to). Fades in ~75ms,
//                                            no afterimage. from,to : THREE.Vector3 (world).
//   vfxSys.triggerShake('hit'|'death')    — one-shot camera shake impulse (damage events).
//   vfxSys.triggerKillVignette(isKill)    — gold(kill)/red(death) CSS screen flash.
//
//   ── per-frame (call ONCE per frame, in order) ─────────────────────────────────
//   vfxSys.setMotionShake(recoilKick, landingImpact)  — continuous motion-driven micro
//                                            shake fed from motion.js motionState
//                                            (subtle; recoil kick + footplant). Optional.
//   vfxSys.update(dt)                      — ticks all particles + muzzle light decay.
//                                            dt = seconds. dt-accumulator lifetimes →
//                                            correct at 0.5–5fps headless (never stretch).
//   vfxSys.renderWithBloom(scene, cam, dt) — applies camera shake then bloom. Replaces
//                                            renderer.render(). Call LAST.
//   vfxSys.setSize(w, h)                   — call on canvas resize.
//
//   ── deprecated alias (kept for back-compat) ───────────────────────────────────
//   vfxSys.onShoot()                       — muzzle PointLight burst only. spawnMuzzle()
//                                            already does this; prefer spawnMuzzle().
// ═══════════════════════════════════════════════════════════════════════════════

// ─── VFX Configuration — ALL tuning in one place, no magic numbers elsewhere ──
export const VFX_CFG = {
  // ── Muzzle flash dynamic PointLight (camera-space, warm burst on every shot) ──
  MUZZLE_LIGHT_INTENSITY: 3.0,   // peak intensity — toned down 5.5→3.0 (criterion d)
  MUZZLE_LIGHT_RADIUS:    6.0,   // world-unit falloff radius
  MUZZLE_LIGHT_K:         55,    // 1/s — dt-based exp decay (≈65ms to near-zero, fps-independent)

  // ── Postprocessing bloom — inline WebGL pipeline, no external library ──
  // Pass order is FIXED (documented in _buildBloom). Only HOT CORES should glow.
  BLOOM_THRESHOLD: 0.72,  // luminance cutoff — raised 0.62→0.72 so only hot cores bloom (criterion d)
  BLOOM_STRENGTH:  1.30,  // additive bloom weight in composite pass (slightly down 1.35→1.30)

  // ── Camera shake (impulse) — screen-space offset, driven by damage events ──
  SHAKE_HIT_AMP:   0.030, // world-unit amplitude on damage hit (slightly down)
  SHAKE_DEATH_AMP: 0.066, // amplitude on death
  SHAKE_DECAY:     6.5,   // exponential decay rate (1/sec)
  SHAKE_FREQ:     44.0,   // oscillation frequency (rad/sec)

  // ── Continuous motion shake (fed each frame from motion.js motionState) ──
  // Subtle by design (criterion d): recoil kick is felt, footplant is a micro-bounce.
  SHAKE_RECOIL_AMP: 0.011, // m  — vertical felt-kick per unit recoilKick (recoilKick 0..1.25)
  SHAKE_LAND_AMP:   0.008, // m  — micro-bounce per unit landingImpact
  SHAKE_MOTION_FREQ: 46,   // rad/sec — jitter frequency for the motion shake

  // ── Kill/death screen vignette (CSS div overlay) ──
  KILL_VIG_HOLD:   120,   // ms at full opacity before fade
  KILL_VIG_FADE:   480,   // ms fade-out duration

  // ── Muzzle flash particles (procedural) ──
  // Two layered additive sprites: a small intense HOT CORE (round) inside a broader,
  // dimmer FLAME STAR (anisotropic, soft radial spikes). Both are DEDICATED, RE-TRIGGERED
  // sprites — each shot resets their age instead of stacking new additive copies, so rapid
  // fire can never accumulate into a white-out blob (criterion 1). Envelope = fast attack →
  // soft decay so the flash never snaps off in a single frame.
  MUZZLE_CORE_LIFE:    0.046, // s  — small hot heart (fast bright flicker, dt-based)
  MUZZLE_CORE_SIZE:    0.16,  // world-units — small so the bloom halo stays tight (criterion d)
  MUZZLE_CORE_COLOR:   [1.0, 0.93, 0.74], // hot warm-white core (additive)
  MUZZLE_CORE_ATTACK:  0.12,  // fraction of life spent rising to peak (rest = soft decay)
  MUZZLE_FLASH_LIFE:   0.064, // s  — flame lingers a touch past the core (soft afterglow tail)
  MUZZLE_FLASH_SIZE:   0.40,  // world-units — the visible flame shape (mostly below bloom thresh)
  MUZZLE_FLASH_COLOR:  [1.0, 0.72, 0.36], // warm orange flame (additive)
  MUZZLE_FLASH_ALPHA:  0.78,  // peak additive opacity — restrained so it reads as a flash, not a blob
  MUZZLE_FLASH_ATTACK: 0.16,  // fraction of life rising to peak
  MUZZLE_SPARK_COUNT: 14,
  MUZZLE_SPARK_LIFE:  0.11,  // s
  MUZZLE_SPARK_SMIN:  3.5,   // u/s
  MUZZLE_SPARK_SMAX:  7.5,
  MUZZLE_SPARK_SPREAD:0.34,  // cone half-angle (rad)
  MUZZLE_SPARK_DRAG:  5.0,   // 1/s exp velocity damp
  MUZZLE_SPARK_GRAV:  6.0,   // u/s² downward
  MUZZLE_SPARK_COOL:  0.30,  // forward muzzle sparks redden only slightly over their short life
  MUZZLE_SMOKE_LIFE:  0.40,  // s  — faint rising puff
  MUZZLE_SMOKE_SIZE:  0.12,  // start scale
  MUZZLE_SMOKE_GROW:  0.26,  // scale growth over life
  MUZZLE_SMOKE_RISE:  0.55,  // u/s upward drift
  MUZZLE_SMOKE_ALPHA: 0.16,  // start opacity (faint — criterion d)

  // ── Impact / hit-confirm particles ──
  IMPACT_CORE_LIFE:   0.055, // s  — bright impact flash (snappy: pop then collapse)
  IMPACT_CORE_SIZE:   0.26,  // toned down 0.30→0.26 so the flash reads as a HIT-POP, not a blob
  IMPACT_CORE_COLOR:  [1.0, 0.82, 0.60],
  IMPACT_SPARK_COUNT: 20,    // a few more sparks for a livelier burst
  IMPACT_SPARK_LIFE:  0.30,  // s  — long enough that sparks visibly fly outward & cool
  IMPACT_SPARK_SMIN:  4.5,   // raised 3.0→4.5  — sparks LEAVE the impact point fast (directionality)
  IMPACT_SPARK_SMAX:  12.0,  // raised 8.0→12.0 — a hot fast spread; bbox grows over the lifetime
  IMPACT_SPARK_SPREAD:0.70,  // wider cone off the surface normal
  IMPACT_SPARK_WIDTH: 0.022, // world half-width of a spark streak ribbon (head)
  IMPACT_SPARK_DRAG:  2.6,    // lowered 4.0→2.6 — less braking → sparks travel & SPREAD visibly
  IMPACT_SPARK_GRAV:  12.0,
  IMPACT_SPARK_COOL:  0.55,   // embers cool toward deep-orange/red over the LATE part of life
                              // (kicks in past mid-life so the early outward spread stays hot
                              //  & bright — keeps the directionality read, adds a dying-ember tail)
  IMPACT_SMOKE_LIFE:  0.45,
  IMPACT_SMOKE_SIZE:  0.14,
  IMPACT_SMOKE_GROW:  0.34,
  IMPACT_SMOKE_DRIFT: 0.45,  // u/s along normal
  IMPACT_SMOKE_RISE:  0.35,  // u/s upward
  IMPACT_SMOKE_ALPHA: 0.22,

  // ── Muzzle spark streak width (velocity-aligned ribbons) ──
  MUZZLE_SPARK_WIDTH: 0.016,  // thinner than impact — tight hot forward streaks

  // ── Spark streak rendering (velocity-aligned ribbons; dt-bounded motion-blur length) ──
  // Each spark renders as a soft additive ribbon whose tail = head − velDir·streakLen,
  // streakLen = clamp(speed·STREAK_TIME, MIN_LEN, MAX_LEN). World-space length, so it is
  // framerate-INDEPENDENT (no per-frame trail accumulation that would stretch at low fps).
  SPARK_STREAK_TIME: 0.022,  // s  — head→tail time gap → streak length ∝ current speed
  SPARK_MIN_LEN:     0.018,  // u  — minimum ribbon length (so a near-stopped ember is still a soft dot)
  SPARK_MAX_LEN:     0.42,   // u  — cap so a fast spark / low-fps step never draws a screen-long shard

  // ── Bullet tracer (hitscan beam: muzzle → far aim point along shot dir, fades fast) ──
  TRACER_LIFE:   0.075, // s  — a brief streak then GONE (no afterimage / lingering line)
  TRACER_LEN:    60.0,  // world units along the shot direction (far endpoint of the beam)
  TRACER_WIDTH:  0.020, // world half-width at the muzzle head (tapers toward the far end)
  TRACER_COLOR:  [1.0, 0.93, 0.70], // warm-white tracer core (additive → blooms to a hot line)
  TRACER_POOL:   4,

  // ── Pool sizes (pre-allocated; oldest recycled when exhausted) ──
  SPARK_POOL:  6,
  CORE_POOL:   6,
  SMOKE_POOL:  6,

  // ── Debug toggles — false disables an effect without removing code (QA-friendly) ──
  DBG_BLOOM:         true,
  DBG_CAMERA_SHAKE:  true,   // impulse (hit/death) shake
  DBG_MOTION_SHAKE:  true,   // continuous recoil/footplant micro-shake
  DBG_MUZZLE_LIGHT:  true,
  DBG_KILL_VIGNETTE: true,
  DBG_PARTICLES:     true,   // muzzle/impact procedural particles
  DBG_TRACER:        true,   // bullet tracer beam on shot
};

// ═══════════════════════════════════════════════════════════════════════════════
// VFXSystem — main class
// ═══════════════════════════════════════════════════════════════════════════════
export default class VFXSystem {
  /**
   * @param {object} opts
   * @param {*} opts.THREE    — the Three.js namespace
   * @param {*} opts.scene    — THREE.Scene (main game scene)
   * @param {*} opts.renderer — THREE.WebGLRenderer
   * @param {*} opts.camera   — THREE.PerspectiveCamera (player camera)
   */
  constructor({ THREE, scene, renderer, camera }) {
    this._T        = THREE;
    this._scene    = scene;
    this._renderer = renderer;
    this._camera   = camera;

    // ── Muzzle flash PointLight (camera-space; follows look direction) ──
    this._muzzleLight = new THREE.PointLight(
      0xffd9a0,                        // warm flame tone
      0,                               // start at 0 — active only on shoot
      VFX_CFG.MUZZLE_LIGHT_RADIUS,
      2.0                              // quadratic falloff
    );
    this._muzzleLight.position.set(0.19, -0.1, -0.4);
    camera.add(this._muzzleLight);
    this._mlInt = 0;                   // current intensity (dt-decayed in update())

    // ── Camera shake state (impulse) ──
    this._shakeAmt   = 0;
    this._shakePhase = 0;

    // ── Continuous motion shake (fed by setMotionShake) ──
    this._msRecoil = 0;
    this._msLand   = 0;
    this._msPhase  = 0;

    // ── Kill vignette DOM element ──
    this._killVigEl = (typeof document !== 'undefined') ? document.getElementById('kill-vignette') : null;
    this._kvTO1 = null;
    this._kvTO2 = null;

    // ── Bloom pipeline (inline WebGL; built once) ──
    this._bloom = this._buildBloom();

    // ── Procedural particle system (muzzle + impact) ──
    this._parts = this._buildParticles();

    // ── Debug/capture hook (ZERO gameplay impact — off by default) ──
    // _freeze: when true, update() is a no-op so a spawned muzzle/impact burst HOLDS at
    // its current age. Lets a headless capture harness step a flash to its peak then
    // freeze it across the (slow, dt-lifetimed) rAF loop for a deterministic screenshot
    // + gl.readPixels luminance analysis of the REAL integrated scene. Never set in play.
    this._freeze = false;
    if (typeof window !== 'undefined') window.__vfxSys = this; // capture-harness handle only
  }

  /** Debug capture aid — hold/release all particle aging + muzzle-light decay. Off in play. */
  setCaptureFreeze(b) { this._freeze = !!b; }

  // ──────────────────────────────────────────────────────────────────────────────
  // Public API — per-event particle spawns
  // ──────────────────────────────────────────────────────────────────────────────

  /**
   * Muzzle flash at the (recoiling) gun barrel tip. Spawns a soft additive fire core,
   * a forward spark cone, and a faint rising smoke puff — all camera-billboarded,
   * dt-lifetime'd. ALSO fires the muzzle PointLight burst (no separate onShoot needed).
   * @param {THREE.Vector3} muzzlePos — world position of the muzzle tip
   * @param {THREE.Vector3} dir       — world shot direction (need not be unit)
   */
  spawnMuzzle(muzzlePos, dir) {
    this._flashLight();
    if (VFX_CFG.DBG_PARTICLES) this._parts.spawnMuzzle(muzzlePos, dir);
  }

  /**
   * Impact effect at a hit point. Spawns a bright flash, a spark cone along the
   * surface normal, and a smoke puff. For body hits with no real surface normal,
   * pass the reverse shot direction (−dir) — sparks then spray back toward the shooter.
   * @param {THREE.Vector3} point  — world impact position
   * @param {THREE.Vector3} normal — outward surface normal (or −dir for body hits)
   */
  spawnImpact(point, normal) {
    if (VFX_CFG.DBG_PARTICLES) this._parts.spawnImpact(point, normal);
  }

  /**
   * Bullet tracer — a short additive light-streak from the muzzle to a far aim point,
   * representing the hitscan beam. Appears bright then fades within ~75ms (no afterimage,
   * no square). Spawn it on the SAME frame as the muzzle flash, AFTER the recoiling muzzle
   * world-pos is known, so the streak starts exactly at the barrel tip.
   * @param {THREE.Vector3} from — muzzle-tip world position (streak head)
   * @param {THREE.Vector3} to   — far world point along the shot direction (streak tail)
   */
  spawnTracer(from, to) {
    if (VFX_CFG.DBG_PARTICLES && VFX_CFG.DBG_TRACER) this._parts.spawnTracer(from, to);
  }

  /**
   * Continuous motion-driven micro-shake. Call each frame with motion.js values
   * BEFORE renderWithBloom. recoilKick (0..~1.25) = felt firing kick; landingImpact
   * (0..~0.5) = footplant bounce. Both already decay inside motion.js; this only maps
   * them to a subtle additive camera offset (consumed in renderWithBloom).
   * @param {number} recoilKick
   * @param {number} landingImpact
   */
  setMotionShake(recoilKick, landingImpact) {
    this._msRecoil = +recoilKick || 0;
    this._msLand   = +landingImpact || 0;
  }

  /**
   * Per-frame particle + muzzle-light tick. dt in seconds (dt-accumulator lifetimes
   * → identical wall-time behaviour at any framerate). Replaces the old inline
   * vfx.update(dt). Call once per frame before renderWithBloom.
   * @param {number} dt — delta time in seconds
   */
  update(dt) {
    dt = +dt || 0;
    if (this._freeze) return; // capture-hold: freeze particles + light at current age (debug only)
    // Muzzle light dt-decay (was setTimeout — now fps-independent)
    if (this._mlInt > 0) {
      this._mlInt *= Math.exp(-VFX_CFG.MUZZLE_LIGHT_K * dt);
      if (this._mlInt < 0.02) this._mlInt = 0;
      this._muzzleLight.intensity = this._mlInt;
    }
    if (VFX_CFG.DBG_PARTICLES) this._parts.update(dt);
  }

  /** Muzzle PointLight burst (private; triggered by spawnMuzzle and onShoot). */
  _flashLight() {
    if (!VFX_CFG.DBG_MUZZLE_LIGHT) return;
    this._mlInt = VFX_CFG.MUZZLE_LIGHT_INTENSITY;
    this._muzzleLight.intensity = this._mlInt;
  }

  /** @deprecated muzzle PointLight burst only — spawnMuzzle() already does this. */
  onShoot() { this._flashLight(); }

  // ──────────────────────────────────────────────────────────────────────────────
  // Public API — camera shake / vignette (event-driven)
  // ──────────────────────────────────────────────────────────────────────────────

  /** One-shot camera shake impulse. @param {'hit'|'death'} type */
  triggerShake(type) {
    if (!VFX_CFG.DBG_CAMERA_SHAKE) return;
    const amp = type === 'death' ? VFX_CFG.SHAKE_DEATH_AMP : VFX_CFG.SHAKE_HIT_AMP;
    this._shakeAmt = Math.max(this._shakeAmt, amp);
  }

  /** Kill/death CSS vignette. @param {boolean} isKill — true=gold, false=red */
  triggerKillVignette(isKill) {
    if (!VFX_CFG.DBG_KILL_VIGNETTE || !this._killVigEl) return;
    const el = this._killVigEl;
    el.style.transition = '';
    el.style.background = isKill
      ? 'radial-gradient(ellipse at center, rgba(255,220,30,0.28) 0%, rgba(255,140,0,0.48) 100%)'
      : 'radial-gradient(ellipse at center, transparent 30%, rgba(220,0,0,0.72) 100%)';
    el.style.opacity = '1';
    clearTimeout(this._kvTO1); clearTimeout(this._kvTO2);
    this._kvTO1 = setTimeout(() => {
      el.style.transition = `opacity ${VFX_CFG.KILL_VIG_FADE}ms ease-out`;
      el.style.opacity    = '0';
    }, VFX_CFG.KILL_VIG_HOLD);
    this._kvTO2 = setTimeout(() => { el.style.transition = ''; },
      VFX_CFG.KILL_VIG_HOLD + VFX_CFG.KILL_VIG_FADE);
  }

  // ──────────────────────────────────────────────────────────────────────────────
  // Public API — per-frame render (replaces renderer.render). Call LAST.
  // ──────────────────────────────────────────────────────────────────────────────

  /**
   * Applies camera shake (impulse + continuous motion) then runs bloom.
   * Must be called AFTER camera.position.set() — shake is an additive offset that
   * the next frame's set() resets (no accumulation).
   */
  renderWithBloom(scene, camera, dt) {
    dt = +dt || 0;

    // ── Impulse shake (hit/death) ──
    if (VFX_CFG.DBG_CAMERA_SHAKE && this._shakeAmt > 0.0005) {
      this._shakePhase += dt * VFX_CFG.SHAKE_FREQ;
      this._shakeAmt   *= Math.exp(-VFX_CFG.SHAKE_DECAY * dt);
      if (this._shakeAmt < 0.0005) {
        this._shakeAmt = 0;
      } else {
        const p  = this._shakePhase;
        const sx = (Math.sin(p * 1.0) * 0.65 + Math.sin(p * 2.7) * 0.35) * this._shakeAmt;
        const sy = (Math.sin(p * 1.5) * 0.65 + Math.sin(p * 3.1) * 0.35) * this._shakeAmt * 0.5;
        camera.position.x += sx;
        camera.position.y += sy;
      }
    }

    // ── Continuous motion shake (recoil felt-kick + footplant micro-bounce) ──
    // Subtle by design (criterion d). recoilKick/landingImpact already decay in motion.js,
    // so we just map current values to a small additive offset — no double-decay here.
    if (VFX_CFG.DBG_MOTION_SHAKE && (this._msRecoil > 0.001 || this._msLand > 0.001)) {
      this._msPhase += dt * VFX_CFG.SHAKE_MOTION_FREQ;
      const rk = this._msRecoil, li = this._msLand;
      const recoilUp = rk * VFX_CFG.SHAKE_RECOIL_AMP;            // smooth decaying upward kick
      const jitter   = (rk * 0.45 + li) * VFX_CFG.SHAKE_LAND_AMP; // tiny high-freq jitter
      camera.position.y += recoilUp + Math.sin(this._msPhase) * jitter * 0.5;
      camera.position.x += Math.sin(this._msPhase * 0.83) * jitter * 0.4;
    }

    this._bloom.render(scene, camera);
  }

  /** Call on canvas resize. @param {number} w @param {number} h (CSS px) */
  setSize(w, h) {
    this._bloom.setSize(w, h);
    this._parts.setSize(w, h);
  }

  // ──────────────────────────────────────────────────────────────────────────────
  // Private — procedural particle system (muzzle + impact)
  // ──────────────────────────────────────────────────────────────────────────────
  _buildParticles() {
    const T        = this._T;
    const scene    = this._scene;
    const renderer = this._renderer;
    const camera   = this._camera;
    const C        = VFX_CFG;

    // ── Procedural textures (zero external assets — radial alpha gradients) ──
    function radialTex(size, stops) {
      const cv = document.createElement('canvas'); cv.width = cv.height = size;
      const g  = cv.getContext('2d');
      const grd = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      for (const [o, col] of stops) grd.addColorStop(o, col);
      g.fillStyle = grd; g.fillRect(0, 0, size, size);
      const tex = new T.CanvasTexture(cv);
      tex.minFilter = T.LinearFilter; tex.magFilter = T.LinearFilter;
      tex.generateMipmaps = false;
      if ('colorSpace' in tex) tex.colorSpace = T.SRGBColorSpace;
      return tex;
    }
    // Soft round glow: bright opaque core → smooth alpha falloff → transparent rim.
    // The alpha falloff is what kills the "square" — corners are fully transparent.
    const glowTex = radialTex(64, [
      [0.00, 'rgba(255,255,255,1.00)'],
      [0.16, 'rgba(255,255,255,0.92)'],
      [0.40, 'rgba(255,255,255,0.38)'],
      [0.72, 'rgba(255,255,255,0.07)'],
      [1.00, 'rgba(255,255,255,0.00)'],
    ]);
    // Soft smoke: low-alpha grey puff with cloudy overlays.
    const smokeTex = (() => {
      const size = 64;
      const cv = document.createElement('canvas'); cv.width = cv.height = size;
      const g  = cv.getContext('2d');
      const base = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      base.addColorStop(0.0, 'rgba(180,180,180,0.55)');
      base.addColorStop(0.5, 'rgba(140,140,140,0.22)');
      base.addColorStop(1.0, 'rgba(120,120,120,0.00)');
      g.fillStyle = base; g.fillRect(0, 0, size, size);
      // a few soft blobs for non-uniform cloudiness
      for (let i = 0; i < 5; i++) {
        const cx = size * (0.3 + Math.random() * 0.4);
        const cy = size * (0.3 + Math.random() * 0.4);
        const r  = size * (0.12 + Math.random() * 0.16);
        const b  = g.createRadialGradient(cx, cy, 0, cx, cy, r);
        b.addColorStop(0, 'rgba(160,160,160,0.18)');
        b.addColorStop(1, 'rgba(160,160,160,0.0)');
        g.fillStyle = b; g.fillRect(0, 0, size, size);
      }
      const tex = new T.CanvasTexture(cv);
      tex.minFilter = T.LinearFilter; tex.magFilter = T.LinearFilter;
      tex.generateMipmaps = false;
      if ('colorSpace' in tex) tex.colorSpace = T.SRGBColorSpace;
      return tex;
    })();
    // Soft flame STAR for the muzzle flash — a hot round center with a few soft radial
    // spikes (additive 'lighter' compositing, uneven lengths). Reads as a muzzle FLASH
    // (rays), not a uniform orb; the spike tips & corners fade to full transparency so the
    // billboard never shows a square outline even at peak.
    const flashTex = (() => {
      const size = 64, c = size / 2;
      const cv = document.createElement('canvas'); cv.width = cv.height = size;
      const g  = cv.getContext('2d');
      // hot round center
      const core = g.createRadialGradient(c, c, 0, c, c, size * 0.5);
      core.addColorStop(0.00, 'rgba(255,255,255,1.00)');
      core.addColorStop(0.16, 'rgba(255,255,255,0.80)');
      core.addColorStop(0.42, 'rgba(255,255,255,0.20)');
      core.addColorStop(1.00, 'rgba(255,255,255,0.00)');
      g.fillStyle = core; g.fillRect(0, 0, size, size);
      // a few FAINT, UNEVEN soft rays (additive) — just enough to read as fire with a hint
      // of flame tongues, NOT a bold symmetric sparkle-star. The soft core dominates;
      // per-shot rotation + anisotropy give variety so it never looks like a fixed decal.
      g.globalCompositeOperation = 'lighter';
      const rayLen = [0.34, 0.20, 0.30, 0.18, 0.26]; // irregular lengths → organic flame
      const rayAng = [0.0, 1.45, 2.55, 3.75, 5.05];  // irregular angular spacing
      for (let i = 0; i < rayLen.length; i++) {
        const len = size * rayLen[i];
        const wid = size * 0.05;
        g.save(); g.translate(c, c); g.rotate(rayAng[i] + 0.35);
        const lg = g.createLinearGradient(0, 0, len, 0);
        lg.addColorStop(0.0, 'rgba(255,255,255,0.30)');
        lg.addColorStop(1.0, 'rgba(255,255,255,0.00)');
        g.fillStyle = lg;
        g.beginPath(); g.moveTo(0, -wid); g.lineTo(len, 0); g.lineTo(0, wid); g.closePath(); g.fill();
        g.restore();
      }
      const tex = new T.CanvasTexture(cv);
      tex.minFilter = T.LinearFilter; tex.magFilter = T.LinearFilter;
      tex.generateMipmaps = false;
      if ('colorSpace' in tex) tex.colorSpace = T.SRGBColorSpace;
      return tex;
    })();

    // ── Streak shader — velocity-aligned additive ribbon (sparks + tracer) ──────────
    // Each streak is a screen-facing quad spanning head→tail (two world points). The VS
    // builds the ribbon in VIEW space: it picks the head or tail end, then offsets it
    // perpendicular to the screen-space head→tail direction by a (tapering) half-width.
    // The FS paints a soft round-edged ribbon, bright at the head fading to the tail — so
    // a moving spark reads as a directional motion-blur streak (no bare GL_POINTS, no
    // square). `position` attribute carries the HEAD; aTail carries the TAIL.
    const STREAK_VS = `
      attribute vec3  aTail;
      attribute vec2  aCorner;   // x: -1..+1 across width ; y: 0=head, 1=tail
      attribute vec3  aColor;
      attribute float aAlpha;
      attribute float aWidth;    // world half-width at the head
      varying   vec3  vColor;
      varying   float vAlpha;
      varying   vec2  vUv;       // (across 0..1, along 0=head..1=tail)
      void main() {
        vec4 mvH = modelViewMatrix * vec4(position, 1.0);   // head
        vec4 mvT = modelViewMatrix * vec4(aTail,    1.0);   // tail
        vec4 mv  = mix(mvH, mvT, aCorner.y);                // pick the end
        vec2 d   = mvT.xy - mvH.xy;                          // screen-space streak dir
        float dl = length(d);
        vec2 dir = dl > 1e-4 ? d / dl : vec2(0.0, 1.0);
        vec2 perp = vec2(-dir.y, dir.x);
        float w = aWidth * mix(1.0, 0.35, aCorner.y);        // taper width head→tail
        mv.xy += perp * (aCorner.x * w);
        gl_Position = projectionMatrix * mv;
        vColor = aColor; vAlpha = aAlpha;
        vUv = vec2(aCorner.x * 0.5 + 0.5, aCorner.y);
      }
    `;
    const STREAK_FS = `
      uniform float uFade;
      uniform float uCool;     // 0 = hot original color ; →1 = cooled toward deep ember-red
      varying vec3  vColor;
      varying float vAlpha;
      varying vec2  vUv;
      void main() {
        float across = vUv.x * 2.0 - 1.0;
        float wprof  = exp(-across * across * 3.5);     // soft round cross-section (no hard edge)
        float lhead  = 1.0 - vUv.y;                     // 1 at head → 0 at tail
        float lprof  = lhead * lhead;                   // sharpen the bright head
        float a = vAlpha * uFade * wprof * (0.22 + 0.78 * lprof);
        vec3  c = vColor * (0.6 + 0.4 * lprof);
        // ember cooling: bias green/blue down so a dying spark shifts hot→orange→red (uCool 0 = tracer/unchanged)
        c = mix(c, c * vec3(1.0, 0.42, 0.14), uCool);
        gl_FragColor = vec4(c, a);
      }
    `;

    const SPARK_MAX = Math.max(C.MUZZLE_SPARK_COUNT, C.IMPACT_SPARK_COUNT);

    // A streak BURST: a Mesh of up to `maxStreaks` ribbons (4 verts / 6 indices each).
    // Per-streak CPU physics (px = head pos, vx = velocity) drive the head/tail buffers.
    function makeStreakBurst(maxStreaks) {
      const n      = maxStreaks;
      const head   = new Float32Array(n * 4 * 3);  // 'position' attr = streak head (per vert)
      const tail   = new Float32Array(n * 4 * 3);
      const corner = new Float32Array(n * 4 * 2);
      const col    = new Float32Array(n * 4 * 3);
      const al     = new Float32Array(n * 4);
      const wid    = new Float32Array(n * 4);
      const idx    = new (n * 4 > 65535 ? Uint32Array : Uint16Array)(n * 6);
      for (let i = 0; i < n; i++) {
        const v = i * 4;
        // corners: 0 head-left, 1 head-right, 2 tail-left, 3 tail-right
        corner[(v + 0) * 2] = -1; corner[(v + 0) * 2 + 1] = 0;
        corner[(v + 1) * 2] = +1; corner[(v + 1) * 2 + 1] = 0;
        corner[(v + 2) * 2] = -1; corner[(v + 2) * 2 + 1] = 1;
        corner[(v + 3) * 2] = +1; corner[(v + 3) * 2 + 1] = 1;
        const o = i * 6;
        idx[o + 0] = v + 0; idx[o + 1] = v + 1; idx[o + 2] = v + 2;
        idx[o + 3] = v + 2; idx[o + 4] = v + 1; idx[o + 5] = v + 3;
      }
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.BufferAttribute(head, 3));
      geo.setAttribute('aTail',    new T.BufferAttribute(tail, 3));
      geo.setAttribute('aCorner',  new T.BufferAttribute(corner, 2));
      geo.setAttribute('aColor',   new T.BufferAttribute(col, 3));
      geo.setAttribute('aAlpha',   new T.BufferAttribute(al, 1));
      geo.setAttribute('aWidth',   new T.BufferAttribute(wid, 1));
      geo.setIndex(new T.BufferAttribute(idx, 1));
      geo.setDrawRange(0, 0);
      const mat = new T.ShaderMaterial({
        uniforms: { uFade: { value: 1 }, uCool: { value: 0 } },
        vertexShader: STREAK_VS, fragmentShader: STREAK_FS,
        transparent: true, depthTest: true, depthWrite: false,
        blending: T.AdditiveBlending, side: T.DoubleSide,
      });
      const mesh = new T.Mesh(geo, mat);
      mesh.frustumCulled = false; mesh.visible = false;
      scene.add(mesh);
      return { geo, mat, mesh, head, tail, col, al, wid,
               px: new Float32Array(n * 3), vx: new Float32Array(n * 3),
               active: false, age: 0, life: 0, n: 0, drag: 0, grav: 0,
               streakTime: 0, minLen: 0, cool: 0, isTracer: false };
    }

    // Recompute every active streak's head(=current pos)/tail(=pos − velDir·len) verts.
    // len is bounded → framerate-independent streak length (no low-fps screen-long shards).
    function writeStreakVerts(e) {
      for (let i = 0; i < e.n; i++) {
        const i3 = i * 3;
        const hx = e.px[i3], hy = e.px[i3 + 1], hz = e.px[i3 + 2];
        const vx = e.vx[i3], vy = e.vx[i3 + 1], vz = e.vx[i3 + 2];
        const sp = Math.hypot(vx, vy, vz) || 1e-4;
        let len = sp * e.streakTime;
        if (len < e.minLen) len = e.minLen;
        if (len > C.SPARK_MAX_LEN) len = C.SPARK_MAX_LEN;
        const ux = vx / sp, uy = vy / sp, uz = vz / sp;
        const tx = hx - ux * len, ty = hy - uy * len, tz = hz - uz * len;
        const v4 = i * 4;
        for (let k = 0; k < 4; k++) {
          const o3 = (v4 + k) * 3;
          e.head[o3] = hx; e.head[o3 + 1] = hy; e.head[o3 + 2] = hz;
          e.tail[o3] = tx; e.tail[o3 + 1] = ty; e.tail[o3 + 2] = tz;
        }
      }
      e.geo.attributes.position.needsUpdate = true;
      e.geo.attributes.aTail.needsUpdate    = true;
    }

    // ── Sprite (core flash = additive, smoke = alpha) — auto camera-billboarded ──
    function makeSprite(tex, blending, depthTest) {
      const mat = new T.SpriteMaterial({
        map: tex, transparent: true, opacity: 0,
        depthTest: !!depthTest, depthWrite: false, blending,
      });
      const s = new T.Sprite(mat);
      s.visible = false; scene.add(s);
      return { s, mat, active: false, age: 0, life: 0,
               baseScale: 1, growth: 0, rotV: 0,
               vx: 0, vy: 0, vz: 0, alpha0: 1 };
    }

    // ── Pools ──
    const sparkPool  = [];
    const tracerPool = [];
    const corePool   = [];
    const smokePool  = [];
    for (let i = 0; i < C.SPARK_POOL;  i++) sparkPool.push(makeStreakBurst(SPARK_MAX));
    for (let i = 0; i < C.TRACER_POOL; i++) tracerPool.push(makeStreakBurst(1));
    for (let i = 0; i < C.CORE_POOL;   i++) corePool.push(makeSprite(glowTex,  T.AdditiveBlending, false));
    for (let i = 0; i < C.SMOKE_POOL;  i++) smokePool.push(makeSprite(smokeTex, T.NormalBlending,   true));

    // Dedicated muzzle sprites (NOT pooled): the flame STAR + a small hot CORE. Each shot
    // RE-TRIGGERS these in place (resets age) instead of spawning a new additive copy, so
    // rapid fire re-lights the same two sprites → bounded brightness, no white-out (criterion 1).
    const muzCore  = makeSprite(glowTex,  T.AdditiveBlending, false);
    const muzFlash = makeSprite(flashTex, T.AdditiveBlending, false);

    function freeOf(pool) {
      for (const e of pool) if (!e.active) return e;
      let o = pool[0];
      for (const e of pool) if (e.age > o.age) o = e; // recycle the one furthest along
      return o;
    }

    // ── Cone direction around axis (nx,ny,nz must be ~unit) ──
    function coneDir(nx, ny, nz, spread) {
      let ux, uy, uz;
      if (Math.abs(nx) <= Math.abs(ny) && Math.abs(nx) <= Math.abs(nz)) { ux = 0; uy = -nz; uz = ny; }
      else if (Math.abs(ny) <= Math.abs(nz)) { ux = nz; uy = 0; uz = -nx; }
      else { ux = -ny; uy = nx; uz = 0; }
      const ul = Math.hypot(ux, uy, uz) || 1; ux /= ul; uy /= ul; uz /= ul;
      const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
      const theta = Math.random() * Math.PI * 2;
      const r     = Math.random() * spread;
      let dx = nx + (ux * Math.cos(theta) + vx * Math.sin(theta)) * r;
      let dy = ny + (uy * Math.cos(theta) + vy * Math.sin(theta)) * r;
      let dz = nz + (uz * Math.cos(theta) + vz * Math.sin(theta)) * r;
      const dl = Math.hypot(dx, dy, dz) || 1;
      return [dx / dl, dy / dl, dz / dl];
    }

    function unit(v) {
      const x = v.x, y = v.y, z = v.z;
      const l = Math.hypot(x, y, z) || 1;
      return [x / l, y / l, z / l];
    }

    // ── Spawners ──
    // Spark burst as velocity-aligned streak ribbons (directionality + motion-blur life).
    function fillStreak(e, ox, oy, oz, nx, ny, nz, o) {
      e.active = true; e.age = 0; e.life = o.life; e.n = o.count;
      e.drag = o.drag; e.grav = o.grav; e.isTracer = false;
      e.streakTime = o.streakTime; e.minLen = o.minLen;
      e.cool = o.cool || 0;
      e.mat.uniforms.uCool.value = 0;
      e.mesh.visible = true;
      e.geo.setDrawRange(0, o.count * 6);
      for (let i = 0; i < o.count; i++) {
        const i3 = i * 3;
        e.px[i3] = ox; e.px[i3 + 1] = oy; e.px[i3 + 2] = oz;
        const d  = coneDir(nx, ny, nz, o.spread);
        const sp = o.smin + Math.random() * (o.smax - o.smin);
        e.vx[i3] = d[0] * sp; e.vx[i3 + 1] = d[1] * sp + (o.up || 0); e.vx[i3 + 2] = d[2] * sp;
        const c  = o.color(i);
        const a0 = 0.70 + Math.random() * 0.30;
        const wv = o.width * (0.7 + Math.random() * 0.6);
        const v4 = i * 4;
        for (let k = 0; k < 4; k++) {
          const vk = v4 + k;
          e.col[vk * 3] = c[0]; e.col[vk * 3 + 1] = c[1]; e.col[vk * 3 + 2] = c[2];
          e.al[vk] = a0; e.wid[vk] = wv;
        }
      }
      writeStreakVerts(e);
      e.geo.attributes.aColor.needsUpdate = true;
      e.geo.attributes.aAlpha.needsUpdate = true;
      e.geo.attributes.aWidth.needsUpdate = true;
      e.mat.uniforms.uFade.value = 1;
    }

    // Tracer = a single static streak from `from` (muzzle) to `to` (far aim point), no
    // physics — just a fast fade so it reads as a bullet beam then vanishes (no afterimage).
    function fillTracer(e, from, to) {
      e.active = true; e.age = 0; e.life = C.TRACER_LIFE; e.n = 1; e.isTracer = true;
      e.mesh.visible = true;
      e.geo.setDrawRange(0, 6);
      const c = C.TRACER_COLOR;
      for (let k = 0; k < 4; k++) {
        e.col[k * 3] = c[0]; e.col[k * 3 + 1] = c[1]; e.col[k * 3 + 2] = c[2];
        e.al[k] = 1.0; e.wid[k] = C.TRACER_WIDTH;
        const o3 = k * 3;
        e.head[o3] = from.x; e.head[o3 + 1] = from.y; e.head[o3 + 2] = from.z;
        e.tail[o3] = to.x;   e.tail[o3 + 1] = to.y;   e.tail[o3 + 2] = to.z;
      }
      e.geo.attributes.position.needsUpdate = true;
      e.geo.attributes.aTail.needsUpdate    = true;
      e.geo.attributes.aColor.needsUpdate   = true;
      e.geo.attributes.aAlpha.needsUpdate   = true;
      e.geo.attributes.aWidth.needsUpdate   = true;
      e.mat.uniforms.uFade.value = 1;
    }

    function spawnCore(ox, oy, oz, life, size, color) {
      const e = freeOf(corePool); if (!e) return;
      e.active = true; e.age = 0; e.life = life; e.baseScale = size;
      e.rotV = (Math.random() * 2 - 1) * 8;
      e.mat.rotation = Math.random() * Math.PI * 2;
      e.mat.color.setRGB(color[0], color[1], color[2]);
      e.mat.opacity = 1;
      e.s.position.set(ox, oy, oz);
      e.s.scale.setScalar(size * 0.6);
      e.s.visible = true;
    }

    // Re-trigger a dedicated muzzle sprite in place (no pooled allocation → no additive stack).
    // isFlash=true → broad anisotropic flame star ; false → small round hot core.
    function retriggerMuz(e, ox, oy, oz, color, baseScale, life, peakA, attack, isFlash) {
      e.active = true; e.age = 0; e.life = life;
      e.baseScale = baseScale; e.peakA = peakA; e.attack = attack; e.isFlash = isFlash;
      e.rotV = (Math.random() * 2 - 1) * (isFlash ? 5 : 9);
      e.mat.rotation = Math.random() * Math.PI * 2;
      e.mat.color.setRGB(color[0], color[1], color[2]);
      e.mat.opacity = 0;
      e.anx = isFlash ? 0.90 + Math.random() * 0.18 : 1;  // slight per-shot anisotropy → flame, not disk
      e.any = isFlash ? 1.02 + Math.random() * 0.26 : 1;
      e.s.position.set(ox, oy, oz);
      e.s.scale.set(baseScale, baseScale, 1);
      e.s.visible = true;
    }

    function spawnSmoke(ox, oy, oz, life, size, grow, vx, vy, vz, alpha) {
      const e = freeOf(smokePool); if (!e) return;
      e.active = true; e.age = 0; e.life = life;
      e.baseScale = size; e.growth = grow; e.alpha0 = alpha;
      e.vx = vx; e.vy = vy; e.vz = vz;
      e.mat.color.setRGB(0.55, 0.55, 0.55);
      e.mat.rotation = Math.random() * Math.PI * 2;
      e.mat.opacity = alpha;
      e.s.position.set(ox, oy, oz);
      e.s.scale.setScalar(size);
      e.s.visible = true;
    }

    // ── Updaters ──
    // Spark streaks: integrate physics (dt-based), then rebuild head/tail ribbons. The
    // streaks visibly fly OUTWARD and SPREAD over the lifetime (directionality), tail
    // length tracks current speed (motion-blur), and uFade collapses them to nothing.
    function updStreak(e, dt) {
      if (!e.active) return;
      e.age += dt;
      if (e.age >= e.life) { e.active = false; e.mesh.visible = false; return; }
      const drag = Math.exp(-e.drag * dt);
      for (let i = 0; i < e.n; i++) {
        const i3 = i * 3;
        e.px[i3]     += e.vx[i3]     * dt;
        e.px[i3 + 1] += e.vx[i3 + 1] * dt;
        e.px[i3 + 2] += e.vx[i3 + 2] * dt;
        e.vx[i3]     *= drag;
        e.vx[i3 + 1]  = e.vx[i3 + 1] * drag - e.grav * dt;
        e.vx[i3 + 2] *= drag;
      }
      writeStreakVerts(e);
      // Fade: stay bright through most of the flight (so the outward spread reads clearly),
      // then ease smoothly to zero at end-of-life — natural soft fade, no blink, no lingering
      // dots. The brighter mid-life floor also keeps the spread robustly above the luminance
      // gate at any framerate (dt-driven u, so identical wall-time fade at 0.5–60fps).
      const u = e.age / e.life;
      e.mat.uniforms.uFade.value = 1 - u * u;
      // ember cooling — only over the FINAL stretch of life (past the outward-spread window),
      // so the hot directional spread is untouched and just the dying tail shifts
      // hot→orange→red (a cooling spark, not a flat colour that blinks off).
      if (e.cool > 0) {
        const t  = u < 0.70 ? 0 : (u - 0.70) / 0.30;
        const sc = t * t * (3 - 2 * t);              // smoothstep ramp
        e.mat.uniforms.uCool.value = sc * e.cool;
      }
    }
    // Tracer: endpoints fixed; just a fast quadratic fade → bright beam then gone.
    function updTracer(e, dt) {
      if (!e.active) return;
      e.age += dt;
      const u = e.age / e.life;
      if (u >= 1) { e.active = false; e.mesh.visible = false; return; }
      e.mat.uniforms.uFade.value = (1 - u) * (1 - u);
    }
    function updCore(e, dt) {
      if (!e.active) return;
      e.age += dt;
      const u = e.age / e.life;
      if (u >= 1) { e.active = false; e.s.visible = false; e.mat.opacity = 0; return; }
      // quick pop then collapse: scale peaks at u=0.5
      e.s.scale.setScalar(e.baseScale * (0.55 + Math.sin(u * Math.PI) * 1.05));
      e.mat.opacity = 1 - u;
      e.mat.rotation += e.rotV * dt;
    }
    // Dedicated muzzle core/flash: fast-attack → soft-decay envelope so the flash brightens
    // in a couple of ms then eases out over its tail — never a one-frame on/off snap (criterion 1).
    function updMuzzle(e, dt) {
      if (!e.active) return;
      e.age += dt;
      const u = e.age / e.life;
      if (u >= 1) { e.active = false; e.s.visible = false; e.mat.opacity = 0; return; }
      const A = e.attack;
      let env;
      if (u < A) { const t = u / A;           env = t * t * (3 - 2 * t); }    // smoothstep rise to peak
      else       { const t = (u - A) / (1 - A); env = Math.pow(1 - t, 1.7); } // soft decay tail
      e.mat.opacity = e.peakA * env;
      e.mat.rotation += e.rotV * dt;
      if (e.isFlash) {
        const s = e.baseScale * (0.82 + env * 0.55);
        e.s.scale.set(s * e.anx, s * e.any, 1);     // anisotropic flame
      } else {
        const s = e.baseScale * (0.55 + env * 0.75);
        e.s.scale.set(s, s, 1);
      }
    }
    function updSmoke(e, dt) {
      if (!e.active) return;
      e.age += dt;
      const u = e.age / e.life;
      if (u >= 1) { e.active = false; e.s.visible = false; e.mat.opacity = 0; return; }
      e.s.position.x += e.vx * dt;
      e.s.position.y += e.vy * dt;
      e.s.position.z += e.vz * dt;
      e.s.scale.setScalar(e.baseScale + e.growth * u);
      e.mat.opacity = e.alpha0 * (1 - u);
    }

    return {
      spawnMuzzle(muzzlePos, dir) {
        const [nx, ny, nz] = unit(dir);
        const ox = muzzlePos.x, oy = muzzlePos.y, oz = muzzlePos.z;
        // flame STAR (broad, dim, anisotropic) + hot CORE (small, intense) — re-triggered in
        // place, so consecutive shots re-light the same sprites and never stack into a
        // white-out blob. Two distinct tones (orange flame + warm-white core) read as fire,
        // not a single over-saturated disc (criterion d).
        retriggerMuz(muzFlash, ox, oy, oz, C.MUZZLE_FLASH_COLOR, C.MUZZLE_FLASH_SIZE,
          C.MUZZLE_FLASH_LIFE, C.MUZZLE_FLASH_ALPHA, C.MUZZLE_FLASH_ATTACK, true);
        retriggerMuz(muzCore, ox, oy, oz, C.MUZZLE_CORE_COLOR, C.MUZZLE_CORE_SIZE,
          C.MUZZLE_CORE_LIFE, 1.0, C.MUZZLE_CORE_ATTACK, false);
        // forward spark cone — warm yellow core → hot white tip, rendered as streaks
        fillStreak(freeOf(sparkPool), ox, oy, oz, nx, ny, nz, {
          count: C.MUZZLE_SPARK_COUNT, life: C.MUZZLE_SPARK_LIFE,
          smin: C.MUZZLE_SPARK_SMIN, smax: C.MUZZLE_SPARK_SMAX,
          spread: C.MUZZLE_SPARK_SPREAD, width: C.MUZZLE_SPARK_WIDTH,
          drag: C.MUZZLE_SPARK_DRAG, grav: C.MUZZLE_SPARK_GRAV,
          streakTime: C.SPARK_STREAK_TIME, minLen: C.SPARK_MIN_LEN, cool: C.MUZZLE_SPARK_COOL,
          color: () => { const t = Math.random(); return [1.0, 0.78 + t * 0.22, t * 0.45]; },
        });
        // faint rising smoke (subtle — criterion d)
        spawnSmoke(ox, oy, oz, C.MUZZLE_SMOKE_LIFE, C.MUZZLE_SMOKE_SIZE, C.MUZZLE_SMOKE_GROW,
          nx * 0.25, C.MUZZLE_SMOKE_RISE, nz * 0.25, C.MUZZLE_SMOKE_ALPHA);
      },

      spawnImpact(point, normal) {
        const [nx, ny, nz] = unit(normal);
        const ox = point.x, oy = point.y, oz = point.z;
        spawnCore(ox, oy, oz, C.IMPACT_CORE_LIFE, C.IMPACT_CORE_SIZE, C.IMPACT_CORE_COLOR);
        // spark cone off the normal — fast outward streaks that fly out & cool over their life
        fillStreak(freeOf(sparkPool), ox, oy, oz, nx, ny, nz, {
          count: C.IMPACT_SPARK_COUNT, life: C.IMPACT_SPARK_LIFE,
          smin: C.IMPACT_SPARK_SMIN, smax: C.IMPACT_SPARK_SMAX,
          spread: C.IMPACT_SPARK_SPREAD, width: C.IMPACT_SPARK_WIDTH,
          drag: C.IMPACT_SPARK_DRAG, grav: C.IMPACT_SPARK_GRAV, up: 1.2,
          streakTime: C.SPARK_STREAK_TIME, minLen: C.SPARK_MIN_LEN, cool: C.IMPACT_SPARK_COOL,
          color: () => {
            const t = Math.random();
            return (Math.random() < 0.25)
              ? [1.0, 0.95, 0.7]                 // hot white spark
              : [1.0, 0.45 + t * 0.30, 0.06];    // orange ember
          },
        });
        spawnSmoke(ox, oy, oz, C.IMPACT_SMOKE_LIFE, C.IMPACT_SMOKE_SIZE, C.IMPACT_SMOKE_GROW,
          nx * C.IMPACT_SMOKE_DRIFT, C.IMPACT_SMOKE_RISE, nz * C.IMPACT_SMOKE_DRIFT, C.IMPACT_SMOKE_ALPHA);
      },

      spawnTracer(from, to) {
        fillTracer(freeOf(tracerPool), from, to);
      },

      update(dt) {
        updMuzzle(muzCore, dt);
        updMuzzle(muzFlash, dt);
        for (const e of sparkPool)  updStreak(e, dt);
        for (const e of tracerPool) updTracer(e, dt);
        for (const e of corePool)   updCore(e, dt);
        for (const e of smokePool)  updSmoke(e, dt);
      },

      setSize() { /* streak widths are world-space; nothing to rescale on resize */ },
    };
  }

  // ──────────────────────────────────────────────────────────────────────────────
  // Private — bloom pipeline builder
  // ──────────────────────────────────────────────────────────────────────────────
  _buildBloom() {
    const T        = this._T;
    const renderer = this._renderer;

    if (!VFX_CFG.DBG_BLOOM) {
      return {
        render(scene, camera) { renderer.setRenderTarget(null); renderer.render(scene, camera); },
        setSize() {},
      };
    }

    const W = window.innerWidth;
    const H = window.innerHeight;
    const bW = W >> 1;
    const bH = H >> 1;

    const sceneRT   = new T.WebGLRenderTarget(W,  H,  { type: T.HalfFloatType, depthBuffer: true,  stencilBuffer: false });
    const extractRT = new T.WebGLRenderTarget(bW, bH, { depthBuffer: false });
    const blurRTA   = new T.WebGLRenderTarget(bW, bH, { depthBuffer: false });
    const blurRTB   = new T.WebGLRenderTarget(bW, bH, { depthBuffer: false });

    const orthoCamera = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const orthoScene  = new T.Scene();
    const quad        = new T.Mesh(new T.PlaneGeometry(2, 2), null);
    quad.frustumCulled = false;
    orthoScene.add(quad);

    const VS = `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = vec4(position, 1.0); }
    `;

    const threshMat = new T.ShaderMaterial({
      depthTest: false, depthWrite: false,
      uniforms: { tDiffuse: { value: null }, thresh: { value: VFX_CFG.BLOOM_THRESHOLD } },
      vertexShader: VS,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        uniform float     thresh;
        varying vec2      vUv;
        void main() {
          vec4  c   = texture2D(tDiffuse, vUv);
          float lum = dot(c.rgb, vec3(0.299, 0.587, 0.114));
          float w   = smoothstep(thresh, thresh + 0.05, lum);
          gl_FragColor = vec4(c.rgb * w, 1.0);
        }
      `,
    });

    const hBlurMat = new T.ShaderMaterial({
      depthTest: false, depthWrite: false,
      uniforms: { tDiffuse: { value: null }, res: { value: new T.Vector2(bW, bH) } },
      vertexShader: VS,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        uniform vec2      res;
        varying vec2      vUv;
        void main() {
          float h = 1.5 / res.x;
          gl_FragColor =
            texture2D(tDiffuse, vUv + vec2(-3.0*h, 0.0)) * 0.064 +
            texture2D(tDiffuse, vUv + vec2(-2.0*h, 0.0)) * 0.122 +
            texture2D(tDiffuse, vUv + vec2(-1.0*h, 0.0)) * 0.174 +
            texture2D(tDiffuse, vUv)                      * 0.280 +
            texture2D(tDiffuse, vUv + vec2( 1.0*h, 0.0)) * 0.174 +
            texture2D(tDiffuse, vUv + vec2( 2.0*h, 0.0)) * 0.122 +
            texture2D(tDiffuse, vUv + vec2( 3.0*h, 0.0)) * 0.064;
        }
      `,
    });

    const vBlurMat = new T.ShaderMaterial({
      depthTest: false, depthWrite: false,
      uniforms: { tDiffuse: { value: null }, res: { value: new T.Vector2(bW, bH) } },
      vertexShader: VS,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        uniform vec2      res;
        varying vec2      vUv;
        void main() {
          float v = 1.5 / res.y;
          gl_FragColor =
            texture2D(tDiffuse, vUv + vec2(0.0, -3.0*v)) * 0.064 +
            texture2D(tDiffuse, vUv + vec2(0.0, -2.0*v)) * 0.122 +
            texture2D(tDiffuse, vUv + vec2(0.0, -1.0*v)) * 0.174 +
            texture2D(tDiffuse, vUv)                      * 0.280 +
            texture2D(tDiffuse, vUv + vec2(0.0,  1.0*v)) * 0.174 +
            texture2D(tDiffuse, vUv + vec2(0.0,  2.0*v)) * 0.122 +
            texture2D(tDiffuse, vUv + vec2(0.0,  3.0*v)) * 0.064;
        }
      `,
    });

    const compMat = new T.ShaderMaterial({
      depthTest: false, depthWrite: false,
      uniforms: { tScene: { value: null }, tBloom: { value: null }, strength: { value: VFX_CFG.BLOOM_STRENGTH } },
      vertexShader: VS,
      fragmentShader: `
        uniform sampler2D tScene;
        uniform sampler2D tBloom;
        uniform float     strength;
        varying vec2      vUv;
        void main() {
          vec4 base = texture2D(tScene, vUv);
          vec4 glow = texture2D(tBloom, vUv) * strength;
          gl_FragColor = vec4(base.rgb + glow.rgb, base.a);
        }
      `,
    });

    function pass(mat, target) {
      quad.material = mat;
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(orthoScene, orthoCamera);
    }

    return {
      render(scene, camera) {
        renderer.setRenderTarget(sceneRT);
        renderer.clear();
        renderer.render(scene, camera);

        threshMat.uniforms.tDiffuse.value = sceneRT.texture;
        pass(threshMat, extractRT);

        hBlurMat.uniforms.tDiffuse.value = extractRT.texture;
        pass(hBlurMat, blurRTA);

        vBlurMat.uniforms.tDiffuse.value = blurRTA.texture;
        pass(vBlurMat, blurRTB);

        hBlurMat.uniforms.tDiffuse.value = blurRTB.texture;
        pass(hBlurMat, blurRTA);

        vBlurMat.uniforms.tDiffuse.value = blurRTA.texture;
        pass(vBlurMat, blurRTB);

        compMat.uniforms.tScene.value = sceneRT.texture;
        compMat.uniforms.tBloom.value = blurRTB.texture;
        renderer.setRenderTarget(null);
        quad.material = compMat;
        renderer.render(orthoScene, orthoCamera);
      },

      setSize(w, h) {
        sceneRT.setSize(w, h);
        const bw = w >> 1, bh = h >> 1;
        extractRT.setSize(bw, bh);
        blurRTA.setSize(bw, bh);
        blurRTB.setSize(bw, bh);
        hBlurMat.uniforms.res.value.set(bw, bh);
        vBlurMat.uniforms.res.value.set(bw, bh);
      },
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// INTEGRATION GUIDE — index.html wiring (front-end owner)
// ═══════════════════════════════════════════════════════════════════════════════
//
// vfxSys is already constructed:
//   const vfxSys = new VFXSystem({ THREE, scene, renderer, camera });
//
// REMOVE from index.html (now owned by vfx.js):
//   • muzzleFlash PlaneGeometry mesh + its opacity toggles (the "square" plane)
//   • class VFXParticleEffect + the `const vfx = (()=>{...})()` pool + VFX_CFG particle keys
//   • inline `vfx.spawnMuzzleFlash(...)`, `vfx.spawnHit(...)`, `vfx.update(dt)`
//
// ADD a muzzleTip child of gunGroup (local = old muzzle pos), so the flash sticks to
// the recoiling barrel:
//   const muzzleTip = new THREE.Object3D(); muzzleTip.position.set(0, 0.022, -0.29);
//   gunGroup.add(muzzleTip);
//   const _muzzleWP = new THREE.Vector3();
//   const _shotDir  = new THREE.Vector3();
//
// FIRING — mousedown sets a flag only; the loop consumes it AFTER weapon motion so the
// muzzle world-pos reflects this frame's recoil (0-frame desync):
//   // mousedown: shotIntent = true;  (input path unchanged)
//   // in loop, AFTER applyWeaponMotion + gunGroup.updateMatrixWorld(true):
//   if (shotIntent) {
//     shotIntent = false;
//     const cp = Math.cos(pitch);
//     _shotDir.set(-Math.sin(yaw)*cp, Math.sin(pitch), -Math.cos(yaw)*cp);
//     muzzleTip.getWorldPosition(_muzzleWP);
//     vfxSys.spawnMuzzle(_muzzleWP, _shotDir);     // includes the PointLight burst
//     // bullet tracer: muzzle → far point along the shot dir (hitscan beam, fades fast).
//     // Because the muzzle is offset below-right of the eye, the beam converges from the
//     // lower-right toward the crosshair → a readable streak (not a foreshortened dot).
//     _tracerTo.copy(_shotDir).multiplyScalar(VFX_CFG.TRACER_LEN).add(_muzzleWP);
//     vfxSys.spawnTracer(_muzzleWP, _tracerTo);
//     Motion.triggerRecoil(mState);
//   }
//
// HIT-CONFIRM (no wall raycast in this game — body hits use −shotDir as the normal):
//   // killerId === myId:  impact at opponent torso (oppCurrent + y≈0.9)
//   const _imp = new THREE.Vector3(oppCurrent.x, oppCurrent.y + 0.9, oppCurrent.z);
//   const _nrm = _shotDir.clone().multiplyScalar(-1);   // reverse shot dir
//   vfxSys.spawnImpact(_imp, _nrm);
//
// PER-FRAME (loop tail, in this order):
//   vfxSys.setMotionShake(frame.motionState.recoilKick, frame.motionState.landingImpact);
//   vfxSys.update(dt);
//   vfxSys.renderWithBloom(scene, camera, dt);
//
// RESIZE:  vfxSys.setSize(cw, ch);
//
// Signature confirmation (per front-end's questions):
//   (a) spawnMuzzle(muzzlePos:Vector3 world, dir:Vector3 world shot-dir) — YES.
//   (b) spawnImpact(point:Vector3, normal:Vector3). Body hits: pass −dir as normal — YES.
//   (c) update(dt) on the SAME vfxSys instance replaces inline vfx.update(dt) — YES.
//   (d) Motion-shake hook: vfxSys.setMotionShake(recoilKick, landingImpact), called each
//       frame before renderWithBloom. (No onShoot needed — spawnMuzzle fires the light.)
// ═══════════════════════════════════════════════════════════════════════════════
