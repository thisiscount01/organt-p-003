'use strict';
/* LIVE two-human gameplay E2E on https://fps-game-1v1.onrender.com
 * - both reach game via human-pairing (solo->bot is broken on live; tested separately)
 * - REAL page.mouse.click to lock (criterion #2 reconfirm under combat path)
 * - WASD real keys -> position delta ; injected mousemove under REAL lock -> yaw delta
 * - REAL left-click -> shoot frame emitted
 * - steer both to face opponent, spam REAL left-clicks -> two-way hit_confirm/kill */
const { chromium } = require('playwright');
const URL = 'https://fps-game-1v1.onrender.com';
const SENS = 0.0018;

const SPY = () => {
  const proto = HTMLCanvasElement.prototype, orig = proto.requestPointerLock;
  window.__lockCalls = 0;
  proto.requestPointerLock = function () { window.__lockCalls++; try { return orig.apply(this, arguments); } catch (e) {} };
  window.__sent = [];
  const os = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) { try { window.__sent.push(JSON.parse(d)); } catch (e) {} return os.apply(this, arguments); };
};

async function mkPage(browser, nick) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [], recv = [];
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));
  page.on('websocket', ws => ws.on('framereceived', f => { try { const j = JSON.parse(f.payload); if (j.type !== 'state') recv.push(j); } catch (e) {} }));
  await page.addInitScript(SPY);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  await page.fill('#nick', nick);
  return { page, cerr, perr, recv };
}
const reachGame = page => page.waitForFunction(() => { const g = document.getElementById('screen-game'), cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 25000 });
const lastMove = page => page.evaluate(() => { const m = window.__sent.filter(s => s && s.type === 'move'); const l = m[m.length - 1]; return l ? { n: m.length, x: l.x, z: l.z, yaw: l.yaw, pitch: l.pitch } : { n: 0 }; });

async function steer(page, ty, tp) {
  let lastN = -1;
  for (let i = 0; i < 45; i++) {
    const s = await lastMove(page);
    if (s.yaw != null) {
      let ey = ty - s.yaw; while (ey > Math.PI) ey -= 2 * Math.PI; while (ey < -Math.PI) ey += 2 * Math.PI;
      const ep = tp - s.pitch;
      if (Math.abs(ey) < 0.03 && Math.abs(ep) < 0.03) return s;
      if (s.n !== lastN) { await page.evaluate(([mx, my]) => document.dispatchEvent(new MouseEvent('mousemove', { movementX: mx, movementY: my, bubbles: true })), [-ey / SENS, -ep / SENS]); lastN = s.n; }
    }
    await page.waitForTimeout(140);
  }
  return await lastMove(page);
}

(async () => {
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const A = await mkPage(browser, 'QA_A'), B = await mkPage(browser, 'QA_B');
  await A.page.click('#btn-connect'); await A.page.waitForTimeout(300); await B.page.click('#btn-connect');
  await Promise.all([reachGame(A.page), reachGame(B.page)]);
  // lock both with REAL clicks
  await A.page.mouse.click(450, 260); await B.page.mouse.click(450, 260);
  await A.page.waitForTimeout(400);
  const lockedA = await A.page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
  const lockedB = await B.page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
  console.log('BOTH_LOCKED', lockedA, lockedB);

  // wait for first move frames
  await A.page.waitForFunction(() => window.__sent.some(m => m && m.type === 'move'), { timeout: 8000 });
  // ---- MOVEMENT (real WASD) ----
  const m0 = await lastMove(A.page);
  await A.page.keyboard.down('KeyW');
  let moved = null;
  for (let i = 0; i < 30; i++) { const m = await lastMove(A.page); if (m.x != null && Math.hypot(m.x - m0.x, m.z - m0.z) > 0.3) { moved = m; break; } await A.page.waitForTimeout(120); }
  await A.page.keyboard.up('KeyW');
  const mDist = moved ? Math.hypot(moved.x - m0.x, moved.z - m0.z) : 0;
  console.log('MOVE_DELTA', mDist.toFixed(3), 'from', JSON.stringify(m0), 'to', JSON.stringify(moved));

  // ---- ROTATION (injected mousemove under REAL lock) ----
  const r0 = (await lastMove(A.page)).yaw;
  let yawNow = r0, rotated = false;
  for (let i = 0; i < 30; i++) { await A.page.evaluate(() => document.dispatchEvent(new MouseEvent('mousemove', { movementX: 120, movementY: 0, bubbles: true }))); const m = await lastMove(A.page); yawNow = m.yaw; if (Math.abs(yawNow - r0) > 0.1) { rotated = true; break; } await A.page.waitForTimeout(120); }
  console.log('YAW_DELTA', (yawNow - r0).toFixed(4), 'rotated', rotated);

  // ---- SHOOT FRAME (real left click) ----
  const shotBefore = await A.page.evaluate(() => window.__sent.filter(s => s && s.type === 'shoot').length);
  await A.page.mouse.down({ button: 'left' }); await A.page.mouse.up({ button: 'left' });
  await A.page.waitForTimeout(150);
  const shotAfter = await A.page.evaluate(() => window.__sent.filter(s => s && s.type === 'shoot').length);
  console.log('SHOOT_FRAME_EMITTED', shotAfter > shotBefore, `(${shotBefore}->${shotAfter})`);

  // ---- TWO-WAY DAMAGE: steer each to face opponent (by own x sign), spam clicks ----
  const ax = (await lastMove(A.page)).x, bx = (await lastMove(B.page)).x;
  const tyA = ax < 0 ? -Math.PI / 2 : Math.PI / 2;
  const tyB = bx < 0 ? -Math.PI / 2 : Math.PI / 2;
  const aimA = await steer(A.page, tyA, -0.09);
  const aimB = await steer(B.page, tyB, -0.09);
  console.log('AIM_A', JSON.stringify(aimA), 'AIM_B', JSON.stringify(aimB));
  const t0 = Date.now();
  while (Date.now() - t0 < 13000) {
    await A.page.mouse.down({ button: 'left' }); await A.page.mouse.up({ button: 'left' });
    await B.page.mouse.down({ button: 'left' }); await B.page.mouse.up({ button: 'left' });
    await A.page.waitForTimeout(200);
  }
  const hitsA = A.recv.filter(m => m.type === 'hit_confirm');
  const hitsB = B.recv.filter(m => m.type === 'hit_confirm');
  const allHits = A.recv.concat(B.recv).filter(m => m.type === 'hit_confirm');
  const byKiller = {};
  allHits.forEach(h => { byKiller[h.killerId] = (byKiller[h.killerId] || 0) + 1; });
  console.log('HIT_CONFIRMS_seenByA', hitsA.length, 'seenByB', hitsB.length);
  console.log('HITS_BY_KILLER', JSON.stringify(byKiller));
  console.log('KILL_EVENTS', A.recv.filter(m => m.type === 'kill').length);
  console.log('WIN_EVENTS', A.recv.filter(m => m.type === 'win').length);
  console.log('A_CONSOLE_ERRORS', A.cerr.length, 'A_PAGE_ERRORS', A.perr.length, 'B_CONSOLE_ERRORS', B.cerr.length, 'B_PAGE_ERRORS', B.perr.length);
  console.log('ERR_SAMPLES', JSON.stringify(A.cerr.slice(0, 3).concat(A.perr.slice(0, 3))));
  await browser.close();
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
