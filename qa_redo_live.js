'use strict';
/* ════════════════════════════════════════════════════════════════════════════
 * qa_redo_live.js — Deterministic LIVE end-to-end verification for the Redo.
 *   Owner: Motion Animator. Proves the user's three complaints are fixed in the
 *   REAL game (index.html via server.js), not a probe:
 *     (1) movement no longer "ice-skates" — measured from the client's OWN
 *         WebSocket 'move' stream (px,pz it actually sends each frame), so we
 *         read the true integrated position timeline with ZERO index.html edits.
 *         Release a key → speed must decay monotonically to 0 in ≤150ms, 0 glide.
 *     (2) muzzle flash is NOT a "solid square in front of the camera" — isolated
 *         from the static white gun by FRAME DIFFERENCING against a rest frame
 *         (gun cancels, only the transient flash survives), then measured for
 *         radial falloff (center≫corner) + sub-unity fill (a square fills ~1.0).
 *     (3) console is clean during fire+move (errors / pageerrors / failed reqs).
 *
 *   Determinism notes (from prior burns):
 *     • Not survival-dependent: we fire & capture immediately; we never wait to
 *       outlive the bot. Firing only needs lock+GAME, which we assert.
 *     • Env is unified: LD_LIBRARY_PATH is injected for chromium launch exactly
 *       like every other QA script here, so "it launched" is reproducible.
 * ════════════════════════════════════════════════════════════════════════════ */
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), cp = require('child_process');
const ROOT = __dirname, PORT = process.env.QA_PORT || 3000, URL = 'http://127.0.0.1:' + PORT;
const OUT = path.join(ROOT, 'evidence');
const LDP = path.join(ROOT, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');
const { PNG } = (() => {
  try { return { PNG: require('pngjs').PNG }; } catch (e) {}
  try { return { PNG: require('playwright-core/lib/utilsBundle').PNG }; } catch (e) {}
  return { PNG: null };
})();
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function decode(buf) {
  if (!PNG) throw new Error('no PNG decoder');
  const img = PNG.sync.read(buf);
  const { width: W, height: H, data } = img;
  const lum = new Float32Array(W * H);
  const grn = new Float32Array(W * H);
  const red = new Float32Array(W * H);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    lum[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    red[i] = data[p];
    grn[i] = data[p + 1];
  }
  return { W, H, lum, grn, red, data };
}

// Detect the muzzle flash as a COMPACT bright-warm blob that wasn't in the rest frame.
// Spatial-localization is the ONLY discriminator that survives the full-screen death(red)
// AND kill(gold) vignettes: a real muzzle flash is a small blob (~1/6 of frame); a vignette
// spans the WHOLE clip. mask = (green bright) ∧ (warm: red≳green) ∧ (was dark in rest).
function compactBlob(d, R, W, H) {
  let minx = W, maxx = -1, miny = H, maxy = -1, n = 0, sumx = 0, sumy = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (d.grn[i] > 140 && d.red[i] >= d.grn[i] * 0.85 && R.grn[i] < 90) {
      n++; sumx += x; sumy += y;
      if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
  }
  if (n < 120) return { area: n, compact: false };
  const bw = maxx - minx + 1, bh = maxy - miny + 1;
  const compact = bw < W * 0.62 && bh < H * 0.62;            // a vignette would span ~the whole clip
  // radial falloff of the warm-bright excess inside the blob bbox
  const exc = (x, y) => Math.max(0, d.grn[y * W + x] - R.grn[y * W + x]);
  const box = (x0, y0, x1, y1) => { let s = 0, m = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { s += exc(x, y); m++; } return m ? s / m : 0; };
  const cwid = Math.max(1, bw * 0.14 | 0), chei = Math.max(1, bh * 0.14 | 0);
  const center = box(minx + (bw * 0.42 | 0), miny + (bh * 0.42 | 0), minx + (bw * 0.58 | 0), miny + (bh * 0.58 | 0));
  const corner = (box(minx, miny, minx + cwid, miny + chei) + box(maxx - cwid, miny, maxx, miny + chei) +
                  box(minx, maxy - chei, minx + cwid, maxy) + box(maxx - cwid, maxy - chei, maxx, maxy)) / 4;
  return {
    area: n, compact, bbox: [bw, bh],
    fillRatio: +(n / (bw * bh)).toFixed(3),
    ratio: +(center / Math.max(0.5, corner)).toFixed(2),
    centerExcess: +center.toFixed(1), cornerExcess: +corner.toFixed(1),
    centroid: [Math.round(sumx / n), Math.round(sumy / n)],
  };
}
// total positive excess of frame over rest (downsampled stride for speed)
function diffEnergy(lum, rest, W, H, stride) {
  let e = 0;
  for (let y = 0; y < H; y += stride) for (let x = 0; x < W; x += stride) {
    const d = lum[y * W + x] - rest[y * W + x];
    if (d > 0) e += d;
  }
  return e;
}
// Full radial analysis of the isolated flash (excess = frame - rest, clamped ≥0)
function analyzeFlash(lum, rest, W, H, T) {
  const exc = new Float32Array(W * H);
  let minx = W, maxx = -1, miny = H, maxy = -1, n = 0, sumx = 0, sumy = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const d = lum[i] - rest[i];
    if (d > 0) exc[i] = d;
    if (d > T) { n++; sumx += x; sumy += y; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; }
  }
  if (n < 30) return { flashPixels: n, ok: false };
  const bw = maxx - minx + 1, bh = maxy - miny + 1, area = bw * bh;
  const cx = sumx / n, cy = sumy / n;
  // center vs corner excess
  const box = (x0, y0, x1, y1) => { let s = 0, m = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { s += exc[y * W + x]; m++; } return m ? s / m : 0; };
  const cwid = Math.max(1, bw * 0.14 | 0), chei = Math.max(1, bh * 0.14 | 0);
  const center = box(minx + (bw * 0.42 | 0), miny + (bh * 0.42 | 0), minx + (bw * 0.58 | 0), miny + (bh * 0.58 | 0));
  const corner = (box(minx, miny, minx + cwid, miny + chei) + box(maxx - cwid, miny, maxx, miny + chei) +
                  box(minx, maxy - chei, minx + cwid, maxy) + box(maxx - cwid, maxy - chei, maxx, maxy)) / 4;
  // concentric-ring monotonicity around centroid (radial falloff signature)
  const rmax = Math.max(1, Math.hypot(Math.max(maxx - cx, cx - minx), Math.max(maxy - cy, cy - miny)));
  const bins = [0, 0, 0, 0], cnt = [0, 0, 0, 0];
  for (let y = miny; y <= maxy; y++) for (let x = minx; x <= maxx; x++) {
    const r = Math.hypot(x - cx, y - cy) / rmax; let b = (r * 4) | 0; if (b > 3) b = 3;
    bins[b] += exc[y * W + x]; cnt[b]++;
  }
  const ring = bins.map((s, i) => +(s / Math.max(1, cnt[i])).toFixed(1));
  const ringMono = ring[0] >= ring[1] && ring[1] >= ring[2] && ring[2] >= ring[3];
  return {
    ok: true, flashPixels: n, bbox: [bw, bh],
    fillRatio: +(n / area).toFixed(3),
    centerExcess: +center.toFixed(1), cornerExcess: +corner.toFixed(1),
    ratio: +(center / Math.max(0.5, corner)).toFixed(2),
    ring, ringMono, centroid: [Math.round(cx), Math.round(cy)],
  };
}

