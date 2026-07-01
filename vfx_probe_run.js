// Headless WebGL verification for vfx.js — proves "no square block", soft round
// alpha sprites, and dt-based lifetimes (low-fps correctness). Node + playwright.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = __dirname;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };

// Discover the bundled browser runtime libs (chrome-headless-shell needs libatk etc.).
// Search sibling workspace folders for a `blibs/` dir and prepend to the browser's
// LD_LIBRARY_PATH (browser subprocess env only — never the shell).
function findBlibs() {
  const cand = [];
  try {
    const parent = path.dirname(ROOT);
    for (const d of fs.readdirSync(parent)) {
      const p = path.join(parent, d, 'blibs');
      try { if (fs.existsSync(p) && fs.statSync(p).isDirectory()) cand.push([p, fs.readdirSync(p).length]); } catch (e) {}
    }
  } catch (e) {}
  cand.sort((a, b) => b[1] - a[1]);  // most-populated first
  return cand.length ? cand[0][0] : null;
}
const BLIBS = findBlibs();
const LDP = (BLIBS ? BLIBS + ':' : '') + (process.env.LD_LIBRARY_PATH || '');
console.log('blibs:', BLIBS || '(none found)');

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/vfx_probe.html';
  const fp = path.join(ROOT, p);
  if (!fp.startsWith(ROOT) || !fs.existsSync(fp)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});

function ok(cond, label, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
  if (!cond) process.exitCode = 1;
}

