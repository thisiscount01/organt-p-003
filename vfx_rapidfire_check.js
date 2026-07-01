// Rapid-fire white-out check for vfx.js (criterion 1: "발사 연사 시 잔상/누적으로 화면이
// 하얗게 뭉개지지 않을 것"). Re-uses vfx_probe.html's window.__vfx harness. The dedicated,
// RE-TRIGGERED muzzle sprites mean N fast shots re-light the SAME core+flash (no additive
// stacking), so the bright area + blown-highlight (lum>250) count after a 6-shot burst must
// stay ≈ a single shot — NOT ~6×. We compare single vs a 6-shot burst at the muzzle's peak.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = __dirname;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };

function findBlibs() {
  const cand = [];
  try {
    const parent = path.dirname(ROOT);
    for (const d of fs.readdirSync(parent)) {
      const p = path.join(parent, d, 'blibs');
      try { if (fs.existsSync(p) && fs.statSync(p).isDirectory()) cand.push([p, fs.readdirSync(p).length]); } catch (e) {}
    }
  } catch (e) {}
  cand.sort((a, b) => b[1] - a[1]);
  return cand.length ? cand[0][0] : null;
}
const BLIBS = findBlibs();
const LDP = (BLIBS ? BLIBS + ':' : '') + (process.env.LD_LIBRARY_PATH || '');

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
  const browser = await chromium.launch({
    args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader',
           '--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
    env: { ...process.env, LD_LIBRARY_PATH: LDP },
  });
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  await page.goto(`http://localhost:${port}/vfx_probe.html`, { waitUntil: 'load' });
  await page.waitForFunction('window.__ready === true', { timeout: 15000 });

  // SINGLE shot, measured at its visual peak (age ~12ms) through the real bloom pipeline.
  const single = await page.evaluate(() => {
    window.__vfx.reset();
    window.__vfx.muzzle();
    window.__vfx.step(0.012); window.__vfx.renderBloom(0.012);
    return { bright: window.__vfx.analyze(45).bright, blown: window.__vfx.analyze(250).bright,
             area: window.__vfx.analyze(45).area || 0 };
  });

  // RAPID burst: 6 shots ~30ms apart (≈33 rounds/s full-auto), at the SAME muzzle position so
  // any growth would be pure additive accumulation, not spatial spread. Measure at the last
  // shot's peak (the worst case for white-out).
  const rapid = await page.evaluate(() => {
    window.__vfx.reset();
    for (let k = 0; k < 6; k++) { window.__vfx.muzzle(); window.__vfx.step(0.030); }
    window.__vfx.muzzle();                         // 7th shot
    window.__vfx.step(0.012); window.__vfx.renderBloom(0.012);  // measure at its peak
    return { bright: window.__vfx.analyze(45).bright, blown: window.__vfx.analyze(250).bright,
             area: window.__vfx.analyze(45).area || 0 };
  });

  console.log('  single =', JSON.stringify(single));
  console.log('  rapid7 =', JSON.stringify(rapid));
  // No accumulation: a 7-shot burst's bright area and blown-highlight count stay within ~1.6×
  // of a single shot (re-trigger → bounded). A stacking bug would blow this far past 3–6×.
  ok(rapid.bright < single.bright * 1.6, 'rapidfire-no-bright-accumulation',
     `rapid bright=${rapid.bright} vs single=${single.bright} (bounded < 1.6×)`);
  ok(rapid.blown < Math.max(50, single.blown * 1.6), 'rapidfire-no-whiteout-blown-highlights',
     `rapid blown(lum>250)=${rapid.blown} vs single=${single.blown} (bounded)`);
  ok(rapid.area < single.area * 1.8, 'rapidfire-bright-area-stays-bounded',
     `rapid area=${rapid.area} vs single=${single.area}`);

  await browser.close();
  server.close();
  console.log(process.exitCode ? '\nRAPIDFIRE: FAIL' : '\nRAPIDFIRE: PASS');
})().catch(e => { console.error('RUNNER ERROR:', e); process.exit(2); });
