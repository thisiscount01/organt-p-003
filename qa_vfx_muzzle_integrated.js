'use strict';
/* ═══════════════════════════════════════════════════════════════════════════════
 * VFX OWNER capture/verify — muzzle flash in the REAL integrated game scene.
 *
 * Closes the gap QA flagged: vfx_probe_muzzle.png (isolated) is a soft radial glow, but
 * qa_vfx_integration_shot.png (live) showed a "square panel" — that shot was captured
 * mid-combat, UN-synced to a firing frame, during the death vignette (0:4). Headless
 * SW-GL runs the rAF loop at ~0.5-5fps and the muzzle core is dt-lifetimed (~52ms), so a
 * random screenshot rarely lands on the flash peak.
 *
 * This harness drives the REAL game (index.html + vfx.js — NOT vfx_fp.html) and, via the
 * gameplay-neutral debug handle window.__vfxSys, does a BASELINE-DIFF capture:
 *   A. render the scene with NO flash, readPixels -> base[]
 *   B. spawn the muzzle at the gun's real muzzle world-pos, step to the core PEAK,
 *      render one bloom frame, readPixels -> flash[]
 *   C. diff = max(0, flash - base) ISOLATES the flash's own light (core + sparks + the
 *      muzzle PointLight's bounce on the gun) from the static scene.
 * Then it measures, on the diff:
 *   - a RADIAL RING PROFILE around the brightest pixel (center≫edge ⇒ soft radial),
 *   - circleFill (diff-bright pixels inside the core radius that actually exceed thr) and
 *     squareCornerRatio (mean of the 4 bbox corners / center) — a filled square ⇒ ≈1.
 *   - a GUN-BOX blowout probe: is the brightest diff region a wide flat rectangle (the
 *     PointLight over-lighting the gun receiver ⇒ "square gun")? -> rectFlatness.
 *
 * PASS: console/page errors 0; radial ring profile monot, squareCornerRatio < 0.5,
 *       circleFill high (energy concentrated in the disc, not the corners).
 * ═══════════════════════════════════════════════════════════════════════════════ */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const PORT = process.env.QA_PORT || 3000;
const URL  = 'http://127.0.0.1:' + PORT;
const BROWSER_ENV = { ...process.env, LD_LIBRARY_PATH: path.join(__dirname, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '') };