(async () => {
  await new Promise(r => server.listen(0, r));
  const port = server.address().port;
  const url = `http://localhost:${port}/vfx_probe.html`;

  const browser = await chromium.launch({
    args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader',
           '--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
    env: { ...process.env, LD_LIBRARY_PATH: LDP },
  });
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  const errs = [];
  page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));

  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction('window.__ready === true', { timeout: 15000 });

  // WebGL sanity
  const glOK = await page.evaluate(() => {
    const c = document.getElementById('c');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    return !!gl && !!(gl.getParameter(gl.VERSION));
  });
  ok(glOK, 'webgl-context-available');
  ok(errs.length === 0, 'no-console-or-page-errors', errs.join(' | ').slice(0, 300));

  // ── Scenario 1: MUZZLE shape (plain render, ~3 normal frames at 60fps) ──
  const muz = await page.evaluate(() => {
    window.__vfx.reset();
    window.__vfx.muzzle();
    window.__vfx.step(0.016); window.__vfx.renderPlain();  // frame 1
    window.__vfx.step(0.016);                              // advance to mid-flash (age~0.032 < life 0.052)
    window.__vfx.renderPlain();
    return window.__vfx.analyze(45);
  });
  console.log('  muzzle(plain) =', JSON.stringify(muz));
  ok(muz.bright > 200, 'muzzle-renders-visible-glow', `bright=${muz.bright}`);
  ok(muz.fillRatio <= 0.85, 'muzzle-NOT-filled-square', `fillRatio=${muz.fillRatio} (round<0.85)`);
  ok(muz.contrast <= 0.55, 'muzzle-radial-falloff-corners-dark', `contrast=${muz.contrast} (round<0.55)`);
  ok(muz.lumStd >= 8, 'muzzle-is-gradient-not-flat-plane', `lumStd=${muz.lumStd} (flat≈0)`);

  // ── Scenario 2: MUZZLE through the real bloom pipeline → still no square block ──
  const muzB = await page.evaluate(() => {
    window.__vfx.reset();
    window.__vfx.muzzle();
    window.__vfx.step(0.016); window.__vfx.renderBloom(0.016);
    return window.__vfx.analyze(45);
  });
  console.log('  muzzle(bloom) =', JSON.stringify(muzB));
  ok(muzB.bright > 100, 'muzzle-bloom-visible', `bright=${muzB.bright}`);
  ok(muzB.fillRatio <= 0.9, 'muzzle-bloom-NOT-filled-square', `fillRatio=${muzB.fillRatio}`);
  ok(muzB.contrast <= 0.6, 'muzzle-bloom-radial-falloff', `contrast=${muzB.contrast}`);

  // ── Scenario 3: IMPACT shape (plain) — natural hit-pop, not a static square/dot ──
  const imp = await page.evaluate(() => {
    window.__vfx.reset();
    window.__vfx.impact();
    window.__vfx.step(0.016); window.__vfx.renderPlain();
    window.__vfx.step(0.016); window.__vfx.renderPlain();
    return window.__vfx.analyze(45);
  });
  console.log('  impact(plain) =', JSON.stringify(imp));
  ok(imp.bright > 80, 'impact-renders-visible', `bright=${imp.bright}`);
  ok(imp.fillRatio < 0.7, 'impact-NOT-filled-square', `fillRatio=${imp.fillRatio} (square≈1.0, goal<0.7)`);
  ok(imp.contrast < 0.5, 'impact-center-brighter-than-corners', `contrast=${imp.contrast} (center≫corner)`);

  // ── Scenario 3b: IMPACT sparks fly OUTWARD over time (directionality + dt-lifetime) ──
  // Measure the bright bbox AREA early vs late: outward-velocity streaks ⇒ the burst
  // visibly SPREADS (late bbox ≫ early bbox), proving sparks have outward velocity+decay
  // and disperse by SIMULATED time (dt), not just sit as a static point sprinkle.
  const spread = await page.evaluate(() => {
    window.__vfx.reset();
    window.__vfx.impact();
    window.__vfx.step(0.03); window.__vfx.renderPlain();          // early (sparks near origin)
    const early = window.__vfx.analyze(45);
    window.__vfx.step(0.16); window.__vfx.renderPlain();          // later (sparks flew out)
    const late = window.__vfx.analyze(45);
    return { earlyArea: early.area || 0, lateArea: late.area || 0,
             earlyBox: early.bbox, lateBox: late.bbox };
  });
  console.log('  impact-spread =', JSON.stringify(spread));
  ok(spread.lateArea > spread.earlyArea * 1.3, 'impact-sparks-spread-outward-over-time',
     `earlyArea=${spread.earlyArea} → lateArea=${spread.lateArea} (grows ⇒ sparks fly out)`);

  // ── Scenario 4: dt-LIFETIME correctness (criterion f) ──
  // A) Normal fps: 1 small step → muzzle core flash STILL visible (age 0.016 < life 0.052)
  const dtNormal = await page.evaluate(() => {
    window.__vfx.reset();
    window.__vfx.muzzle();
    window.__vfx.step(0.016); window.__vfx.renderPlain();
    return window.__vfx.analyze(45).bright || 0;
  });
  // B) Extreme low fps: 1 big step of 0.5s → flash already expired (age 0.5 ≫ life 0.052)
  //    i.e. the flash does NOT stretch for seconds; it tracks SIMULATED time, not frame count.
  const dtLowfps = await page.evaluate(() => {
    window.__vfx.reset();
    window.__vfx.muzzle();
    window.__vfx.step(0.5); window.__vfx.renderPlain();   // 2fps frame
    return window.__vfx.analyze(45).bright || 0;
  });
  console.log(`  dt-lifetime: normalFrame bright=${dtNormal}  lowfpsFrame bright=${dtLowfps}`);
  ok(dtNormal > 200, 'flash-visible-at-60fps', `bright=${dtNormal}`);
  ok(dtLowfps < dtNormal * 0.2, 'flash-expires-by-sim-time-not-frames', `lowfps bright=${dtLowfps} ≪ ${dtNormal}`);

  // ── Scenario 5: idle frame is clean (no leftover square plane on screen at rest) ──
  const idle = await page.evaluate(() => {
    window.__vfx.reset();
    window.__vfx.renderPlain();
    return window.__vfx.analyze(45).bright || 0;
  });
  ok(idle < 50, 'idle-frame-no-bright-block', `bright=${idle}`);

  // ── Scenario 6: TRACER is a short LINE that appears then vanishes (no square/afterimage) ──
  // A) just-fired: a thin bright streak — visible, NOT a filled square (a line fills its
  //    bbox sparsely), and elongated (bbox aspect ≥ ~1.6 for the diagonal beam).
  const tr = await page.evaluate(() => {
    window.__vfx.reset();
    window.__vfx.tracer();
    window.__vfx.step(0.006); window.__vfx.renderPlain();
    return window.__vfx.analyze(40);
  });
  const trAspect = (tr.bbox && tr.bbox[1]) ? +(Math.max(tr.bbox[0], tr.bbox[1]) / Math.max(1, Math.min(tr.bbox[0], tr.bbox[1]))).toFixed(2) : 0;
  console.log('  tracer(plain) =', JSON.stringify(tr), 'aspect(reported)=', trAspect);
  ok(tr.bright > 60, 'tracer-renders-visible', `bright=${tr.bright}`);
  // The discriminator for "thin streak vs filled square/blob" is fillRatio: a thin line
  // lights only a tiny fraction of its bbox (a 45° diagonal beam legitimately has a ~square
  // bbox, so bbox-aspect is the WRONG test). filled square ≈ 1.0, round blob ≈ 0.5–0.8,
  // a streak ≪ 0.2. (aspect is reported above for context but not gated.)
  ok(tr.fillRatio < 0.2, 'tracer-is-a-thin-streak-not-square-or-blob', `fillRatio=${tr.fillRatio} (streak≪0.2, square≈1.0, blob≈0.6)`);
  // B) past its life (~75ms): tracer is GONE — no lingering line, no afterimage, no square.
  const trGone = await page.evaluate(() => {
    window.__vfx.tracer();
    window.__vfx.step(0.006); window.__vfx.renderPlain();        // confirm it lit
    window.__vfx.step(0.12);  window.__vfx.renderPlain();        // step well past TRACER_LIFE
    return window.__vfx.analyze(40).bright || 0;
  });
  ok(trGone < 40, 'tracer-vanishes-no-afterimage', `bright after life=${trGone} (≈0 ⇒ gone)`);

  // Tracer screenshot for the human-eye record
  await page.evaluate(() => {
    window.__vfx.reset(); window.__vfx.tracer();
    window.__vfx.step(0.006); window.__vfx.renderBloom(0.006);
  });
  await page.screenshot({ path: path.join(ROOT, 'vfx_probe_tracer.png') });

  // Save a screenshot of a live muzzle (bloom) for the human-eye record
  await page.evaluate(() => {
    window.__vfx.reset(); window.__vfx.muzzle();
    window.__vfx.step(0.012); window.__vfx.renderBloom(0.012);
  });
  await page.screenshot({ path: path.join(ROOT, 'vfx_probe_muzzle.png') });
  await page.evaluate(() => {
    window.__vfx.reset(); window.__vfx.impact();
    window.__vfx.step(0.05); window.__vfx.renderBloom(0.05);
  });
  await page.screenshot({ path: path.join(ROOT, 'vfx_probe_impact.png') });

  await browser.close();
  server.close();
  console.log(process.exitCode ? '\nRESULT: FAIL' : '\nRESULT: ALL PASS');
})().catch(e => { console.error('RUNNER ERROR:', e); process.exit(2); });
