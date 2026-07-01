// QA Existence Test ① — solo -> bot match (~4s) + BIDIRECTIONAL damage.
// Player stands (mostly) still in the open so the bot can hunt+shoot it, while
// also firing back at the bot's live position. Both directions of HP loss must occur.
const WebSocket = require('ws');
const PORT = process.env.QA_PORT || 3000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const ws = new WebSocket('ws://127.0.0.1:' + PORT);
  let myId = null, oppId = null, oppName = null, matchedAt = 0;
  let lastState = null, botHitsMe = 0, myHitsBot = 0, killsByMe = 0, killsOnMe = 0;
  let minMyHp = 100, minBotHp = 100, firstDamageAt = 0;
  const log = [];
  const t0 = Date.now();
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name: 'SOLO' })));
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'waiting') log.push('waiting@' + (Date.now() - t0) + 'ms');
    if (m.type === 'init') { myId = m.yourId; oppId = myId === 'p1' ? 'p2' : 'p1'; oppName = m.opponentName; matchedAt = Date.now() - t0; }
    if (m.type === 'state') lastState = m.players;
    if (m.type === 'hit_confirm') {
      if (!firstDamageAt) firstDamageAt = Date.now() - t0;
      if (m.targetId === myId) { botHitsMe++; minMyHp = Math.min(minMyHp, m.remainHp); }
      if (m.targetId === oppId) { myHitsBot++; minBotHp = Math.min(minBotHp, m.remainHp); }
    }
    if (m.type === 'kill') { if (m.killer === myId) killsByMe++; if (m.victim === myId) killsOnMe++; }
  });

  // Wait through bot-fill window
  await sleep(4600);
  console.log('match: oppName=%s myId=%s  matchedAt=%sms  events=%s', oppName, myId, matchedAt, log.join(' '));

  // Take an open spot well clear of the central pillar and HOLD it (stationary target).
  const MX = 0, MZ = 12;
  // Combat loop ~9s: hold position, fire back at the bot's live torso position.
  for (let i = 0; i < 50; i++) {
    ws.send(JSON.stringify({ type: 'move', x: MX, y: 1, z: MZ, yaw: Math.PI, pitch: 0 }));
    if (lastState && lastState[oppId]) {
      const b = lastState[oppId];
      const ox = MX, oy = 2.6, oz = MZ;          // my eye
      const tx = b.x, ty = 1.05, tz = b.z;        // bot torso
      let dx = tx - ox, dy = ty - oy, dz = tz - oz;
      const dl = Math.hypot(dx, dy, dz) || 1; dx /= dl; dy /= dl; dz /= dl;
      ws.send(JSON.stringify({ type: 'shoot', origin: [ox, oy, oz], dir: [dx, dy, dz] }));
    }
    await sleep(180);
  }

  const matchOk = !!myId && /BOT/.test(oppName || '') && matchedAt <= 7000;
  const within30 = firstDamageAt > 0 && firstDamageAt <= 30000;
  console.log('\n--- Existence Test ① ---');
  console.log('matchedAt=%sms (expect ~4000, <=7000): %s', matchedAt, matchOk ? 'PASS' : 'FAIL');
  console.log('firstDamage@%sms (<=30000): %s', firstDamageAt, within30 ? 'PASS' : 'FAIL');
  console.log('BOT -> ME : hits=%d  minMyHp=%d  killsOnMe=%d  => %s', botHitsMe, minMyHp, killsOnMe,
    (botHitsMe > 0 && minMyHp < 100) ? 'PASS (bot actively damages stationary player)' : 'FAIL');
  console.log('ME -> BOT : hits=%d  minBotHp=%d  killsByMe=%d  => %s', myHitsBot, minBotHp, killsByMe,
    (myHitsBot > 0 && minBotHp < 100) ? 'PASS (player can damage the bot)' : 'FAIL');
  const botKilledMe = killsOnMe > 0;
  console.log('bot PROCESSES stationary player (>=1 kill on me): %s', botKilledMe ? 'PASS' : 'WARN(damaged but no full kill in window)');
  const bidirectional = botHitsMe > 0 && myHitsBot > 0 && minMyHp < 100 && minBotHp < 100;
  console.log('\n① BIDIRECTIONAL ENGAGEMENT: %s', bidirectional && matchOk && within30 ? 'PASS' : 'FAIL');
  ws.close();
  process.exit((bidirectional && matchOk && within30) ? 0 : 1);
})();
