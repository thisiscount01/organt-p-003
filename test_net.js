// Backend netcode verification — drives real ws clients against the live server.
const WebSocket = require('ws');
const HOST = 'ws://localhost:3000';

function client(name) {
  const ws = new WebSocket(HOST);
  const log = [];
  const api = { ws, name, log, id: null, oppName: null, last: {} };
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name })));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'init') { api.id = m.yourId; api.oppName = m.opponentName; }
    if (m.type !== 'state') log.push(m.type + (m.type==='hit_confirm'?`(${m.targetId}→${m.remainHp})`:m.type==='kill'?`(${m.killer}>${m.victim} ${JSON.stringify(m.kills)})`:m.type==='win'?`(${m.winner})`:''));
    api.last[m.type] = m;
  });
  api.send = (o) => ws.send(JSON.stringify(o));
  return api;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  // ── TEST 1: human vs human — hit / kill / win ───────────────────────────────
  console.log('=== TEST 1: human vs human ===');
  const p1 = client('ALPHA');
  const p2 = client('BRAVO');
  await sleep(800);
  console.log('p1.id=%s opp=%s | p2.id=%s opp=%s', p1.id, p1.oppName, p2.id, p2.oppName);
  if (!p1.id || !p2.id) { console.log('FAIL: not matched'); process.exit(1); }

  // Position p1 in front of p2 with clear LOS (both near x=8, along z)
  // p2 stays at spawn (8,1,0); p1 stands at (8,1,4.5) and fires toward -z.
  p1.send({ type: 'move', x: 8, y: 1, z: 4.5, yaw: 0, pitch: 0 });
  p2.send({ type: 'move', x: 8, y: 1, z: 0, yaw: Math.PI, pitch: 0 });
  await sleep(120);

  // dir from p1 eye (8,2.6,4.5) toward p2 torso (8,0.95,0)
  const ox=8, oy=2.6, oz=4.5, tx=8, ty=0.95, tz=0;
  let dx=tx-ox, dy=ty-oy, dz=tz-oz; const dl=Math.hypot(dx,dy,dz); dx/=dl;dy/=dl;dz/=dl;

  let shots = 0;
  while (!p1.last.win && shots < 60) {
    p1.send({ type: 'shoot', origin: [ox, oy, oz], dir: [dx, dy, dz] });
    shots++;
    await sleep(190);
  }
  console.log('shots fired:', shots);
  console.log('p1 events:', p1.log.join(' '));
  console.log('p2 saw kills:', (p2.last.kill ? JSON.stringify(p2.last.kill.kills) : 'none'), '| win:', p1.last.win ? p1.last.win.winner : 'none');
  const win1 = p1.last.win && p1.last.win.winner === 'p1';
  console.log(win1 ? 'PASS: p1 reached 5 kills and won' : 'FAIL: no win');
  p1.ws.close(); p2.ws.close();
  await sleep(300);

  // ── TEST 2: solo player → bot fallback ──────────────────────────────────────
  console.log('\n=== TEST 2: solo → bot fallback ===');
  const solo = client('SOLO');
  // should get 'waiting' first
  await sleep(500);
  console.log('after 0.5s, events:', solo.log.join(' '), '| matched:', !!solo.id);
  // wait past BOT_FILL_MS (4s)
  await sleep(4200);
  console.log('after ~4.7s, id=%s opp=%s', solo.id, solo.oppName);
  const gotBot = solo.id && /BOT/.test(solo.oppName || '');
  console.log(gotBot ? 'PASS: matched with a BOT opponent' : 'FAIL: no bot');

  // Observe bot motion + whether bot can damage the solo player
  const startState = solo.last.state ? JSON.parse(JSON.stringify(solo.last.state.players)) : null;
  // stand still in the open so the bot can find LOS
  solo.send({ type: 'move', x: 0, y: 1, z: 10, yaw: 0, pitch: 0 });
  await sleep(2500);
  const endState = solo.last.state ? solo.last.state.players : null;
  const oppId = solo.id === 'p1' ? 'p2' : 'p1';
  if (startState && endState) {
    const moved = Math.hypot(endState[oppId].x - startState[oppId].x, endState[oppId].z - startState[oppId].z);
    console.log('bot moved (units over 2.5s):', moved.toFixed(2), moved > 0.3 ? 'PASS(bot is active)' : 'WARN(bot idle)');
  }
  console.log('solo events incl. bot combat:', solo.log.join(' ') || '(none yet)');
  solo.ws.close();
  await sleep(300);
  process.exit(0);
})();
