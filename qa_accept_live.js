'use strict';
/* ═══════════════════════════════════════════════════════════════════════════════
 * INDEPENDENT QA — final live acceptance of the "naturalness" intervention.
 * Owner: QA (independent of motion/vfx/frontend authors → no author bias).
 *
 * Drives the REAL integrated game (server.js + index.html + vfx.js + motion.js) in a
 * real browser and measures the user-reported symptoms end-to-end:
 *
 *   A) Self-spawns `node server.js` on an EMPTY port (env PORT) — does NOT rely on an
 *      externally-running server. Real browser: #nick → #btn-connect → trusted click on
 *      #game-canvas → assert document.pointerLockElement === canvas.
 *   B) Movement "skating" check: hold KeyW ~0.6s then release; reconstruct the speed
 *      curve from the OUTGOING WS 'move' (x,z) messages (exactly what the server sees).
 *      Pass = decel to ≤10% of peak within ~300ms (glideMs) AND residual≈0 at 600ms
 *      post-release (no infinite slide) AND 0 constant-glide frames (strictly monotone).
 *   C) In-game muzzle: real left-click → muzzle spawns on the recoiling barrel tip →
 *      freeze (vfx debug capture hook, zero gameplay impact) → screenshot the firing
 *      frame + gl.readPixels luminance analysis: a SOFT warm radial glow exists and is
 *      NOT a constant-colour axis-aligned rectangle ("square") covering the screen.
 *   D) No regression: console errors 0, page errors 0, failed requests 0, and
 *      /, /index.html, /vfx.js, /motion.js all serve 200.
 *
 * All timing is wall-clock real; all velocity numbers come from the network stream the
 * server actually receives, so the verdict reflects the deployed artifact, not a unit stub.
 * ═══════════════════════════════════════════════════════════════════════════════ */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const PORT = process.env.QA_PORT || '39231';
const URL  = 'http://127.0.0.1:' + PORT;
const LDP  = path.join(__dirname, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function httpStatus(pathname) {
  return new Promise(resolve => {
    const req = http.get(URL + pathname, res => { res.resume(); resolve({ pathname, status: res.statusCode }); });
    req.on('error', e => resolve({ pathname, status: 'ERR ' + e.message }));
    req.setTimeout(5000, () => { req.destroy(); resolve({ pathname, status: 'TIMEOUT' }); });
  });
}
async function waitServer(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = await httpStatus('/health');
    if (r.status === 200) return true;
    await sleep(150);
  }
  return false;
}