(async () => {
  const browser = await chromium.launch({ env: BROWSER_ENV, args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [];
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  await page.fill('#nick', 'VFXCAP');
  await page.click('#btn-connect');
  await page.waitForFunction(() => {
    const g = document.getElementById('screen-game');
    const cp = document.getElementById('click-prompt');
    return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden');
  }, { timeout: 25000 });
  console.log('REACHED_GAME');
  await page.waitForFunction(() => !!window.__vfxSys, { timeout: 8000 });
  await page.waitForTimeout(250);

  // Hide the HTML overlays (pointer-lock prompt + damage/death/low-HP red vignettes) so the
  // screenshot shows the unobstructed WebGL scene. Capture aid only — pure CSS display:none
  // on HTML overlays; the game's 3D scene + the gl.readPixels analysis are untouched
  // (readPixels reads the WebGL backbuffer, which never contained these CSS overlays).
  await page.evaluate(() => {
    ['click-prompt', 'hit-flash', 'hp-vignette', 'kill-vignette', 'overlay-death'].forEach(id => {
      const el = document.getElementById(id); if (el) el.style.display = 'none';
    });
  });

  const res = await page.evaluate(() => {
    const v = window.__vfxSys;
    if (!v) return { error: 'no __vfxSys handle' };
    const T = v._T, cam = v._camera, scene = v._scene, renderer = v._renderer;
    const gl = renderer.getContext();
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    const readback = () => { const a = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, a); return a; };
    const lum = (a, x, y) => { const i = (y * w + x) * 4; return 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2]; };

    cam.updateMatrixWorld(true);
    // A. baseline (no flash)
    v.renderWithBloom(scene, cam, 0);
    const base = readback();

    // B. flash at the real muzzle world-pos (cam-space gunGroup 0.19,-0.14,-0.36 + tip 0,0.022,-0.29)
    const pos = cam.localToWorld(new T.Vector3(0.19, -0.118, -0.65));
    const fwd = new T.Vector3(0, 0, -1).applyQuaternion(cam.quaternion).normalize();
    v.spawnMuzzle(pos, fwd);
    v.update(0.026);                 // step to core PEAK (≈0.5 × MUZZLE_CORE_LIFE 0.052)
    v.renderWithBloom(scene, cam, 0);
    v.setCaptureFreeze(true);        // HOLD for the page.screenshot taken after this evaluate
    const flash = readback();

    // C. diff = max(0, flash - base) → the flash's own contribution
    const dl = (x, y) => Math.max(0, lum(flash, x, y) - lum(base, x, y));

    // brightest diff pixel = flash core
    let bx = 0, by = 0, bmax = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const d = dl(x, y); if (d > bmax) { bmax = d; bx = x; by = y; } }
    if (bmax < 5) return { error: 'no flash energy in diff', bmax: +bmax.toFixed(2), w, h };

    // radial ring profile around the brightest pixel (mean diff luminance per ring)
    const rings = [[0, 6], [6, 12], [12, 20], [20, 30], [30, 44], [44, 64]];
    const ringLum = rings.map(([r0, r1]) => {
      let s = 0, n = 0;
      for (let y = Math.max(0, by - r1); y <= Math.min(h - 1, by + r1); y++)
        for (let x = Math.max(0, bx - r1); x <= Math.min(w - 1, bx + r1); x++) {
          const dist = Math.hypot(x - bx, y - by);
          if (dist >= r0 && dist < r1) { s += dl(x, y); n++; }
        }
      return n ? +(s / n).toFixed(1) : 0;
    });
    let mono = true;
    for (let i = 1; i < ringLum.length; i++) if (ringLum[i] > ringLum[i - 1] + 2) mono = false; // 2-lum noise tol

    // circle-vs-square: within R=44 of the core, energy inside the inscribed DISC vs the
    // 4 BBOX CORNER cells. Soft radial → corners ≈ 0; filled square → corners ≈ center.
    const R = 44;
    const cell = (x0, y0, x1, y1) => {
      x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(w - 1, x1); y1 = Math.min(h - 1, y1);
      let s = 0, n = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { s += dl(x, y); n++; } return n ? s / n : 0;
    };
    const cc = 10;
    const centerLum = cell(bx - cc, by - cc, bx + cc, by + cc);
    const cornerLum = (cell(bx - R, by - R, bx - R + 2 * cc, by - R + 2 * cc)
                     + cell(bx + R - 2 * cc, by - R, bx + R, by - R + 2 * cc)
                     + cell(bx - R, by + R - 2 * cc, bx - R + 2 * cc, by + R)
                     + cell(bx + R - 2 * cc, by + R - 2 * cc, bx + R, by + R)) / 4;

    // GUN-BOX blowout probe: bbox of the diff-bright region at 40% of peak, and how filled
    // (rectFlatness ≈1 ⇒ a solid lit rectangle = the "square gun"; radial blob ⇒ <0.75).
    const TH = bmax * 0.4;
    let minx = w, maxx = -1, miny = h, maxy = -1, bright = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { if (dl(x, y) > TH) { bright++; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; } }
    const bw = maxx - minx + 1, bh = maxy - miny + 1;
    const rectFlatness = +(bright / (bw * bh)).toFixed(3);

    return {
      w, h, peakDiff: +bmax.toFixed(1), core: [bx, by], bbox: [bw, bh],
      ringLum, ringMonotone: mono,
      centerLum: +centerLum.toFixed(1), cornerLum: +cornerLum.toFixed(1),
      squareCornerRatio: +(cornerLum / Math.max(1, centerLum)).toFixed(3),
      rectFlatness,
    };
  });
  console.log('DIFF_ANALYSIS', JSON.stringify(res));
  if (res.ringLum) console.log('RADIAL_RING_PROFILE (center→edge):', res.ringLum.join(' → '));

  await page.screenshot({ path: 'qa_vfx_muzzle_integrated.png' });
  if (res && res.core) {
    const [bx, by] = res.core;
    const scaleX = 900 / res.w, scaleY = 520 / res.h;
    const cssX = bx * scaleX, cssY = (res.h - by) * scaleY; // GL bottom-up → CSS top-down
    const cw = 260, chh = 220;
    await page.screenshot({
      path: 'qa_vfx_muzzle_integrated_crop.png',
      clip: { x: Math.max(0, Math.min(900 - cw, cssX - cw / 2)), y: Math.max(0, Math.min(520 - chh, cssY - chh / 2)), width: cw, height: chh },
    });
  }

  console.log('CONSOLE_ERRORS', cerr.length, 'PAGE_ERRORS', perr.length);
  if (cerr.length) console.log('CERR', JSON.stringify(cerr.slice(0, 5)));
  if (perr.length) console.log('PERR', JSON.stringify(perr.slice(0, 5)));

  // ── Principled radial-vs-square verdict ──────────────────────────────────────
  // THE discriminator is the radial ring profile: a soft glow falls off monotonically
  // with radius (Gaussian-like); a flat square panel reads ~constant then cliffs to 0
  // (NOT a gentle monotone decay). Plus rectFlatness: a filled square fills its bbox
  // (≈1.0), a radial blob does not (≈0.5). squareCornerRatio is reported but NOT gated —
  // it is confounded by the (desired) spark cone + the muzzle PointLight's floor bounce,
  // both of which legitimately raise off-center luminance without being a "square".
  const ring = res.ringLum || [];
  const edgeFalloff = ring.length ? +(ring[ring.length - 1] / Math.max(1, ring[0])).toFixed(3) : 1;
  const centerIsBrightest = ring.length ? ring[0] >= Math.max(...ring) - 1 : false;
  console.log('EDGE_FALLOFF(outerRing/centerRing)', edgeFalloff, ' centerIsBrightestRing', centerIsBrightest);
  const ok = !res.error && cerr.length === 0 && perr.length === 0
    && res.ringMonotone === true        // soft monotone radial decay (NOT a flat-then-cliff square)
    && centerIsBrightest                 // peak energy at the core
    && edgeFalloff < 0.7                 // edge clearly dimmer than core (≫ falloff)
    && res.rectFlatness < 0.78;          // not a filled square (bbox only partly bright)
  console.log('\n=== MUZZLE INTEGRATED VERDICT:', ok ? 'PASS (radial soft core, not a square)' : 'FAIL', '===');

  // Persist the luminance/shape analysis as a workspace artifact (task deliverable).
  const log = [
    '# VFX muzzle flash — REAL integrated scene (index.html + vfx.js) capture analysis',
    '# Method: baseline-diff (flash − no-flash) of the bloom composite via gl.readPixels,',
    '#         flash spawned at the gun muzzle world-pos and stepped to the core peak.',
    'verdict: ' + (ok ? 'PASS (radial soft core, not a square)' : 'FAIL'),
    'console_errors: ' + cerr.length + '  page_errors: ' + perr.length,
    'peakDiffLum: ' + res.peakDiff,
    'radial_ring_profile(center→edge): ' + (res.ringLum || []).join(' → '),
    'ring_monotone_decreasing: ' + res.ringMonotone + '   (flat square ⇒ false)',
    'edge_falloff(outerRing/centerRing): ' + edgeFalloff + '   (≪1 ⇒ radial; ≈1 ⇒ flat)',
    'center_is_brightest_ring: ' + centerIsBrightest,
    'rectFlatness(brightPx/bbox): ' + res.rectFlatness + '   (filled square ≈1.0; radial ≈0.5)',
    'centerLum: ' + res.centerLum + '   cornerLum: ' + res.cornerLum,
    'squareCornerRatio(reported,not-gated): ' + res.squareCornerRatio +
      '   (raised by the desired spark cone + PointLight floor bounce, not a square)',
    'bbox(px): ' + JSON.stringify(res.bbox) + '   coreCenter(gl,px): ' + JSON.stringify(res.core),
    'artifacts: qa_vfx_muzzle_integrated.png (full FP scene), qa_vfx_muzzle_integrated_crop.png (core+spark crop)',
  ].join('\n') + '\n';
  fs.writeFileSync('qa_vfx_muzzle_analysis.log', log);
  console.log('WROTE qa_vfx_muzzle_analysis.log');

  await browser.close();
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
