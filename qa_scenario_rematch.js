// QA Existence Test ② — first-to-5 WIN, then REMATCH (re-engagement) on the SOLO journey.
// Verifies the cycle reproduces: match -> combat -> WIN -> (auto rematch) -> fresh init
// (kills reset) -> combat resumes with real damage. A one-time pass is a FAIL.
const WebSocket = require('ws');
const PORT = process.env.QA_PORT || 3000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const ws = new WebSocket('ws://127.0.0.1:' + PORT);
  let myId = null, oppId = null, oppName = null;
  let lastState = null, initCount = 0, winCount = 0, lastWinner = null;
  let round2Damage = 0, killsAtWinSeen = null, killsAfterRematch = null;
  const inits = [];
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name: 'SOLO' })));
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'init') { myId = m.yourId; oppId = myId === 'p1' ? 'p2' : 'p1'; oppName = m.opponentName; initCount++; inits.push(Date.now()); }
    if (m.type === 'state') {
      lastState = m.players;
      // capture ONLY the first state after the rematch init (don't overwrite as round 2 progresses)
      if (winCount >= 1 && initCount >= 2 && killsAfterRematch === null)
        killsAfterRematch = { p1: m.players.p1.kills, p2: m.players.p2.kills };
    }
    if (m.type === 'kill') { /* track via state */ }
    if (m.type === 'win') { winCount++; lastWinner = m.winner; }
    if (m.type === 'hit_confirm' && winCount >= 1 && initCount >= 2) round2Damage++;
  });

  const fireAtBot = () => {
    if (!lastState || !oppId || !lastState[oppId]) return;
    const b = lastState[oppId];
    const ox = 0, oy = 2.6, oz = 12;
    let dx = b.x - ox, dy = 1.05 - oy, dz = b.z - oz;
    const dl = Math.hypot(dx, dy, dz) || 1; dx /= dl; dy /= dl; dz /= dl;
    ws.send(JSON.stringify({ type: 'shoot', origin: [ox, oy, oz], dir: [dx, dy, dz] }));
  };

  await sleep(4600);
  console.log('round1 match: opp=%s myId=%s', oppName, myId);

  // ── Round 1: fight to a WIN (someone reaches 5) ──
  let t = 0;
  while (winCount === 0 && t < 90) {
    ws.send(JSON.stringify({ type: 'move', x: 0, y: 1, z: 12, yaw: Math.PI, pitch: 0 }));
    fireAtBot();
    if (lastState) killsAtWinSeen = { p1: lastState.p1.kills, p2: lastState.p2.kills };
    await sleep(180); t++;
  }
  console.log('round1 result: winCount=%d winner=%s killsAtWin=%j initCount(before rematch)=%d',
    winCount, lastWinner, killsAtWinSeen, initCount);

  // ── Wait for auto-rematch (REMATCH_MS=5500): a fresh init should arrive ──
  const initsBefore = initCount;
  await sleep(7000);
  const rematchInit = initCount > initsBefore;
  console.log('after rematch window: initCount=%d (was %d) -> fresh init: %s | killsAfterRematch=%j',
    initCount, initsBefore, rematchInit ? 'YES' : 'NO', killsAfterRematch);

  // ── Round 2: re-engage, confirm real damage happens again ──
  for (let i = 0; i < 18; i++) {
    ws.send(JSON.stringify({ type: 'move', x: 0, y: 1, z: 12, yaw: Math.PI, pitch: 0 }));
    fireAtBot();
    await sleep(180);
  }

  const won = winCount >= 1 && (lastWinner === 'p1' || lastWinner === 'p2');
  const killsReset = killsAfterRematch && killsAfterRematch.p1 === 0 && killsAfterRematch.p2 === 0;
  const reEngaged = round2Damage > 0;
  console.log('\n--- Existence Test ② ---');
  console.log('reached first-to-5 WIN (winner=%s): %s', lastWinner, won ? 'PASS' : 'FAIL');
  console.log('auto-rematch produced FRESH init: %s', rematchInit ? 'PASS' : 'FAIL');
  console.log('kills RESET to 0 at rematch (%j): %s', killsAfterRematch, killsReset ? 'PASS' : 'FAIL');
  console.log('round-2 RE-ENGAGEMENT produced damage (hits=%d): %s', round2Damage, reEngaged ? 'PASS' : 'FAIL');
  const allOk = won && rematchInit && killsReset && reEngaged;
  console.log('\n② WIN -> REMATCH CYCLE REPRODUCES: %s', allOk ? 'PASS' : 'FAIL');
  ws.close();
  process.exit(allOk ? 0 : 1);
})();
