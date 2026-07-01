'use strict';
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const PORT = '39233';
const URL = 'http://127.0.0.1:' + PORT;
const LDP = path.join(__dirname, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stat = p => new Promise(r => { const q = http.get(URL + p, x => { x.resume(); r(x.statusCode); }); q.on('error', () => r('ERR')); q.setTimeout(4000, () => { q.destroy(); r('TO'); }); });

async function trial(W, H) {
  const browser = await chromium.launch({ env: { ...process.env, LD_LIBRARY_PATH: LDP }, args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  let res = {};
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H } });
    await page.addInitScript(() => {
      window.__raf = 0; const o = requestAnimationFrame;
      (function tick() { window.__raf++; o(tick); })();
    });
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btn-connect');
    await page.fill('#nick', 'FPS');
    await page.click('#btn-connect');
    await page.waitForFunction(() => { const g = document.getElementById('screen-game'), cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 20000 });
    await page.mouse.click(W / 2, H / 2);
    await sleep(300);
    const a = await page.evaluate(() => window.__raf);
    await sleep(1500);
    const b = await page.evaluate(() => window.__raf);
    res = { W, H, fps: +((b - a) / 1.5).toFixed(1) };
  } catch (e) { res = { W, H, err: String(e && e.message || e) }; }
  finally { await browser.close(); }
  return res;
}

(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 40; i++) { if (await stat('/health') === 200) break; await sleep(150); }
  for (const [w, h] of [[760, 460], [480, 300], [320, 200], [240, 150]]) {
    console.log('TRIAL', JSON.stringify(await trial(w, h)));
  }
  try { srv.kill('SIGKILL'); } catch {}
  process.exit(0);
})();
