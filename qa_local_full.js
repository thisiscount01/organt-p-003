'use strict';
/* LOCAL solo-vs-bot full journey in the CORRECT build (control: shows the
 * experience a solo user SHOULD get, which the live deploy currently blocks).
 * Real browser through: 4s bot match -> overlay REAL click -> REAL lock ->
 * WASD move -> injected-look yaw -> REAL left-click shoot -> bot actively
 * engages and damages the player (and player tracks+shoots the bot). */
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const PORT = 3091, BASE = `http://127.0.0.1:${PORT}`, SENS = 0.0018;

const SPY = () => {
  const proto = HTMLCanvasElement.prototype, orig = proto.requestPointerLock;
  window.__lockCalls = 0;
  proto.requestPointerLock = function () { window.__lockCalls++; try { return orig.apply(this, arguments); } catch (e) {} };
  window.__sent = [];
  const os = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) { try { window.__sent.push(JSON.parse(d)); } catch (e) {} return os.apply(this, arguments); };
};
const lastMove = page => page.evaluate(() => { const m = window.__sent.filter(s => s && s.type === 'move'); const l = m[m.length - 1]; return l ? { n: m.length, x: l.x, z: l.z, yaw: l.yaw, pitch: l.pitch } : { n: 0 }; });

(async () => {
  const srv = spawn('node', ['server.js'], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let slog = ''; srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d);
  await new Promise(r => setTimeout(r, 900));
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [], hits = [], kills = [], wins = [];
  let myPid = null, opp = { x: 8, z: 0 };
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));
  page.on('websocket', ws => ws.on('framereceived', f => { try { const j = JSON.parse(f.payload);
    if (j.type === 'init') myPid = j.yourId;
    else if (j.type === 'state' && j.players) { const o = j.players[myPid === 'p1' ? 'p2' : 'p1']; if (o) opp = { x: o.x, z: o.z }; }
    else if (j.type === 'hit_confirm') hits.push(j);
    else if (j.type === 'kill') kills.push(j);
    else if (j.type === 'win') wins.push(j);
  } catch (e) {} }));
  await page.addInitScript(SPY);

  const t0 = Date.now();
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('#btn-connect', { timeout: 8000 });
  await page.fill('#nick', 'QA_SOLO');
  await page.click('#btn-connect');
  await page.waitForFunction(() => { const g = document.getElementById('screen-game'), cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 30000 });
  const matchMs = Date.now() - t0;
  const vs = await page.evaluate(() => document.getElementById('vs-tag').textContent);
  console.log('MATCH_MS', matchMs, 'VS', JSON.stringify(vs));

  // overlay REAL click -> REAL lock -> hide
  await page.mouse.click(450, 260);
  let granted = false;
  for (let i = 0; i < 30; i++) { granted = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas')); if (granted) break; await page.waitForTimeout(100); }
  const promptHidden = await page.evaluate(() => document.getElementById('click-prompt').classList.contains('hidden'));
  console.log('LOCK_GRANTED', granted, 'PROMPT_HIDDEN', promptHidden);

  await page.waitForFunction(() => window.__sent.some(m => m && m.type === 'move'), { timeout: 8000 });
  // movement
  const m0 = await lastMove(page); await page.keyboard.down('KeyW'); let moved = null;
  for (let i = 0; i < 25; i++) { const m = await lastMove(page); if (m.x != null && Math.hypot(m.x - m0.x, m.z - m0.z) > 0.3) { moved = m; break; } await page.waitForTimeout(120); }
  await page.keyboard.up('KeyW');
  console.log('MOVE_DELTA', moved ? Math.hypot(moved.x - m0.x, moved.z - m0.z).toFixed(3) : '0');
  // rotation
  const r0 = (await lastMove(page)).yaw; let yawNow = r0, rotated = false;
  for (let i = 0; i < 25; i++) { await page.evaluate(() => document.dispatchEvent(new MouseEvent('mousemove', { movementX: 120, movementY: 0, bubbles: true }))); const m = await lastMove(page); yawNow = m.yaw; if (Math.abs(yawNow - r0) > 0.1) { rotated = true; break; } await page.waitForTimeout(120); }
  console.log('YAW_DELTA', (yawNow - r0).toFixed(4), 'rotated', rotated);
  // shoot frame
  const sb = await page.evaluate(() => window.__sent.filter(s => s && s.type === 'shoot').length);
  await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' }); await page.waitForTimeout(120);
  const sa = await page.evaluate(() => window.__sent.filter(s => s && s.type === 'shoot').length);
  console.log('SHOOT_FRAME_EMITTED', sa > sb);

  // ---- COMBAT: track bot + spam-click; bot also engages the player ----
  const combatT = Date.now();
  while (Date.now() - combatT < 30000) {
    const me = await lastMove(page);
    if (me.x != null) {
      const dx = opp.x - me.x, dz = opp.z - me.z, h = Math.hypot(dx, dz) || 1;
      const ty = Math.atan2(-dx, -dz);              // face the bot
      const tp = Math.atan2(-(2.6 - 1.4), h);       // aim torso
      let ey = ty - me.yaw; while (ey > Math.PI) ey -= 2 * Math.PI; while (ey < -Math.PI) ey += 2 * Math.PI;
      const ep = tp - me.pitch;
      await page.evaluate(([mx, my]) => document.dispatchEvent(new MouseEvent('mousemove', { movementX: mx, movementY: my, bubbles: true })), [-ey / SENS, -ep / SENS]);
    }
    await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' });
    await page.waitForTimeout(160);
    if (wins.length) break;
  }
  const p2b = hits.filter(h => h.killerId === myPid).length;            // player -> bot
  const b2p = hits.filter(h => h.killerId !== myPid).length;            // bot -> player
  console.log('PLAYER_TO_BOT_HITS', p2b);
  console.log('BOT_TO_PLAYER_HITS', b2p);
  console.log('KILLS', JSON.stringify(kills.map(k => `${k.killer}->${k.victim}`)));
  console.log('WIN', wins.length ? JSON.stringify(wins[0]) : 'none-yet');
  console.log('CONSOLE_ERRORS', cerr.length, 'PAGE_ERRORS', perr.length, JSON.stringify(cerr.slice(0, 3).concat(perr.slice(0, 3))));
  await browser.close(); srv.kill('SIGKILL');
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
