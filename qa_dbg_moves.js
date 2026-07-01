'use strict';
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const PORT = '39232';
const URL = 'http://127.0.0.1:' + PORT;
const LDP = path.join(__dirname, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stat = p => new Promise(r => { const q = http.get(URL + p, x => { x.resume(); r(x.statusCode); }); q.on('error', () => r('ERR')); q.setTimeout(4000, () => { q.destroy(); r('TO'); }); });

(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 40; i++) { if (await stat('/health') === 200) break; await sleep(150); }
  const browser = await chromium.launch({ env: { ...process.env, LD_LIBRARY_PATH: LDP }, args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 460 } });
    page.on('console', m => console.log('PAGE.' + m.type(), m.text()));
    await page.addInitScript(() => {
      window.__all = {}; window.__moves = [];
      const o = WebSocket.prototype.send;
      WebSocket.prototype.send = function (d) {
        try { if (typeof d === 'string') { const m = JSON.parse(d); window.__all[m.type] = (window.__all[m.type] || 0) + 1; if (m.type === 'move') window.__moves.push({ t: performance.now(), x: m.x, z: m.z }); } } catch (e) {}
        return o.call(this, d);
      };
      window.__wrapped = WebSocket.prototype.send.toString().indexOf('__all') !== -1;
    });
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btn-connect');
    await page.fill('#nick', 'DBG');
    await page.click('#btn-connect');
    await page.waitForFunction(() => { const g = document.getElementById('screen-game'), cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 20000 });
    console.log('IN_GAME');
    await page.mouse.click(380, 230);
    await sleep(300);
    const locked = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
    console.log('LOCKED', locked, 'WRAPPED', await page.evaluate(() => window.__wrapped));
    console.log('ALL-before-hold', JSON.stringify(await page.evaluate(() => window.__all)));
    await page.evaluate(() => { window.__moves = []; });
    await page.keyboard.down('KeyW');
    await sleep(600);
    await page.keyboard.up('KeyW');
    await sleep(700);
    const r = await page.evaluate(() => ({ all: window.__all, n: window.__moves.length, first3: window.__moves.slice(0, 3), last3: window.__moves.slice(-3) }));
    console.log('AFTER-HOLD', JSON.stringify(r));
    // also peek module-internal px/pz via a getter hack: read the move payloads the server got
  } catch (e) { console.log('ERR', String(e && e.stack || e)); }
  finally { await browser.close(); try { srv.kill('SIGKILL'); } catch {} }
  process.exit(0);
})();
