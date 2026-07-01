// Verify the browser <script> path: load motion.js with NO module/exports but a
// window global (exactly what index.html provides) and confirm window.Motion works.
const fs = require('fs');
const vm = require('vm');
const src = fs.readFileSync('./motion.js', 'utf8');
const sandbox = { window: {}, globalThis: undefined, console };
sandbox.globalThis = sandbox;            // browsers expose globalThis too
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'motion.js' });

const M = sandbox.window.Motion;
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${l}`); if (!c) fail++; };
ok(!!M, 'window.Motion defined (browser <script> export path)');
ok(M && typeof M.update === 'function', 'window.Motion.update is callable');
if (M) {
  const st = M.createState({ pos: { x: 0, z: 0 }, bound: 19.2 });
  for (let i = 0; i < 18; i++) M.update(st, { forward: 1, yaw: 0 }, 1 / 60);
  const run = st.speed;
  let prev = run, mono = true, stop = null, t = 0;
  for (let i = 0; i < 18; i++) { M.update(st, { forward: 0, yaw: 0 }, 1 / 60); t += 1 / 60; if (st.speed > prev + 1e-9) mono = false; if (st.speed === 0 && stop === null) stop = t; prev = st.speed; }
  ok(Math.abs(run - 5.0) < 1e-6, `runs at MAX_SPEED in browser path (got ${run.toFixed(3)})`);
  ok(mono && stop !== null && stop <= 0.15 + 1e-9, `stops monotonically ≤150ms (stop=${(stop*1000).toFixed(1)}ms)`);
  const b = M.viewBob(2.0, 0);
  ok(b.x === 0 && b.y === 0 && b.roll === 0, 'viewBob zero at rest in browser path');
}
console.log(`  -> ${fail === 0 ? 'BROWSER PATH OK ✓' : fail + ' FAIL ✗'}`);
process.exit(fail ? 1 : 0);
