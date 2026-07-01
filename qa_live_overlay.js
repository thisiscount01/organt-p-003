'use strict';
/* Two REAL browser pages to the LIVE URL. Human-pairing reaches the game on the
 * real live deployment, then we test criterion #2 (overlay real-click ->
 * requestPointerLock -> grant -> overlay hides) on page A with a REAL mouse click. */
const { chromium } = require('playwright');
const URL = 'https://fps-game-1v1.onrender.com';

const SPY = () => {
  window.__lockCalls = 0; window.__plcFired = 0;
  const proto = HTMLCanvasElement.prototype;
  const orig = proto.requestPointerLock;
  proto.requestPointerLock = function () { window.__lockCalls++; try { return orig.apply(this, arguments); } catch (e) {} };
  document.addEventListener('pointerlockchange', () => { window.__plcFired++; });
  window.__sent = [];
  const os = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) { try { window.__sent.push(JSON.parse(d)); } catch (e) {} return os.apply(this, arguments); };
};

async function mkPage(browser, nick) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 520 } });
  const page = await ctx.newPage();
  const cerr = [], perr = [];
  page.on('console', m => { if (m.type() === 'error') cerr.push(m.text()); });
  page.on('pageerror', e => perr.push(String(e)));
  await page.addInitScript(SPY);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('#btn-connect', { timeout: 15000 });
  await page.fill('#nick', nick);
  return { page, cerr, perr };
}

const reachedGame = page => page.waitForFunction(() => {
  const g = document.getElementById('screen-game');
  const cp = document.getElementById('click-prompt');
  return g && !g.classList.contains('hidden') && cp && !cp.classList.contains('hidden');
}, { timeout: 25000 });

(async () => {
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'] });
  const A = await mkPage(browser, 'QA_A');
  const B = await mkPage(browser, 'QA_B');
  await A.page.click('#btn-connect');                 // A -> waiting
  await A.page.waitForTimeout(300);
  await B.page.click('#btn-connect');                 // B -> pairs with A
  const t0 = Date.now();
  await Promise.all([reachedGame(A.page), reachedGame(B.page)]);
  console.log('PAIR_REACH_GAME_MS', Date.now() - t0);
  const vs = await A.page.evaluate(() => document.getElementById('vs-tag').textContent);
  console.log('A_VS_TAG', JSON.stringify(vs));

  // elementFromPoint at center on A
  const cx = 450, cy = 260;
  const top = await A.page.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return { tag: el && el.tagName, id: el && el.id, inPrompt: !!(el && el.closest && el.closest('#click-prompt')), promptPE: getComputedStyle(document.getElementById('click-prompt')).pointerEvents }; }, [cx, cy]);
  console.log('A_ELEMENT_AT_CENTER', JSON.stringify(top));

  // REAL coordinate click on overlay
  const before = await A.page.evaluate(() => window.__lockCalls);
  await A.page.mouse.click(cx, cy);
  let granted = false;
  for (let i = 0; i < 40; i++) { granted = await A.page.evaluate(() => document.pointerLockElement === document.getElementById('game-canvas')); if (granted) break; await A.page.waitForTimeout(100); }
  const st = await A.page.evaluate(() => ({ lockCalls: window.__lockCalls, plc: window.__plcFired, ple: document.pointerLockElement ? (document.pointerLockElement.id || document.pointerLockElement.tagName) : null, promptHidden: document.getElementById('click-prompt').classList.contains('hidden') }));
  console.log('A_LOCKCALLS_BEFORE', before, 'AFTER', st.lockCalls);
  console.log('A_POINTERLOCKCHANGE_FIRED', st.plc);
  console.log('A_POINTER_LOCK_ELEMENT', st.ple);
  console.log('A_REAL_GRANT', granted);
  console.log('A_PROMPT_HIDDEN_AFTER_CLICK', st.promptHidden);
  console.log('A_CONSOLE_ERRORS', A.cerr.length, JSON.stringify(A.cerr.slice(0, 4)));
  console.log('A_PAGE_ERRORS', A.perr.length, JSON.stringify(A.perr.slice(0, 4)));
  console.log('B_CONSOLE_ERRORS', B.cerr.length);
  await browser.close();
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
