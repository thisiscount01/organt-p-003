'use strict';
/* LOCAL: confirm the auto-rematch loop (goal criterion 5). Play until the bot
 * wins, then verify a fresh `init` arrives (~5.5s) and the click->lock->play
 * loop resumes (overlay returns, real-click re-grants the lock). */
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const PORT = 3092, BASE = `http://127.0.0.1:${PORT}`, SENS = 0.0018;
const SPY = () => { const p = HTMLCanvasElement.prototype, o = p.requestPointerLock; p.requestPointerLock = function () { try { return o.apply(this, arguments); } catch (e) {} }; window.__sent = []; const os = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { try { window.__sent.push(JSON.parse(d)); } catch (e) {} return os.apply(this, arguments); }; };
const lastMove = page => page.evaluate(() => { const m = window.__sent.filter(s => s && s.type === 'move'); const l = m[m.length - 1]; return l ? { x: l.x, z: l.z, yaw: l.yaw, pitch: l.pitch } : {}; });
const reach = page => page.waitForFunction(() => { const g = document.getElementById('screen-game'), cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 30000 });

(async () => {
  const srv = spawn('node', ['server.js'], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise(r => setTimeout(r, 900));
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const page = await (await browser.newContext({ viewport: { width: 900, height: 520 } })).newPage();
  const cerr = []; let inits = 0, wins = 0, myPid = null, opp = { x: 8, z: 0 };
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => cerr.push('PAGEERR ' + e));
  page.on('websocket', ws => ws.on('framereceived', f => { try { const j = JSON.parse(f.payload); if (j.type === 'init') { inits++; myPid = j.yourId; } else if (j.type === 'state' && j.players) { const o = j.players[myPid === 'p1' ? 'p2' : 'p1']; if (o) opp = { x: o.x, z: o.z }; } else if (j.type === 'win') wins++; } catch (e) {} }));
  await page.addInitScript(SPY);
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('#btn-connect', { timeout: 8000 });
  await page.fill('#nick', 'QA_RM'); await page.click('#btn-connect');
  await reach(page);
  console.log('FIRST_MATCH inits=', inits);
  await page.mouse.click(450, 260);
  await page.waitForTimeout(300);

  // feed the bot LOS (move toward it) + shoot, until the FIRST win
  const t0 = Date.now();
  while (Date.now() - t0 < 40000 && wins < 1) {
    const me = await lastMove(page);
    if (me.x != null) { const dx = opp.x - me.x, dz = opp.z - me.z, h = Math.hypot(dx, dz) || 1; const ty = Math.atan2(-dx, -dz), tp = Math.atan2(-1.2, h); let ey = ty - me.yaw; while (ey > Math.PI) ey -= 2 * Math.PI; while (ey < -Math.PI) ey += 2 * Math.PI; await page.evaluate(([mx, my]) => document.dispatchEvent(new MouseEvent('mousemove', { movementX: mx, movementY: my, bubbles: true })), [-ey / SENS, -(tp - me.pitch) / SENS]); }
    await page.keyboard.down('KeyW'); await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' }); await page.waitForTimeout(140); await page.keyboard.up('KeyW');
  }
  const winState = await page.evaluate(() => ({ result: !document.getElementById('overlay-result').classList.contains('hidden'), txt: (document.getElementById('overlay-result').textContent || '').slice(0, 40) }));
  console.log('AFTER_FIRST_WIN wins=', wins, 'result_overlay=', JSON.stringify(winState));

  // wait for auto-rematch (REMATCH_MS=5.5s) -> fresh init + overlay returns
  let rematched = false;
  for (let i = 0; i < 25; i++) { if (inits >= 2) { rematched = true; break; } await page.waitForTimeout(500); }
  console.log('REMATCH inits=', inits, 'rematched=', rematched);
  // confirm loop resumes: overlay back + real-click re-locks
  let reGrant = false, overlayBack = false;
  if (rematched) {
    await reach(page).catch(() => {});
    overlayBack = await page.evaluate(() => { const cp = document.getElementById('click-prompt'); return cp && !cp.classList.contains('hidden'); });
    await page.mouse.click(450, 260);
    for (let i = 0; i < 25; i++) { reGrant = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas')); if (reGrant) break; await page.waitForTimeout(100); }
  }
  console.log('REMATCH_OVERLAY_BACK', overlayBack, 'REMATCH_RELOCK', reGrant);
  console.log('CONSOLE_ERRORS', cerr.length, JSON.stringify(cerr.slice(0, 3)));
  await browser.close(); srv.kill('SIGKILL');
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
