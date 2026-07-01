'use strict';
/* Deterministic combat/win/rematch via raw WS against the CORRECT server build.
 * Stationary at spawn (-8,0); aims perfectly at the bot from state frames and
 * fires (respecting 170ms server cooldown). Proves PLAYER->BOT damage (the
 * direction headless aim couldn't land), BOT->PLAYER damage, first-to-5 win,
 * and the auto-rematch loop (a fresh init after the win). */
const WebSocket = require('ws');
const url = process.argv[2] || 'ws://127.0.0.1:3090';
const T = Date.now(); const ts = () => ((Date.now() - T) / 1000).toFixed(2);
const ws = new WebSocket(url);
let myPid = null, foePid = null, lastShot = 0, inits = 0, won = null;
const hits = { toBot: 0, toMe: 0 }, kills = [];
const EYE = [-8, 2.6, 0]; // my fixed eye at spawn p1

function tryShoot(bx, bz) {
  const now = Date.now();
  if (now - lastShot < 175) return;
  lastShot = now;
  const dx = bx - EYE[0], dy = 1.4 - EYE[1], dz = bz - EYE[2];
  const l = Math.hypot(dx, dy, dz) || 1;
  ws.send(JSON.stringify({ type: 'shoot', origin: EYE, dir: [dx / l, dy / l, dz / l] }));
}

ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name: 'QA_WIN' })));
ws.on('message', d => {
  let m; try { m = JSON.parse(d.toString()); } catch { return; }
  if (m.type === 'init') { inits++; myPid = m.yourId; foePid = myPid === 'p1' ? 'p2' : 'p1'; console.log(ts(), `init #${inits} you=${myPid} vs ${m.opponentName}`); }
  else if (m.type === 'state' && m.players && myPid) { const b = m.players[foePid]; if (b && !won) tryShoot(b.x, b.z); }
  else if (m.type === 'hit_confirm') { if (m.killerId === myPid) hits.toBot++; else hits.toMe++; }
  else if (m.type === 'kill') { kills.push(`${m.killer}->${m.victim}`); }
  else if (m.type === 'win') { won = m.winner; console.log(ts(), 'WIN winner=', m.winner, '| kills:', JSON.stringify(kills), '| hits player->bot=', hits.toBot, 'bot->player=', hits.toMe); }
});
ws.on('error', e => console.log(ts(), 'ERR', e.message));

// after a win, keep listening to catch the rematch init (~5.5s later)
setTimeout(() => {
  console.log(ts(), 'FINAL inits=', inits, '(>=2 means rematch fired)', 'won=', won, 'kills=', JSON.stringify(kills), 'hits', JSON.stringify(hits));
  ws.close(); process.exit(0);
}, 40000);
