'use strict';
/* ════════════════════════════════════════════════════════════════════════════
 * qa_pointerlock_live.js — REAL browser E2E for the solo pointer-lock journey.
 *
 * Spawns the authoritative server (server.js) on an isolated port, drives a REAL
 * chromium (playwright) through the solo flow, and proves at the
 * "클릭하여 조준 시작" overlay that:
 *   (1) a REAL coordinate click (page.mouse.click) on the overlay-center
 *       *top-most element* reaches a handler that calls canvas.requestPointerLock
 *       (captured via a spy on HTMLCanvasElement.prototype.requestPointerLock,
 *       since headless chromium will not actually grant the lock).
 *   (2) document.elementFromPoint(center) is the #click-prompt overlay (or a
 *       descendant of it) — i.e. no foreign full-screen panel intercepts.
 *   (3) once the lock is simulated (pointerlockchange + pointerLockElement=canvas)
 *       #click-prompt goes .hidden AND WASD + mouse input actually change the
 *       player's px / yaw — observed via the move{x,y,z,yaw,pitch} frames the
 *       client streams to the server (intercepted on WebSocket.prototype.send,
 *       because px/yaw live in a module closure not reachable from page script).
 *
 * Usage:  LD_LIBRARY_PATH=$PWD/libs/lib node qa_pointerlock_live.js
 * ════════════════════════════════════════════════════════════════════════════ */

const { spawn } = require('child_process');
const { chromium } = require('playwright');

const PORT = 3017;
const BASE = `http://127.0.0.1:${PORT}`;

function log(...a) { console.log(...a); }
function ok(cond, label) {
  log(`${cond ? 'PASS' : 'FAIL'} — ${label}`);
  if (!cond) process.exitCode = 1;
  return cond;
}

