'use strict';
const { chromium } = require('playwright');
const URL = 'https://fps-game-1v1.onrender.com';
(async () => {
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const page = await (await browser.newContext({ viewport: { width: 960, height: 540 } })).newPage();
  const logs = [];
  page.on('console', m => logs.push(`[console.${m.type()}] ${m.text()}`));
  page.on('pageerror', e => logs.push(`[pageerror] ${e}`));
  page.on('websocket', ws => {
    logs.push(`[ws-open] ${ws.url()}`);
    ws.on('framereceived', f => { try { const j = JSON.parse(f.payload); logs.push(`[ws-recv] ${j.type}`); } catch {} });
    ws.on('framesent', f => { try { const j = JSON.parse(f.payload); if (j.type !== 'move') logs.push(`[ws-sent] ${j.type}`); } catch {} });
    ws.on('close', () => logs.push('[ws-close]'));
  });
  const T = Date.now(); const ts = () => ((Date.now() - T) / 1000).toFixed(1);
  console.log(ts(), 'goto...');
  const r = await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 50000 });
  console.log(ts(), 'goto status', r && r.status());
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  await page.fill('#nick', 'QA_DIAG');
  console.log(ts(), 'click connect');
  await page.click('#btn-connect');
  // poll visible screen for ~30s
  for (let i = 0; i < 30; i++) {
    const s = await page.evaluate(() => {
      const vis = id => { const e = document.getElementById(id); return e && !e.classList.contains('hidden'); };
      return { lobby: vis('screen-lobby'), wait: vis('screen-waiting'), game: vis('screen-game'), prompt: vis('click-prompt'), vs: (document.getElementById('vs-tag') || {}).textContent };
    });
    if (s.game && s.prompt) { console.log(ts(), 'GAME+PROMPT reached, vs=', s.vs); break; }
    if (i % 3 === 0) console.log(ts(), JSON.stringify(s));
    await page.waitForTimeout(1000);
  }
  console.log('--- LOG TIMELINE ---');
  console.log(logs.join('\n'));
  await browser.close();
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