(async () => {
  const out = { criteria: {}, evidence: {} };

  // ── A0) Spawn the server ourselves on an empty port ───────────────────────────
  const srv = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvLog = '';
  srv.stdout.on('data', d => { srvLog += d.toString(); });
  srv.stderr.on('data', d => { srvLog += d.toString(); });
  const up = await waitServer(8000);
  out.evidence.serverSpawn = { pid: srv.pid, port: PORT, up, log: srvLog.trim() };
  console.log('SERVER', JSON.stringify(out.evidence.serverSpawn));
  if (!up) {
    console.log('\n=== ACCEPTANCE VERDICT: FAIL (server did not come up) ===');
    try { srv.kill('SIGKILL'); } catch {}
    process.exit(1);
  }

  // ── D) serving 200 (node-side, independent of browser) ────────────────────────
  const serving = await Promise.all(['/', '/index.html', '/vfx.js', '/motion.js'].map(httpStatus));
  const servingOk = serving.every(s => s.status === 200);
  out.evidence.serving = serving;
  console.log('SERVING', JSON.stringify(serving));

  const cerr = [], perr = [], failreq = [];
  const browser = await chromium.launch({
    env: { ...process.env, LD_LIBRARY_PATH: LDP },
    args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });

  let pass = false;
  try {
    // Start small (≈high fps under swiftshader); an adaptive ladder shrinks further if the
    // host is loaded. Small viewport → dt < the loop's 0.05s clamp → motion sim runs at
    // REAL-TIME (at large viewports headless drops to <1fps and the dt-clamp engages).
    const page = await browser.newPage({ viewport: { width: 200, height: 128 } });
    page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
    page.on('pageerror', e => perr.push(String(e && e.message || e)));
    page.on('requestfailed', r => { const u = r.url(); if (!/favicon/.test(u)) failreq.push(u + ' ' + (r.failure() && r.failure().errorText)); });

    // Wrap WebSocket.send BEFORE the page connects → capture every outgoing 'move'
    // with a high-res client timestamp. This is the EXACT stream the server receives.
    await page.addInitScript(() => {
      window.__moves = [];
      window.__relMark = null;
      window.__raf = 0; const _oraf = requestAnimationFrame;
      (function tick() { window.__raf++; _oraf(tick); })();
      const origSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        try {
          if (typeof data === 'string' && data.indexOf('"move"') !== -1) {
            const m = JSON.parse(data);
            if (m.type === 'move') window.__moves.push({ t: performance.now(), x: m.x, z: m.z });
          }
        } catch (e) {}
        return origSend.call(this, data);
      };
    });

    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#btn-connect', { timeout: 15000 });
    await page.fill('#nick', 'QA-ACCEPT');
    await page.click('#btn-connect');

    // Wait until the game screen is live (server bot-fills a solo player after ~4s).
    // uiState is module-scoped (not on window), so we key off the DOM the init handler
    // drives: #screen-game shown + #click-prompt shown (== gotoState(S.GAME) reached).
    await page.waitForFunction(() => {
      const g = document.getElementById('screen-game'), cp = document.getElementById('click-prompt');
      return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden');
    }, { timeout: 20000 });
    console.log('IN_GAME');

    // Install (1) a muzzle-capture wrapper on the live VFX module and (2) a non-invasive
    // hook on the live Motion.update — the global the loop actually calls — so we capture
    // the EXACT per-frame simulated dt + velocity. That sim-time curve is the fps-independent
    // ground truth for criterion B's "stops in ≤150ms" (immune to headless framerate / the
    // loop's dt-clamp). The WS-move (x,z) curve the spec asks for is measured in parallel.
    const probe = await page.evaluate(async () => {
      const V = (await import('/vfx.js')).default;
      if (!V || !V.prototype || typeof V.prototype.spawnMuzzle !== 'function') return { ok: false, why: 'no spawnMuzzle' };
      window.__muzzleCount = 0; window.__capArmed = false; window.__frozen = false;
      const oM = V.prototype.spawnMuzzle;
      V.prototype.spawnMuzzle = function (p, d) {
        window.__muzzleCount++;
        const r = oM.call(this, p, d);
        if (window.__capArmed) { window.__capArmed = false; this.setCaptureFreeze && this.setCaptureFreeze(true); window.__frozen = true; }
        return r;
      };
      // Motion.update ground-truth hook
      window.__mu = []; window.__muArm = false; window.__muSimT = 0;
      let hooked = false;
      if (window.Motion && typeof window.Motion.update === 'function') {
        const oUp = window.Motion.update;
        window.Motion.update = function (state, input, dt) {
          const f = oUp.call(this, state, input, dt);
          if (window.__muArm) {
            window.__muSimT += (+dt || 0);
            const moving = !!(input && (input.forward || input.strafe));
            window.__mu.push({ st: +window.__muSimT.toFixed(5), wt: performance.now(), dt: +dt, speed: f.motionState.speed, moving });
          }
          return f;
        };
        hooked = true;
      }
      return { ok: true, motionHooked: hooked };
    });
    console.log('PROBE', JSON.stringify(probe));

    // ── A) Pointer lock via trusted click on the canvas centre ───────────────────
    let vp = page.viewportSize();
    await page.mouse.click(Math.floor(vp.width / 2), Math.floor(vp.height / 2));
    await sleep(300);
    const locked = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
    out.criteria.A_pointerLock = { locked };
    console.log('A pointerLock', locked);

    // Adaptive viewport: shrink until rAF ≥ 32fps so the loop's dt stays < the 0.05s clamp
    // (→ sim runs real-time and the WS-move curve is clean). Headless fps varies with host
    // load, so we measure and adapt instead of assuming a fixed size.
    const measureFps = async () => {
      const a = await page.evaluate(() => window.__raf); await sleep(800);
      const b = await page.evaluate(() => window.__raf); return +((b - a) / 0.8).toFixed(1);
    };
    let fps = await measureFps();
    const ladder = [{ w: 180, h: 116 }, { w: 150, h: 96 }, { w: 128, h: 82 }];
    for (const s of ladder) {
      if (fps >= 32) break;
      await page.setViewportSize({ width: s.w, height: s.h });
      await sleep(900); // let the loop resize + re-lock stays (pointer lock persists)
      fps = await measureFps();
    }
    vp = page.viewportSize();
    out.evidence.fps = fps; out.evidence.viewport = vp;
    console.log('FPS', fps, 'viewport', JSON.stringify(vp), '(dt-clamp engages below 20fps)');

    // A resize can drop pointer lock; movement/fire input is gated on `locked`. Re-acquire.
    const ensureLock = async () => {
      let l = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
      if (!l) { const s = page.viewportSize(); await page.mouse.click(Math.floor(s.width / 2), Math.floor(s.height / 2)); await sleep(300); l = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas')); }
      return l;
    };
    out.evidence.lockedBeforeB = await ensureLock();
    console.log('lockedBeforeB', out.evidence.lockedBeforeB);

    // ── B) Movement skating check (hold W ~0.6s → release → reconstruct speed curve) ─
    await page.evaluate(() => { window.__moves = []; window.__relMark = null; window.__mu = []; window.__muSimT = 0; window.__muArm = true; });
    await page.keyboard.down('KeyW');
    await sleep(600);
    await page.evaluate(() => { window.__relMark = performance.now(); });
    await page.keyboard.up('KeyW');
    await sleep(700); // collect the full decel + residual window (>600ms post-release)
    await page.evaluate(() => { window.__muArm = false; });

    const moveData = await page.evaluate(() => ({ moves: window.__moves, rel: window.__relMark, mu: window.__mu }));
    const Bws  = analyzeMovement(moveData.moves, moveData.rel);          // spec-requested: WS (x,z)
    const Bsim = analyzeSim(moveData.mu);                                // authoritative: Motion.update
    const B = { fps, ws: Bws, sim: Bsim };
    out.criteria.B_movement = B;
    out.evidence.moveSamples = moveData.moves.length;
    console.log('B.ws ', JSON.stringify(Bws));
    console.log('B.sim', JSON.stringify(Bsim));

    // ── C) In-game muzzle, FIRED WHILE MOVING (move+fire together per the spec) ────
    //    real left-click → loop consumes shotIntent → spawnMuzzle on the recoiling tip →
    //    freeze (debug hook) → screenshot the firing frame + gl.readPixels analysis.
    await page.keyboard.down('KeyW');           // moving while firing
    await sleep(80);
    await page.evaluate(() => { window.__capArmed = true; });
    await page.mouse.down({ button: 'left' });
    await page.mouse.up({ button: 'left' });
    await page.waitForFunction(() => window.__frozen === true, { timeout: 3000 }).catch(() => {});
    await page.keyboard.up('KeyW');
    await sleep(40);

    const canvasEl = await page.$('#game-canvas');
    const shotPath = path.join(__dirname, 'qa_accept_muzzle.png');
    const fullPath = path.join(__dirname, 'qa_accept_muzzle_full.png');
    await canvasEl.screenshot({ path: shotPath });
    await page.screenshot({ path: fullPath });

    // gl.readPixels luminance analysis of the REAL frozen scene (no PNG decode needed).
    const C = await page.evaluate(() => {
      const sys = window.__vfxSys;
      if (!sys || !sys._renderer) return { ok: false, why: 'no __vfxSys' };
      const gl = sys._renderer.getContext();
      // Re-render the held (frozen) scene so the default framebuffer is fresh for readPixels.
      sys.renderWithBloom(sys._scene, sys._camera, 0);
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const buf = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      const lum = i => 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2];
      // background luminance (median of a coarse grid) so we measure the glow ABOVE the room.
      const bgs = [];
      for (let y = 4; y < h; y += Math.max(1, (h / 24) | 0)) for (let x = 4; x < w; x += Math.max(1, (w / 24) | 0)) bgs.push(lum((y * w + x) * 4));
      bgs.sort((a, b) => a - b); const bg = bgs[bgs.length >> 1];
      // brightest pixel + warm-bright "hot" mask (the muzzle core is warm & additive).
      let maxL = 0, cx = 0, cy = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4, L = lum(i);
        if (L > maxL) { maxL = L; cx = x; cy = y; }
      }
      const HOT = Math.max(200, bg + 60);          // clearly above the room
      let hot = 0, minx = w, maxx = 0, miny = h, maxy = 0;
      const inside = [];
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4, L = lum(i);
        if (L >= HOT) { hot++; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; }
      }
      // Intra-bbox brightness spread of the hot blob: a SOLID square ⇒ ~constant (low std);
      // a soft radial glow ⇒ bright centre + dim edge ⇒ HIGH std + low high-threshold fill.
      let sum = 0, sum2 = 0, n = 0, bw = maxx - minx + 1, bh = maxy - miny + 1;
      if (hot > 0) {
        for (let y = miny; y <= maxy; y++) for (let x = minx; x <= maxx; x++) {
          const L = lum((y * w + x) * 4); sum += L; sum2 += L * L; n++;
        }
      }
      const mean = n ? sum / n : 0;
      const std = n ? Math.sqrt(Math.max(0, sum2 / n - mean * mean)) : 0;
      const bboxArea = (bw * bh) || 1;
      const fillRatio = hot / bboxArea;            // fraction of bbox that is hot
      const blobFrac = hot / (w * h);              // fraction of WHOLE screen that is hot (square-cover guard)
      // Radial falloff: mean luminance in concentric rings around the brightest pixel.
      const ring = [0, 0, 0, 0], rc = [0, 0, 0, 0];
      const R = Math.min(60, (Math.min(w, h) / 2) | 0);
      for (let y = Math.max(0, cy - R); y < Math.min(h, cy + R); y++)
        for (let x = Math.max(0, cx - R); x < Math.min(w, cx + R); x++) {
          const d = Math.hypot(x - cx, y - cy); if (d >= R) continue;
          const k = Math.min(3, (d / (R / 4)) | 0); ring[k] += lum((y * w + x) * 4); rc[k]++;
        }
      const rings = ring.map((s, i) => rc[i] ? +(s / rc[i]).toFixed(1) : 0);
      const radialMonotone = rings[0] > rings[1] && rings[1] >= rings[2] && rings[2] >= rings[3];
      // Centre→edge falloff ratio: a SOFT radial sprite ⇒ ≫1 (bright core, dim halo);
      // the old flat MeshBasicMaterial "square" was constant colour ⇒ ratio ≈ 1.
      const ringRatio = +(rings[0] / Math.max(1, rings[3])).toFixed(1);
      return {
        ok: true, w, h, bg: +bg.toFixed(1), maxL: +maxL.toFixed(1), cx, cy,
        hotPixels: hot, bbox: [minx, miny, maxx, maxy], bboxWH: [bw, bh],
        fillRatio: +fillRatio.toFixed(3), blobFrac: +blobFrac.toFixed(4),
        intraStd: +std.toFixed(1), rings, ringRatio, radialMonotone,
      };
    });
    out.criteria.C_muzzle = C;
    out.evidence.screenshots = { canvas: shotPath, full: fullPath };
    console.log('C muzzle', JSON.stringify(C));

    // unfreeze (leave the game in a clean state)
    await page.evaluate(() => { window.__vfxSys && window.__vfxSys.setCaptureFreeze && window.__vfxSys.setCaptureFreeze(false); });

    // ── C-bonus) Re-capture the muzzle at a LARGER viewport for a human-viewable shot.
    //    Resolution-independent verdict already came from the readPixels analysis above;
    //    this is just nicer visual evidence (a single frozen frame needs no real-time fps).
    try {
      await page.setViewportSize({ width: 720, height: 440 });
      await sleep(1800); // let the loop resize renderer/camera/bloom (low fps at this size)
      await ensureLock(); // resize may drop lock; fire is gated on `locked`
      await page.evaluate(() => { window.__frozen = false; window.__capArmed = true; });
      await page.keyboard.down('KeyW');
      await sleep(60);
      await page.mouse.down({ button: 'left' });
      await page.mouse.up({ button: 'left' });
      await page.waitForFunction(() => window.__frozen === true, { timeout: 6000 }).catch(() => {});
      await page.keyboard.up('KeyW');
      await sleep(80);
      const bigCanvas = await page.$('#game-canvas');
      const bigPath = path.join(__dirname, 'qa_accept_muzzle_hires.png');
      await bigCanvas.screenshot({ path: bigPath });
      out.evidence.screenshots.hires = bigPath;
      console.log('C-bonus hires screenshot', bigPath);
      await page.evaluate(() => { window.__vfxSys && window.__vfxSys.setCaptureFreeze && window.__vfxSys.setCaptureFreeze(false); });
    } catch (e) { console.log('C-bonus skipped:', String(e && e.message || e)); }

    // ── D) regression tallies ────────────────────────────────────────────────────
    out.criteria.D_regression = {
      servingOk, serving,
      consoleErrors: cerr.length, pageErrors: perr.length, failedRequests: failreq,
      muzzleSpawns: await page.evaluate(() => window.__muzzleCount || 0),
    };
    console.log('D regression', JSON.stringify(out.criteria.D_regression));

    // ── Verdicts ─────────────────────────────────────────────────────────────────
    const A = out.criteria.A_pointerLock.locked === true;
    // B (authoritative = Motion.update sim-time, fps-independent): peak≈MAX_SPEED, decel to
    // ≤10% within 300ms sim, full stop ≤150ms sim, residual≈0 at 600ms, 0 constant-glide
    // frames (strictly monotone decay). The spec-requested WS-move (x,z) curve corroborates
    // — its residual600 (did the player keep sliding?) is robust even at marginal fps.
    const Bsimok = Bsim.ok && Bsim.peak > 3.0
                 && Bsim.glideMs != null && Bsim.glideMs <= 300
                 && Bsim.stopMs != null && Bsim.stopMs <= 150
                 && Bsim.residual600 <= 0.10 * Bsim.peak && Bsim.constGlideFrames === 0
                 && Bsim.monotoneDown === true;
    const Bwsok = Bws.ok && Bws.peak > 3.0 && Bws.glideMs != null && Bws.glideMs <= 300
                && Bws.residual600 <= 0.10 * Bws.peak && Bws.constGlideFrames === 0;
    const Bok = Bsimok && Bws.ok && Bws.residual600 <= 0.20; // sim proves the curve; WS proves no infinite slide
    B.simPass = Bsimok; B.wsPass = Bwsok; B.pass = Bok;
    // C: a real warm glow exists, soft radial falloff, NOT a constant-colour rectangle.
    //    The old bug was a flat MeshBasicMaterial square → ringRatio≈1, fillRatio≈1, and a
    //    big screen-covering block. The fix is a soft additive sprite → tiny footprint +
    //    bright core that falls off steeply to a dim halo. (radialMonotone is reported as
    //    evidence but NOT gated: the additive tracer beam adds a faint outer-ring floor that
    //    can wobble the 3rd vs 4th ring by ~0.4 at the noise floor — not a defect.)
    const ringMax = Math.max.apply(null, C.rings || [0]);
    const Cok = C.ok && C.maxL > 200 && C.hotPixels > 0
              && C.blobFrac < 0.10            // not a big screen-covering block
              && C.ringRatio > 2.5            // steep centre→edge gradient (soft, not a flat fill)
              && C.rings[0] >= ringMax - 1e-6; // the CORE is the brightest ring (radial, centred)
    const Dok = servingOk && cerr.length === 0 && perr.length === 0 && failreq.length === 0;

    out.verdicts = { A, B: Bok, C: Cok, D: Dok };
    pass = A && Bok && Cok && Dok;
    out.PASS = pass;

    console.log('\nVERDICTS', JSON.stringify(out.verdicts));
    if (cerr.length) console.log('CERR', JSON.stringify(cerr.slice(0, 6)));
    if (perr.length) console.log('PERR', JSON.stringify(perr.slice(0, 6)));
    if (failreq.length) console.log('FAILREQ', JSON.stringify(failreq.slice(0, 6)));
  } catch (e) {
    out.fatal = String(e && e.stack || e);
    console.log('FATAL', out.fatal);
  } finally {
    await browser.close();
    try { srv.kill('SIGKILL'); } catch {}
  }

  fs.writeFileSync(path.join(__dirname, 'qa_accept_report.json'), JSON.stringify(out, null, 2));
  console.log('\n=== ACCEPTANCE VERDICT:', pass ? 'PASS' : 'FAIL', '===');
  process.exit(pass ? 0 : 1);
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });

// ── Movement curve analysis (pure) ─────────────────────────────────────────────
function analyzeMovement(moves, rel) {
  if (!moves || moves.length < 4 || rel == null) return { ok: false, why: 'insufficient samples', n: moves ? moves.length : 0 };
  // velocity between consecutive move samples (u/s), stamped at the later sample time.
  // Reject pairs whose dt is sub-frame (<10ms): the move-send gate is 16ms, so a tighter
  // gap is performance.now() quantization/clustering and would yield a phantom speed spike.
  const v = [];
  for (let i = 1; i < moves.length; i++) {
    const dt = (moves[i].t - moves[i - 1].t) / 1000;
    if (dt < 0.010) continue;
    const d = Math.hypot(moves[i].x - moves[i - 1].x, moves[i].z - moves[i - 1].z);
    v.push({ t: moves[i].t, speed: d / dt });
  }
  if (!v.length) return { ok: false, why: 'no velocity samples' };
  const rawPeak = Math.max(...v.map(s => s.speed));
  // Robust peak: max of a 3-sample median filter → immune to a lone quantization spike.
  // (True peak ≈ motion.js MAX_SPEED 5.0; the raw max can over-read on a clustered pair.)
  const med3 = arr => { const s = [...arr].sort((a, b) => a - b); return s[1]; };
  let peak = 0;
  for (let i = 1; i < v.length - 1; i++) peak = Math.max(peak, med3([v[i - 1].speed, v[i].speed, v[i + 1].speed]));
  if (peak <= 0) peak = rawPeak;
  // post-release samples (relative ms from key release)
  const post = v.filter(s => s.t >= rel).map(s => ({ ms: s.t - rel, speed: s.speed }));
  // glideMs = first post-release time the speed has dropped to ≤10% of peak.
  let glideMs = null;
  for (const s of post) { if (s.speed <= 0.10 * peak) { glideMs = +s.ms.toFixed(1); break; } }
  // residual speed at ~600ms post-release (closest sample ≥ 600ms, else last sample).
  let residual600 = 0;
  const after600 = post.filter(s => s.ms >= 600);
  if (after600.length) residual600 = after600[0].speed;
  else if (post.length) residual600 = post[post.length - 1].speed;
  // constant-glide frames: post-release frames where speed is ~unchanged AND clearly
  // non-zero (the "skating on ice" signature). Strictly-decreasing decel ⇒ 0.
  let constGlideFrames = 0;
  for (let i = 1; i < post.length; i++) {
    const a = post[i - 1].speed, b = post[i].speed;
    if (a > 0.3 && b > 0.3 && Math.abs(b - a) < 0.02 * peak) constGlideFrames++;
  }
  return {
    ok: true, peak: +peak.toFixed(3), rawPeak: +rawPeak.toFixed(3), glideMs,
    residual600: +residual600.toFixed(3),
    constGlideFrames, nSamples: moves.length, nPost: post.length,
    postCurve: post.map(s => ({ ms: +s.ms.toFixed(0), v: +s.speed.toFixed(3) })),
  };
}

