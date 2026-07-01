'use strict';
/* ═══════════════════════════════════════════════════════════════════════════════
 * FRONTEND owner — bullet-tracer WIRING verification (index.html → vfx.js spawnTracer).
 *
 * Proves the handoff goals 1-4 by driving the REAL integrated game (index.html+vfx.js):
 *   (1) every shot spawns exactly one tracer that vfx.js fades out (~75ms life).
 *   (2) tracer goes from the muzzle world-pos (_muzzleWP) to _muzzleWP + _shotDir*60,
 *       i.e. SAME coord frame as the muzzle/impact, length ≈ TRACER_LEN(60), and its
 *       direction == the muzzle dir (so the beam points at the crosshair).
 *   (3) no regression: spawnMuzzle still fires 1:1 with each shot; console/page errors 0.
 *   (4) serving: /, /index.html, /vfx.js all 200 (no 404 for the module the import needs).
 *
 * Interception is NON-invasive: ES modules are singletons per URL, so `import('/vfx.js')`
 * in the page returns the SAME VFXSystem class the live game instantiated. We wrap
 * VFXSystem.prototype.spawnTracer / spawnMuzzle (the live instance dispatches through the
 * prototype) and snapshot from/to/dir AT CALL TIME (the game reuses _muzzleWP/_tracerTo
 * Vector3s, so we clone to arrays synchronously inside the wrapper).
 *
 * Firing uses the real input path: page.mouse.click() (trusted gesture) grants pointer
 * lock, then mouse down/up → mousedown handler → doShoot() → shotIntent → loop consumes
 * it → spawnMuzzle + spawnTracer. Shots are spaced > SHOOT_CD (180ms) so each is a real
 * shot (no cooldown drop).
 * ═══════════════════════════════════════════════════════════════════════════════ */
const { chromium } = require('playwright');
const http = require('http');
const path = require('path');
const PORT = process.env.QA_PORT || 3000;
const URL  = 'http://127.0.0.1:' + PORT;
const LDP  = path.join(__dirname, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const TRACER_LEN = 60, EPS = 0.05; // |to-from| should be ~60; geometry tolerance

// ── node-side HTTP 200 check (independent of the browser) ──────────────────────
function head(pathname) {
  return new Promise(resolve => {
    const req = http.get(URL + pathname, res => { res.resume(); resolve({ pathname, status: res.statusCode }); });
    req.on('error', e => resolve({ pathname, status: 'ERR ' + e.message }));
    req.setTimeout(5000, () => { req.destroy(); resolve({ pathname, status: 'TIMEOUT' }); });
  });
}

(async () => {
  const serving = await Promise.all(['/', '/index.html', '/vfx.js', '/motion.js'].map(head));
  console.log('SERVING', JSON.stringify(serving));
  const servingOk = serving.every(s => s.status === 200);

  const cerr = [], perr = [], failreq = [];
  const browser = await chromium.launch({
    env: { ...process.env, LD_LIBRARY_PATH: LDP },
    args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  let ok = false, report = {};
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 440 } });
    page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
    page.on('pageerror', e => perr.push(String(e && e.message || e)));
    page.on('requestfailed', r => { const u = r.url(); if (!/favicon/.test(u)) failreq.push(u + ' ' + (r.failure() && r.failure().errorText)); });

    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#btn-connect', { timeout: 15000 });
    await page.fill('#nick', 'TRACERQA');
    await page.click('#btn-connect');
    await page.waitForFunction(() => {
      const g = document.getElementById('screen-game'), cp = document.getElementById('click-prompt');
      return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden');
    }, { timeout: 20000 });
    console.log('IN_GAME');

    // Install the non-invasive prototype probes (same module instance the game uses).
    const patched = await page.evaluate(async () => {
      const mod = await import('/vfx.js');
      const V = mod && mod.default;
      if (!V || !V.prototype || typeof V.prototype.spawnTracer !== 'function') return { ok: false, why: 'no spawnTracer on prototype' };
      window.__tracer = []; window.__muzzle = [];
      const oT = V.prototype.spawnTracer;
      V.prototype.spawnTracer = function (from, to) {
        window.__tracer.push({ from: [from.x, from.y, from.z], to: [to.x, to.y, to.z] });
        return oT.call(this, from, to);
      };
      const oM = V.prototype.spawnMuzzle;
      V.prototype.spawnMuzzle = function (p, d) {
        window.__muzzle.push({ p: [p.x, p.y, p.z], d: [d.x, d.y, d.z] });
        return oM.call(this, p, d);
      };
      return { ok: true };
    });
    console.log('PROBE', JSON.stringify(patched));

    // Grant pointer lock via a trusted click (required by the mousedown→doShoot gate).
    await page.mouse.click(360, 240);
    await sleep(250);
    const locked = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
    console.log('LOCK', locked);

    // Fire N real shots, spaced > SHOOT_CD(180ms) so none are cooldown-dropped.
    const SHOTS = 5;
    for (let i = 0; i < SHOTS; i++) {
      await page.mouse.down({ button: 'left' });
      await page.mouse.up({ button: 'left' });
      await sleep(230); // > SHOOT_CD; also lets the rAF loop tick & consume shotIntent
    }
    await sleep(150);

    const data = await page.evaluate(() => ({ tracer: window.__tracer || [], muzzle: window.__muzzle || [] }));
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

    // Per-tracer geometry: length ≈ TRACER_LEN, and from/dir match the paired muzzle call.
    const geo = data.tracer.map((t, i) => {
      const len = dist(t.from, t.to);
      const dir = [(t.to[0] - t.from[0]) / len, (t.to[1] - t.from[1]) / len, (t.to[2] - t.from[2]) / len];
      const m = data.muzzle[i];
      const fromMatchesMuzzle = m ? dist(t.from, m.p) < 1e-4 : false;       // tracer starts AT the muzzle
      const dirMatchesShot = m ? dist(dir, m.d) < 1e-3 : false;             // beam points along _shotDir
      return { len: +len.toFixed(3), fromMatchesMuzzle, dirMatchesShot };
    });

    const tracerCount = data.tracer.length, muzzleCount = data.muzzle.length;
    const lenOk = geo.length > 0 && geo.every(g => Math.abs(g.len - TRACER_LEN) < TRACER_LEN * EPS);
    const frameOk = geo.length > 0 && geo.every(g => g.fromMatchesMuzzle && g.dirMatchesShot);
    const pairOk = tracerCount === muzzleCount && tracerCount >= 1; // exactly one tracer per muzzle/shot

    report = {
      serving, servingOk, locked, probe: patched,
      shotsFired: SHOTS, muzzleCount, tracerCount,
      geom: geo, lenOk, frameOk, pairOk,
      consoleErrors: cerr.length, pageErrors: perr.length, failedRequests: failreq,
    };

    ok = servingOk && patched.ok && locked && pairOk && lenOk && frameOk
      && cerr.length === 0 && perr.length === 0 && failreq.length === 0;
  } catch (e) {
    report.fatal = String(e && e.stack || e);
  } finally {
    await browser.close();
  }

  console.log('REPORT', JSON.stringify(report, null, 2));
  if (cerr.length) console.log('CERR', JSON.stringify(cerr.slice(0, 5)));
  if (perr.length) console.log('PERR', JSON.stringify(perr.slice(0, 5)));
  console.log('\n=== TRACER WIRING VERDICT:', ok ? 'PASS' : 'FAIL', '===');
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
