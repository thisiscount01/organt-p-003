'use strict';
/* Focused LIVE muzzle capture from the REAL game (index.html via server.js).
 * Looks FORWARD at the lit arena (not the sky), fires a burst while grabbing rapid
 * screenshots, and for each screenshot measures the brightest blob's center/corner
 * luminance (radial falloff). Saves the best (brightest) frame + a rest frame.
 * Best-effort transient capture — corroborates the deterministic FP probe. */
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const ROOT = __dirname, PORT = process.env.QA_PORT || 3000, URL = 'http://127.0.0.1:' + PORT;
const OUT = path.join(ROOT, 'evidence');
const LDP = path.join(ROOT, 'libs', 'lib') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');
const { PNG } = (() => { try { return { PNG: require('pngjs').PNG }; } catch (e) {} try { return { PNG: require('playwright-core/lib/utilsBundle').PNG }; } catch (e) {} return { PNG: null }; })();
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

// analyze brightest blob (>thresh luminance) in a PNG buffer → center/corner ratio
function analyzePNG(buf, thresh) {
  if (!PNG) return null;
  const img = PNG.sync.read(buf); const { width: W, height: H, data } = img;
  const lum = (x, y) => { const i = (y * W + x) * 4; return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]; };
  let minx = W, maxx = -1, miny = H, maxy = -1, bright = 0, sat = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const l = lum(x, y); if (l > thresh) { bright++; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; } if (l > 250) sat++; }
  if (bright < 20) return { bright };
  const bw = maxx - minx + 1, bh = maxy - miny + 1, area = bw * bh;
  const cell = (x0, y0, x1, y1) => { let s = 0, n = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { s += lum(x, y); n++; } return n ? s / n : 0; };
  const centerLum = cell(minx + (bw * 0.4 | 0), miny + (bh * 0.4 | 0), minx + (bw * 0.6 | 0), miny + (bh * 0.6 | 0));
  const cw = Math.max(1, bw * 0.12 | 0), ch = Math.max(1, bh * 0.12 | 0);
  const cornerLum = (cell(minx, miny, minx + cw, miny + ch) + cell(maxx - cw, miny, maxx, miny + ch) + cell(minx, maxy - ch, minx + cw, maxy) + cell(maxx - cw, maxy - ch, maxx, maxy)) / 4;
  return { bright, sat, bbox: [bw, bh], fillRatio: +(bright / area).toFixed(3), centerLum: +centerLum.toFixed(1), cornerLum: +cornerLum.toFixed(1), ratio: +(centerLum / Math.max(1, cornerLum)).toFixed(2) };
}

(async () => {
  const browser = await chromium.launch({ env: { ...process.env, LD_LIBRARY_PATH: LDP }, args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 640, height: 380 } });
  const recv = []; const cerr = [];
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('websocket', ws => ws.on('framereceived', f => { try { const j = JSON.parse(f.payload); if (j.type !== 'state') recv.push(j); } catch (e) {} }));
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  await page.fill('#nick', 'MUZZLEQA'); await page.click('#btn-connect');
  await page.waitForFunction(() => { const g = document.getElementById('screen-game'); const cp = document.getElementById('click-prompt'); return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden'); }, { timeout: 20000 });
  await page.mouse.click(450, 260); await page.waitForTimeout(300);
  const locked = await page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas'));
  const init = recv.find(m => m.type === 'init') || {}; const myId = init.yourId || 'p1';
  console.log('LOCK', locked, 'myId', myId, 'spawn', JSON.stringify(init.spawnPos));

  // Aim toward the enemy (bot at opposite side) so the shot hits arena/opponent, scene is lit ahead.
  // Spawn faces yaw=0 (toward -Z). The opponent is across the arena. Look slightly DOWN at the floor.
  await page.evaluate(() => document.dispatchEvent(new MouseEvent('mousemove', { movementX: 0, movementY: 18, bubbles: true }))); // pitch down a touch → floor+gun in frame
  await page.waitForTimeout(150);
  const restBuf = await page.screenshot({ path: path.join(OUT, 'live_arena_rest.png') });
  const restA = analyzePNG(restBuf, 200);
  console.log('REST blob(>200lum, lit arena)', JSON.stringify(restA));

  // fire burst, grab rapid frames, keep brightest muzzle blob (few shots → fits time budget)
  let best = null, bestScore = -1, bestBuf = null, frames = [];
  for (let i = 0; i < 7; i++) {
    await page.mouse.down({ button: 'left' }); await page.mouse.up({ button: 'left' });
    await page.waitForTimeout(20);
    const buf = await page.screenshot();
    const a = analyzePNG(buf, 200);
    if (a && a.bright >= 20) { frames.push(a); if (a.centerLum > bestScore) { bestScore = a.centerLum; best = a; bestBuf = buf; } }
    await page.waitForTimeout(120);
  }
  if (bestBuf) fs.writeFileSync(path.join(OUT, 'live_muzzle_flash.png'), bestBuf);
  console.log('FIRED frames analyzed:', frames.length);
  frames.slice(0, 8).forEach((a, i) => console.log(`  f${i} bbox=${JSON.stringify(a.bbox)} bright=${a.bright} fillRatio=${a.fillRatio} centerLum=${a.centerLum} cornerLum=${a.cornerLum} ratio=${a.ratio}`));
  console.log('BEST', JSON.stringify(best));
  console.log('CONSOLE_ERRORS', cerr.length);
  await browser.close();
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