(async () => {
  // ── 1. boot server ─────────────────────────────────────────────────────────
  const srv = spawn('node', ['server.js'], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvLog = '';
  srv.stdout.on('data', d => { srvLog += d; });
  srv.stderr.on('data', d => { srvLog += d; });
  // wait for listen
  await new Promise(r => setTimeout(r, 900));

  const consoleErrors = [];
  const pageErrors = [];
  let browser;
  try {
    browser = await chromium.launch({
      args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
    });
    const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
    const page = await ctx.newPage();

    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', e => { pageErrors.push(String(e)); });
    page.on('crash', () => { pageErrors.push('PAGE CRASHED (renderer process gone)'); });

    // ── instrument BEFORE any page script runs ──────────────────────────────
    await page.addInitScript(() => {
      // spy: requestPointerLock (record + still call original so real grant could happen)
      window.__lockCalls = [];
      const proto = HTMLCanvasElement.prototype;
      const origRPL = proto.requestPointerLock;
      proto.requestPointerLock = function () {
        window.__lockCalls.push(performance.now());
        try { return origRPL && origRPL.apply(this, arguments); } catch (e) { /* headless: not granted */ }
      };
      // capture every WebSocket frame the client SENDS (move/shoot/join…)
      window.__sent = [];
      const origSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        try { window.__sent.push(JSON.parse(data)); } catch (e) { /* ignore */ }
        return origSend.apply(this, arguments);
      };
    });

    // ── 2. lobby → join ─────────────────────────────────────────────────────
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btn-connect', { timeout: 8000 });
    // confirm the module actually booted (WebGL renderer etc.) — lobby is interactive
    const lobbyVisible = await page.evaluate(() =>
      !document.getElementById('screen-lobby').classList.contains('hidden'));
    ok(lobbyVisible, 'lobby screen rendered (module script booted, WebGL ok)');

    await page.fill('#nick', 'QA_SOLO');
    await page.click('#btn-connect');

    // ── 3. wait for solo→bot match → S.GAME + click-prompt visible ──────────
    const t0 = Date.now();
    await page.waitForFunction(() => {
      const g = document.getElementById('screen-game');
      const cp = document.getElementById('click-prompt');
      return g && !g.classList.contains('hidden') &&
             cp && !cp.classList.contains('hidden');
    }, { timeout: 15000 });
    const matchMs = Date.now() - t0;
    ok(matchMs < 30000, `matched & reached GAME+overlay in ${matchMs}ms (<30000ms goal)`);

    const gameState = await page.evaluate(() => ({
      gameVisible: !document.getElementById('screen-game').classList.contains('hidden'),
      promptVisible: !document.getElementById('click-prompt').classList.contains('hidden'),
      vsTag: document.getElementById('vs-tag').textContent,
    }));
    ok(gameState.gameVisible && gameState.promptVisible,
      `game screen + "클릭하여 조준 시작" overlay visible (vs="${gameState.vsTag}")`);

    // ── EVIDENCE 2: elementFromPoint(center) ────────────────────────────────
    const center = await page.evaluate(() => {
      const cx = Math.floor(window.innerWidth / 2);
      const cy = Math.floor(window.innerHeight / 2);
      const el = document.elementFromPoint(cx, cy);
      const top = el;
      const inPrompt = !!(el && el.closest && el.closest('#click-prompt'));
      // also: is there ANY element above the prompt at this point with a higher z?
      const cs = el ? getComputedStyle(el) : null;
      return {
        cx, cy,
        tag: el ? el.tagName : null,
        id: el ? el.id : null,
        cls: el ? el.className : null,
        pointerEvents: cs ? cs.pointerEvents : null,
        inClickPrompt: inPrompt,
        promptPE: getComputedStyle(document.getElementById('click-prompt')).pointerEvents,
      };
    });
    log(`  elementFromPoint(${center.cx},${center.cy}) => <${center.tag} id="${center.id}" class="${center.cls}"> pointer-events=${center.pointerEvents}`);
    log(`  #click-prompt computed pointer-events = ${center.promptPE}`);
    ok(center.inClickPrompt,
      'top-most element at overlay center IS #click-prompt (or its descendant) — no foreign panel intercepts');

    // ── EVIDENCE 1: REAL coordinate click reaches handler → requestPointerLock ──
    const lockBefore = await page.evaluate(() => window.__lockCalls.length);
    await page.mouse.click(center.cx, center.cy);
    await page.waitForTimeout(120);
    const lockAfter = await page.evaluate(() => window.__lockCalls.length);
    log(`  requestPointerLock spy: calls before=${lockBefore}, after real page.mouse.click=${lockAfter}`);
    ok(lockAfter > lockBefore,
      `REAL page.mouse.click at overlay center → canvas.requestPointerLock called (+${lockAfter - lockBefore})`);

    // ── EVIDENCE 3a: simulate lock granted → #click-prompt hides ────────────
    const promptHidden = await page.evaluate(() => {
      const canvas = document.getElementById('game-canvas');
      Object.defineProperty(document, 'pointerLockElement', {
        configurable: true, get: () => canvas,
      });
      document.dispatchEvent(new Event('pointerlockchange'));
      const cp = document.getElementById('click-prompt');
      return cp.classList.contains('hidden') &&
             getComputedStyle(cp).display === 'none';
    });
    ok(promptHidden,
      'simulated pointerlockchange (pointerLockElement=canvas) → #click-prompt is .hidden (display:none)');

    // ── EVIDENCE 3b: WASD + mouse change player position / yaw (via move frames) ──
    // The client integrates input ONLY inside its requestAnimationFrame loop
    //   (yaw -= mdx*SENS;  px/pz += forwardVec * SPEED * dt)
    // and streams the result as move{x,y,z,yaw,pitch}. Two facts force a
    // behaviour-poll instead of a fixed-time window here:
    //   (a) Under headless software-GL (swiftshader) the per-frame bloom
    //       pipeline drops the loop to ~0.5–5 fps (measured), so a fixed 700ms
    //       window can capture ZERO loop iterations — the input handling is
    //       correct, but no frame has run yet to apply it.  (Verified out-of-band:
    //       holding W for 3s moves the player ~4.25 units; a synthetic
    //       MouseEvent delivers movementX=60 to the handler, which integrates to
    //       a non-zero yaw.)  So we wait for the loop to actually tick.
    //   (b) "Forward" is yaw-dependent (fwd = (-sin yaw, -cos yaw)); at spawn
    //       yaw≈0 pressing W moves mostly along Z, not X. Asserting on a single
    //       axis is physically wrong — we assert on HORIZONTAL DISTANCE moved.
    // On real 60fps hardware this trips in <100ms; in slow headless it waits for
    // the next few loop frames. Either way it proves the user-facing guarantee:
    // WASD moves the player and the mouse rotates the view, reflected in move frames.

    // ensure the loop has emitted at least one move frame, then snapshot rest pose
    await page.waitForFunction(
      () => window.__sent.some(m => m && m.type === 'move'),
      { timeout: 10000, polling: 100 });
    const before = await page.evaluate(() => {
      const moves = window.__sent.filter(m => m && m.type === 'move');
      const l = moves[moves.length - 1];
      return { x: l.x, z: l.z, yaw: l.yaw };
    });

    await page.keyboard.down('KeyW');        // forward held for the whole window
    let inputApplied = false;
    try {
      await page.waitForFunction((base) => {
        // re-inject mouse movement every poll so mdx is present whenever the
        // (possibly very slow) rAF loop finally ticks and consumes it.
        if (document.pointerLockElement) {
          for (let i = 0; i < 4; i++) {
            document.dispatchEvent(new MouseEvent('mousemove', { movementX: 40, movementY: 0, bubbles: true }));
          }
        }
        const moves = window.__sent.filter(m => m && m.type === 'move');
        if (!moves.length) return false;
        const last = moves[moves.length - 1];
        const dist = Math.hypot(last.x - base.x, last.z - base.z);
        return dist > 0.1 && Math.abs(last.yaw - base.yaw) > 0.02;
      }, before, { timeout: 20000, polling: 100 });
      inputApplied = true;
    } catch (e) { /* timed out — assertions below report FAIL */ }
    await page.keyboard.up('KeyW');

    const after = await page.evaluate(() => {
      const moves = window.__sent.filter(m => m && m.type === 'move');
      return { last: moves.length ? moves[moves.length - 1] : null, count: moves.length };
    });
    const dx   = after.last ? after.last.x   - before.x   : NaN;
    const dz   = after.last ? after.last.z   - before.z   : NaN;
    const dyaw = after.last ? after.last.yaw - before.yaw : NaN;
    const dist = Number.isFinite(dx) ? Math.hypot(dx, dz) : NaN;

    log(`  move frames captured: ${after.count}`);
    log(`  pos/yaw BEFORE input: x=${before.x.toFixed(3)}, z=${before.z.toFixed(3)}, yaw=${before.yaw.toFixed(4)}`);
    log(`  pos/yaw AFTER  input: x=${after.last ? after.last.x.toFixed(3) : 'n/a'}, z=${after.last ? after.last.z.toFixed(3) : 'n/a'}, yaw=${after.last ? after.last.yaw.toFixed(4) : 'n/a'}`);

    ok(inputApplied && dist > 0.1,
      `WASD 'W' moved player (Δdist=${Number.isFinite(dist) ? dist.toFixed(3) : 'n/a'}, Δx=${Number.isFinite(dx) ? dx.toFixed(3) : 'n/a'}, Δz=${Number.isFinite(dz) ? dz.toFixed(3) : 'n/a'})`);
    ok(inputApplied && Math.abs(dyaw) > 0.02,
      `mouse movement rotated yaw (Δyaw=${Number.isFinite(dyaw) ? dyaw.toFixed(4) : 'n/a'})`);

    // ── console / errors evidence ───────────────────────────────────────────
    log(`  console errors: ${consoleErrors.length} ${consoleErrors.length ? JSON.stringify(consoleErrors.slice(0,5)) : ''}`);
    log(`  page errors:    ${pageErrors.length} ${pageErrors.length ? JSON.stringify(pageErrors.slice(0,5)) : ''}`);
    ok(pageErrors.length === 0, 'no uncaught page errors during the journey');

    log('\n--- SERVER LOG (tail) ---');
    log(srvLog.split('\n').slice(-8).join('\n'));

  } catch (e) {
    log('TEST EXCEPTION:', e && e.stack || e);
    process.exitCode = 1;
    log('\n--- SERVER LOG (tail) ---');
    log(srvLog.split('\n').slice(-12).join('\n'));
  } finally {
    if (browser) await browser.close();
    srv.kill('SIGKILL');
  }
})();
