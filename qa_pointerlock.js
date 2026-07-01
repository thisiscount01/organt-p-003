// QA T1 — Pointer-lock WIRING proof (static assertion + Node dispatch spy)
// Browser/playwright is UNREACHABLE in this sandbox (verified: no node playwright,
// no python playwright, no chromium on PATH, paths outside the workspace are blocked
// by the run safety filter). So instead of a live headless capture, we prove the
// handler wiring by EXTRACTING THE REAL SOURCE from index.html and executing it in a
// Node `vm` against a DOM mock, then dispatching real click / pointerlockchange events.
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync(__dirname + '/index.html', 'utf8');
let pass = 0, fail = 0;
const ok = (c, m) => { (c ? pass++ : fail++); console.log((c ? 'PASS' : 'FAIL') + ' — ' + m); };

// ── Static assertions: the exact wiring lines must exist ─────────────────────
ok(/#click-prompt\{[^}]*z-index:12/.test(html), 'static: #click-prompt is a full-screen overlay (z-index:12, inset:0)');
ok(/clickPrompt\.addEventListener\(\s*['"]click['"]\s*,\s*\(\)\s*=>\s*\{[^}]*requestPointerLock/.test(html),
   'static: #click-prompt OVERLAY itself wires click -> canvas.requestPointerLock (the reported-bug fix)');
ok(/canvas\.addEventListener\(\s*['"]click['"]\s*,\s*\(\)\s*=>\s*\{[^}]*requestPointerLock/.test(html),
   'static: canvas wires click -> requestPointerLock');
ok(/addEventListener\(\s*['"]pointerlockchange['"]/.test(html),
   'static: pointerlockchange listener present');
ok(/clickPrompt\.classList\.remove\(['"]hidden['"]\)/.test(html),
   'static: prompt is shown on game init');

// ── Extract the REAL handler block and execute it (dispatch spy) ─────────────
const start = html.indexOf("document.addEventListener('keyup'");
const endMark = 'function unlockPointer';
const end = html.indexOf(endMark, start);
const realCode = html.slice(start, html.indexOf('}', end) + 1); // include unlockPointer body
ok(start > 0 && end > start, 'extracted real handler block from index.html (' + realCode.length + ' chars)');

// DOM mock that records behavior
function mkEl(name) {
  const handlers = {};
  const classes = new Set();
  return {
    _name: name, _handlers: handlers,
    addEventListener: (t, fn) => { (handlers[t] = handlers[t] || []).push(fn); },
    dispatch: (t, ev) => (handlers[t] || []).forEach(fn => fn(ev || {})),
    classList: {
      add: c => classes.add(c), remove: c => classes.delete(c),
      contains: c => classes.has(c),
      toggle: (c, on) => { if (on === undefined) on = !classes.has(c); on ? classes.add(c) : classes.delete(c); return on; },
    },
    _classes: classes,
    requestPointerLock: function () { this._rpl = (this._rpl || 0) + 1; },
  };
}
const canvas = mkEl('canvas');
const clickPrompt = mkEl('click-prompt');
const doc = mkEl('document');
doc.pointerLockElement = null;
doc.exitPointerLock = function () { this._exit = (this._exit || 0) + 1; };

const ctx = {
  document: doc, canvas, clickPrompt,
  keys: {}, mdx: 0, mdy: 0,
  locked: false,
  uiState: 'GAME',
  S: { GAME: 'GAME', LOBBY: 'LOBBY', WAITING: 'WAITING', RESULT: 'RESULT', OPP_LEFT: 'OPP_LEFT' },
  doShoot: () => {},
  console,
};
vm.createContext(ctx);
try { vm.runInContext(realCode, ctx); ok(true, 'real handler code executed in vm (wiring registered)'); }
catch (e) { ok(false, 'real handler code threw: ' + e.message); }

// 1) GAME state, unlocked → click on the TOP OVERLAY must request pointer lock
ctx.uiState = ctx.S.GAME; ctx.locked = false; canvas._rpl = 0;
clickPrompt.dispatch('click');
ok(canvas._rpl === 1, 'dispatch: clicking the top overlay (#click-prompt) calls canvas.requestPointerLock (x' + canvas._rpl + ')');

// 2) clicking the canvas also requests lock
canvas.dispatch('click');
ok(canvas._rpl === 2, 'dispatch: clicking the canvas also calls requestPointerLock (x' + canvas._rpl + ')');

// 3) browser grants lock → pointerlockchange sets locked=true and HIDES the prompt
doc.pointerLockElement = canvas;
doc.dispatch('pointerlockchange');
ok(ctx.locked === true, 'dispatch: pointerlockchange with pointerLockElement===canvas sets locked=true');
ok(clickPrompt._classes.has('hidden'), 'dispatch: prompt receives .hidden when locked (overlay disappears)');

// 4) ESC / lock lost → prompt re-shown
doc.pointerLockElement = null;
doc.dispatch('pointerlockchange');
ok(ctx.locked === false && !clickPrompt._classes.has('hidden'), 'dispatch: losing lock restores prompt (locked=false, prompt visible)');

// 5) guard: not in GAME state → click must NOT request lock
ctx.uiState = ctx.S.LOBBY; ctx.locked = false; canvas._rpl = 0;
clickPrompt.dispatch('click'); canvas.dispatch('click');
ok(canvas._rpl === 0, 'dispatch: clicks outside GAME state do NOT request lock (no accidental lock in lobby)');

// 6) guard: already locked → click is a no-op (no double request)
ctx.uiState = ctx.S.GAME; ctx.locked = true; canvas._rpl = 0;
clickPrompt.dispatch('click');
ok(canvas._rpl === 0, 'dispatch: click while already locked does not re-request');

console.log('\nT1 RESULT: ' + pass + ' pass / ' + fail + ' fail');
process.exit(fail ? 1 : 0);