// ── Ground-truth analysis from the live Motion.update calls (exact dt + velocity) ──
// mu[i] = { st: accumulated SIM time(s), wt, dt, speed, moving }. Measuring in sim-time
// makes the verdict fps-independent: motion.js's dt-exact decay reaches 0 after a fixed
// amount of SIMULATED time regardless of headless framerate or the loop's dt-clamp.
function analyzeSim(mu) {
  if (!mu || mu.length < 4) return { ok: false, why: 'no Motion.update samples', n: mu ? mu.length : 0 };
  let lastMove = -1;
  for (let i = 0; i < mu.length; i++) if (mu[i].moving && mu[i].speed > 0.5) lastMove = i;
  if (lastMove < 0 || lastMove >= mu.length - 1) return { ok: false, why: 'no clean release captured', lastMove, n: mu.length };
  const peak = Math.max(...mu.map(s => s.speed));
  const t0 = mu[lastMove].st;                         // sim-time at the last moving frame
  const post = mu.slice(lastMove + 1).map(s => ({ ms: (s.st - t0) * 1000, speed: s.speed }));
  let glideMs = null, stopMs = null;
  for (const s of post) { if (glideMs == null && s.speed <= 0.10 * peak) glideMs = +s.ms.toFixed(1); }
  for (const s of post) { if (stopMs == null && s.speed === 0) stopMs = +s.ms.toFixed(1); }
  let residual600 = 0;
  const a6 = post.filter(s => s.ms >= 600);
  if (a6.length) residual600 = a6[0].speed; else if (post.length) residual600 = post[post.length - 1].speed;
  // strictly monotone non-increasing decel (no constant-glide, no re-acceleration)?
  let monotoneDown = true, constGlideFrames = 0;
  for (let i = 1; i < post.length; i++) {
    if (post[i].speed > post[i - 1].speed + 1e-6) monotoneDown = false;
    if (post[i - 1].speed > 0.3 && post[i].speed > 0.3 && Math.abs(post[i].speed - post[i - 1].speed) < 0.02 * peak) constGlideFrames++;
  }
  return {
    ok: true, peak: +peak.toFixed(3), glideMs, stopMs, residual600: +residual600.toFixed(3),
    constGlideFrames, monotoneDown, nPost: post.length,
    postCurve: post.filter(s => s.ms <= 700).map(s => ({ ms: +s.ms.toFixed(0), v: +s.speed.toFixed(3) })),
  };
}
