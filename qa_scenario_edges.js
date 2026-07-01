// QA Edge acceptance — race (concurrent join cancels bot), LOS cover, opponent_left.
const WebSocket = require('ws');
const http = require('http');
const PORT = process.env.QA_PORT || 3000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, m) => { (c ? pass++ : fail++); console.log((c ? 'PASS' : 'FAIL') + ' — ' + m); };

function client(name) {
  const ws = new WebSocket('ws://127.0.0.1:' + PORT);
  const api = { ws, name, id: null, oppName: null, last: {}, events: [], hits: { me: 0, opp: 0 } };
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name })));
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'init') { api.id = m.yourId; api.oppName = m.opponentName; }
    if (m.type !== 'state') api.events.push(m.type);
    if (m.type === 'hit_confirm') { if (m.targetId === api.id) api.hits.me++; else api.hits.opp++; }
    api.last[m.type] = m;
  });
  api.send = o => ws.send(JSON.stringify(o));
  return api;
}
function httpAlive() {
  return new Promise(res => http.get({ host: '127.0.0.1', port: PORT, path: '/health' },
    r => res(r.statusCode)).on('error', () => res(0)));
}

(async () => {
  // ── EDGE 1: RACE — two humans join ~simultaneously, bot timer must be cancelled ──
  console.log('\n=== EDGE 1: concurrent join cancels bot ===');
  const A = client('RACER-A'), B = client('RACER-B');
  await sleep(700);                       // both should pair well before BOT_FILL_MS=4000
  const pairedFast = A.id && B.id && A.oppName === 'RACER-B' && B.oppName === 'RACER-A';
  ok(pairedFast, `paired human-vs-human immediately: A.opp=${A.oppName} B.opp=${B.oppName}`);
  await sleep(4200);                      // wait PAST the bot-fill window
  const noBot = !/BOT/.test(A.oppName || '') && !/BOT/.test(B.oppName || '') &&
                A.events.filter(e => e === 'init').length === 1;
  ok(noBot, `no bot injected after 4s window (A.opp still ${A.oppName}, single init)`);
  A.ws.close(); B.ws.close();
  await sleep(400);

  // ── EDGE 2: LINE OF SIGHT — central pillar (0,2.1,0) blocks; clear lane hits ──
  console.log('\n=== EDGE 2: cover / line-of-sight ===');
  const S1 = client('SHOOTER'), T1 = client('TARGET');
  await sleep(600);
  ok(S1.id && T1.id && !/BOT/.test(S1.oppName || ''), `LOS pair ready (S=${S1.id} T=${T1.id})`);
  // BLOCKED: shooter (-5,0) vs target (5,0) — the straight shot passes through the pillar.
  S1.send({ type: 'move', x: -5, y: 1, z: 0, yaw: 0, pitch: 0 });
  T1.send({ type: 'move', x: 5, y: 1, z: 0, yaw: 0, pitch: 0 });
  await sleep(200);
  let bx = 5, by = 1.05, bz = 0, ox = -5, oy = 2.6, oz = 0;
  let dx = bx - ox, dy = by - oy, dz = bz - oz; let dl = Math.hypot(dx, dy, dz); dx /= dl; dy /= dl; dz /= dl;
  const hitsBefore = S1.hits.opp;
  for (let i = 0; i < 5; i++) { S1.send({ type: 'shoot', origin: [ox, oy, oz], dir: [dx, dy, dz] }); await sleep(190); }
  const blockedHits = S1.hits.opp - hitsBefore;
  ok(blockedHits === 0, `shot through central pillar is BLOCKED (hits=${blockedHits}, expect 0)`);
  // CLEAR: move both into an open lane at x=8 (no obstacles), shooter at z=4.5 firing -z.
  S1.send({ type: 'move', x: 8, y: 1, z: 4.5, yaw: 0, pitch: 0 });
  T1.send({ type: 'move', x: 8, y: 1, z: 0, yaw: 0, pitch: 0 });
  await sleep(200);
  ox = 8; oy = 2.6; oz = 4.5; bx = 8; by = 0.95; bz = 0;
  dx = bx - ox; dy = by - oy; dz = bz - oz; dl = Math.hypot(dx, dy, dz); dx /= dl; dy /= dl; dz /= dl;
  const clearBefore = S1.hits.opp;
  for (let i = 0; i < 4; i++) { S1.send({ type: 'shoot', origin: [ox, oy, oz], dir: [dx, dy, dz] }); await sleep(190); }
  const clearHits = S1.hits.opp - clearBefore;
  ok(clearHits > 0, `clear-lane shot HITS (hits=${clearHits}, expect >0) — cover is the differentiator`);
  S1.ws.close(); T1.ws.close();
  await sleep(400);

  // ── EDGE 3: opponent_left — closing one ws notifies the other; server survives ──
  console.log('\n=== EDGE 3: opponent_left + server survives ===');
  const E = client('STAYER'), F = client('LEAVER');
  await sleep(600);
  ok(E.id && F.id && !/BOT/.test(E.oppName || ''), `pair ready (E=${E.id} F=${F.id})`);
  F.ws.close();                            // opponent disconnects mid-match
  await sleep(500);
  ok(E.last.opponent_left != null, `remaining player received opponent_left: ${!!E.last.opponent_left}`);
  const alive1 = await httpAlive();
  ok(alive1 === 200, `server still alive after disconnect (/health=${alive1})`);
  // And a brand-new solo can still join (server not wedged)
  const G = client('AFTER');
  await sleep(600);
  ok(G.events.includes('waiting'), `new client still gets 'waiting' after the disconnect (events=${G.events.join(',')})`);
  E.ws.close(); G.ws.close();
  await sleep(300);
  const alive2 = await httpAlive();
  ok(alive2 === 200, `server alive at end (/health=${alive2})`);

  console.log('\nEDGES RESULT: ' + pass + ' pass / ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
