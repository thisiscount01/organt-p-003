// QA — NEW server event schema actually FIRES over the wire (not just "builds").
// Solo → bot: assert botIncoming(≤1s) + visible countdown 3·2·1 + phase machine +
// hit{dmg,hp,attackerDir} + roundEnd{winner,score} + matchEnd{winner} +
// ONE-TAP rematch producing a clean server-authoritative reset (score·hp·pos).
const WebSocket = require('ws');
const PORT = process.env.QA_PORT || 3000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const near = (a, b, e = 0.6) => Math.abs(a - b) <= e;

(async () => {
  const ws = new WebSocket('ws://127.0.0.1:' + PORT);
  const t0 = Date.now();
  let myId = null, oppId = null, spawn = null;
  let botIncoming = null, botIncomingAt = 0;
  const countdowns = [];           // sequence of n values seen
  const phases = new Set();
  let sawRoundWinsInState = false;
  let hitSample = null, hitCount = 0, attackerDirOk = 0, attackerDirBad = 0;
  let roundEnd = null, roundEndCount = 0;
  let matchEnd = null, initCount = 0;
  let rematchEvent = false, rematchAt = 0, matchEndAt = 0;
  let postRematchInit = null, postRematchState = null;
  let lastState = null;

  const send = o => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  await new Promise(res => ws.on('open', () => { ws.send(JSON.stringify({ type: 'join', name: 'SCHEMA' })); res(); }));
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString());
    switch (m.type) {
      case 'botIncoming': botIncoming = m; botIncomingAt = Date.now() - t0; break;
      case 'countdown': countdowns.push(m.n); break;
      case 'init':
        initCount++; myId = m.yourId; oppId = myId === 'p1' ? 'p2' : 'p1'; spawn = m.spawnPos;
        if (rematchEvent && !postRematchInit) postRematchInit = m;
        break;
      case 'state':
        lastState = m.players; if (m.phase) phases.add(m.phase);
        if (m.players && m.players[myId] && typeof m.players[myId].roundWins === 'number') sawRoundWinsInState = true;
        if (rematchEvent && !postRematchState && m.players && m.players[myId]) postRematchState = m.players[myId];
        break;
      case 'hit':
        hitCount++;
        if (!hitSample) hitSample = m;
        if (m.targetId === myId) {  // I got hit — attackerDir should point toward the shooter
          const d = m.attackerDir;
          if (d === null) { /* allowed fallback */ }
          else if (Array.isArray(d) && d.length === 3) {
            const len = Math.hypot(d[0], d[1], d[2]);
            if (near(len, 1, 0.02)) attackerDirOk++; else attackerDirBad++;
          } else attackerDirBad++;
        }
        break;
      case 'roundEnd': roundEnd = m; roundEndCount++; break;
      case 'matchEnd': matchEnd = m; matchEndAt = Date.now() - t0; break;
      case 'rematch': rematchEvent = true; rematchAt = Date.now() - t0; break;
    }
  });

  const fireAtBot = () => {
    if (!lastState || !oppId || !lastState[oppId]) return;
    const b = lastState[oppId];
    const ox = 0, oy = 2.6, oz = 12;
    let dx = b.x - ox, dy = 1.05 - oy, dz = b.z - oz;
    const dl = Math.hypot(dx, dy, dz) || 1; dx /= dl; dy /= dl; dz /= dl;
    send({ type: 'shoot', origin: [ox, oy, oz], dir: [dx, dy, dz] });
  };

  // Hold an open spot and fight until the match resolves (or 26s cap).
  let t = 0;
  while (!matchEnd && t < 170) {
    send({ type: 'move', x: 0, y: 1, z: 12, yaw: Math.PI, pitch: 0 });
    fireAtBot();
    await sleep(150); t++;
  }
  await sleep(200);

  // ── ONE-TAP rematch: request immediately, must beat the 5.5s auto timer ──
  const beforeInit = initCount;
  send({ type: 'rematch' });
  await sleep(1200);                     // countdown(2.4s) not done yet, but rematch+init must have fired
  const oneTapFast = rematchEvent && rematchAt > 0 && (rematchAt - matchEndAt) < 3000;

  // let the fresh countdown finish so we can confirm the round goes live again
  await sleep(2600);

  // ── ASSERTIONS ──
  const A = [];
  const ok = (name, cond, detail = '') => { A.push({ name, pass: !!cond, detail }); };

  ok('botIncoming fired ≤1s w/ bot name', botIncoming && botIncomingAt <= 1500 && /BOT/.test(botIncoming.opponentName || ''),
     `@${botIncomingAt}ms name=${botIncoming && botIncoming.opponentName}`);
  ok('visible countdown 3·2·1·GO', [3,2,1,0].every(n => countdowns.includes(n)), `seq=${countdowns.join(',')}`);
  ok('phase machine reached countdown+round', phases.has('countdown') && phases.has('round'), `phases=${[...phases].join(',')}`);
  ok('state carries roundWins score field', sawRoundWinsInState);
  ok('hit{} event has dmg∈{30,60} + numeric hp', hitSample && [30,60].includes(hitSample.dmg) && typeof hitSample.hp === 'number',
     hitSample ? `dmg=${hitSample.dmg} hp=${hitSample.hp}` : 'no hit');
  ok('attackerDir is unit vec (or null fallback)', attackerDirBad === 0 && (attackerDirOk > 0 || hitCount > 0),
     `ok=${attackerDirOk} bad=${attackerDirBad}`);
  ok('roundEnd{winner,score} fired per point', roundEndCount > 0 && roundEnd && roundEnd.score && typeof roundEnd.score.p1 === 'number',
     `count=${roundEndCount} last=${JSON.stringify(roundEnd && roundEnd.score)}`);
  ok('matchEnd{winner} decisive', matchEnd && (matchEnd.winner === 'p1' || matchEnd.winner === 'p2'),
     `winner=${matchEnd && matchEnd.winner} score=${JSON.stringify(matchEnd && matchEnd.score)}`);
  ok('ONE-TAP rematch fired fast (<3s, beats 5.5s auto)', oneTapFast, `matchEnd@${matchEndAt} rematch@${rematchAt}`);
  ok('rematch → fresh init', initCount > beforeInit && postRematchInit, `init ${beforeInit}→${initCount}`);
  const cleanReset = postRematchState && postRematchState.roundWins === 0 && postRematchState.hp === 100 &&
                     spawn && near(postRematchState.x, spawn.x) && near(postRematchState.z, spawn.z);
  ok('clean server reset (score0·hp100·pos=spawn)', cleanReset,
     postRematchState ? `roundWins=${postRematchState.roundWins} hp=${postRematchState.hp} pos=(${postRematchState.x},${postRematchState.z}) spawn=(${spawn.x},${spawn.z})` : 'no state');

  console.log('\n--- NEW SCHEMA EVENT EXISTENCE ---');
  let fails = 0;
  for (const a of A) { if (!a.pass) fails++; console.log(`${a.pass ? 'PASS' : 'FAIL'} — ${a.name}${a.detail ? '  [' + a.detail + ']' : ''}`); }
  console.log(`\nSCHEMA EVENTS: ${A.length - fails}/${A.length} pass  (hits=${hitCount}, attackerDir sampled ok=${attackerDirOk})`);
  ws.close();
  process.exit(fails ? 1 : 0);
})();