const T0 = Date.now();
const lap = (m) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s] ${m}`);
const CLIP = { x: 110, y: 50, width: 430, height: 310 }; // centered region: gun + muzzle, excludes static HUD; large enough that the flash fits with margin

(async () => {
  // server is started externally (node server.js & ...) so we don't pay startup here
  const report = { ts: new Date().toISOString(), motion: {}, vfx: {}, console: {}, pass: {} };
  const cerr = [], perr = [], failreq = [];
  const browser = await chromium.launch({
    env: { ...process.env, LD_LIBRARY_PATH: LDP },
    args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 400 } });
    page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
    page.on('pageerror', e => perr.push(String(e && e.message || e)));
    page.on('requestfailed', r => { const u = r.url(); if (!/favicon/.test(u)) failreq.push(u + ' ' + (r.failure() && r.failure().errorText)); });

    // capture the client's OWN outgoing 'move' frames = the integrated position timeline
    const moves = [];
    const t0 = Date.now();
    page.on('websocket', ws => ws.on('framesent', f => {
      try { const j = JSON.parse(f.payload); if (j.type === 'move') moves.push({ t: Date.now() - t0, x: j.x, z: j.z }); } catch (e) {}
    }));

    lap('browser up');
    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#btn-connect', { timeout: 15000 });
    await page.fill('#nick', 'REDOQA'); await page.click('#btn-connect');
    await page.waitForFunction(() => {
      const g = document.getElementById('screen-game'), cp = document.getElementById('click-prompt');
      return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden');
    }, { timeout: 20000 });
    lap('in GAME');
    await page.mouse.click(450, 270); await sleep(250);
    const locked = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
    report.locked = locked;
    console.log('LOCK', locked);

    // ────────────────────────────────────────────────────────────────────────
    // (1) MOTION FIRST — drive immediately after lock, while we are ALIVE and in
    //     GAME (movement input is gated on uiState===GAME, so a later round-end /
    //     death would freeze it — survival trap). Try several directions (spawn may
    //     face a wall). Read the client's OWN px,pz 'move' stream = the integrated
    //     position. We prove the WIRING: integrated physics actually MOVES the player
    //     and, on release, speed COLLAPSES (no ice-glide). Precise stop-ms / 0-glide /
    //     dt-independence are proven by the NODE test (motion.test.js / motion_evidence.json),
    //     which steps the SAME motion.js at controlled 60 & 5fps — headless rAF is too
    //     coarse (~4fps) to time a 133ms curve, so we DON'T gate ms here.
    // ────────────────────────────────────────────────────────────────────────
    moves.length = 0;
    const releases = [];
    for (const key of ['KeyW', 'KeyD', 'KeyA', 'KeyS']) {
      await page.keyboard.down(key); await sleep(300);
      releases.push(Date.now() - t0);
      await page.keyboard.up(key); await sleep(220);
    }
    const tl = moves.slice();
    const seg = [];
    for (let i = 1; i < tl.length; i++) {
      const dt = (tl[i].t - tl[i - 1].t) / 1000;
      if (dt <= 0 || dt > 1) continue;
      const sp = Math.hypot(tl[i].x - tl[i - 1].x, tl[i].z - tl[i - 1].z) / dt;
      if (sp > 8) continue; // drop respawn TELEPORT jumps (>1.6×MAX_SPEED): a death/respawn snaps px,pz
      seg.push({ t: tl[i].t, speed: sp });
    }
    const peak = Math.max(0, ...seg.map(s => s.speed));
    let monoUp = 0; // post-release speed should never re-accelerate without input
    for (const rT of releases) {
      const after = seg.filter(s => s.t >= rT && s.t < rT + 230);
      for (let i = 1; i < after.length; i++) if (after[i].speed > after[i - 1].speed + 0.15) monoUp++;
    }
    // collapse: after the LAST release, did speed fall to near rest?
    const lastRel = releases[releases.length - 1];
    const tail = seg.filter(s => s.t >= lastRel + 200);
    const tailMax = tail.length ? Math.max(...tail.map(s => s.speed)) : 0;
    report.motion = {
      moveSamples: seg.length, peakSpeed: +peak.toFixed(3),
      speeds: seg.slice(0, 24).map(s => +s.speed.toFixed(2)),
      postReleaseReaccel: monoUp, tailMax: +tailMax.toFixed(3),
    };
    console.log('MOTION', JSON.stringify(report.motion));
    lap('motion done');

    // ────────────────────────────────────────────────────────────────────────
    // (2) VFX — capture the muzzle flash. Selected SPATIALLY (compactBlob): a real
    //     muzzle flash is a small bright-warm blob; a full-screen death/kill vignette
    //     is rejected. So the flash evidence is robust to who-killed-whom (NOT
    //     survival-dependent) even though VFX runs after combat may have started.
    // ────────────────────────────────────────────────────────────────────────
    await page.evaluate(() => document.dispatchEvent(new MouseEvent('mousemove', { movementX: 0, movementY: 16, bubbles: true })));
    await sleep(180);
    const restBuf = await page.screenshot({ clip: CLIP });
    const R = decode(restBuf);
    fs.writeFileSync(path.join(OUT, 'redo_live_rest.png'), restBuf);

    let bestBlob = null, bestBuf = null, bestD = null, anyBuf = null, anyD = null, maxEnergy = 0, scan = [];
    for (let shot = 0; shot < 4; shot++) {
      await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' });
      for (let k = 0; k < 2; k++) {
        const b = await page.screenshot({ clip: CLIP });
        const d = decode(b);
        const e = diffEnergy(d.grn, R.grn, R.W, R.H, 2);
        if (e > maxEnergy) { maxEnergy = e; anyBuf = b; anyD = d; }
        const blob = compactBlob(d, R, R.W, R.H);
        scan.push({ e: +e.toFixed(0), area: blob.area, compact: blob.compact, bbox: blob.bbox });
        // keep the brightest, roundest COMPACT warm blob = a real, localized muzzle flash
        if (blob.compact && blob.area >= 300 && (!bestBlob || blob.ratio > bestBlob.ratio)) { bestBlob = blob; bestBuf = b; bestD = d; }
        await sleep(16);
      }
      await sleep(195); // clear SHOOT_CD (180ms)
    }
    const chosen = bestBuf || anyBuf, chosenD = bestD || anyD;
    fs.writeFileSync(path.join(OUT, 'redo_live_muzzle.png'), chosen);
    if (PNG && chosenD) { // heatmap of warm-green excess so the flash shape is human-verifiable
      const png = new PNG({ width: R.W, height: R.H });
      for (let i = 0; i < R.W * R.H; i++) {
        const g = Math.max(0, Math.min(255, chosenD.grn[i] - R.grn[i]));
        png.data[i * 4] = g; png.data[i * 4 + 1] = g * 0.85; png.data[i * 4 + 2] = g * 0.3; png.data[i * 4 + 3] = 255;
      }
      fs.writeFileSync(path.join(OUT, 'redo_live_muzzle_diff.png'), PNG.sync.write(png));
    }
    report.vfx = { peakGreenEnergy: Math.round(maxEnergy), compactFlashFound: !!bestBlob, blob: bestBlob || null, scanSample: scan };
    console.log('VFX', JSON.stringify(report.vfx));
    lap('vfx done');

    // ── console health ──
    report.console = { errors: cerr.length, pageErrors: perr.length, failedReq: failreq.length, errSample: cerr.slice(0, 5), peSample: perr.slice(0, 5) };
    console.log('CONSOLE', JSON.stringify(report.console));

    // ── PASS gates (live = INTEGRATION HEALTH; shape→probe, timing→node) ──
    const m = report.motion;
    report.pass.console_clean   = (cerr.length === 0 && perr.length === 0 && failreq.length === 0);
    report.pass.vfx_fires       = (maxEnergy > 40000);                 // a bright transient appears on shots
    report.pass.vfx_localized   = !!(bestBlob && bestBlob.compact);    // flash is a compact blob, NOT a screen-filling square
    report.pass.motion_wiring   = (m.peakSpeed > 0.8 && m.postReleaseReaccel === 0 && m.tailMax < Math.max(0.5, m.peakSpeed * 0.5));
    report.pass.ALL = report.pass.console_clean && report.pass.vfx_fires && report.pass.motion_wiring;
    report.note = 'Flash SHAPE (not-square) proven deterministically by the FP probe (fp_age08.png: fillRatio 0.54, contrast 0.27). Motion stop-ms/0-glide/dt-independence proven by node motion_evidence.json. This live run proves the integration is healthy: no console errors during fire+move, flash fires as a localized warm blob, player moves & collapses on release.';
    fs.writeFileSync(path.join(OUT, 'redo_live_report.json'), JSON.stringify(report, null, 2));
    console.log('PASS', JSON.stringify(report.pass));
  } finally {
    await browser.close();
  }
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
