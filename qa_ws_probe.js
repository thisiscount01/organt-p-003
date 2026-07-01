'use strict';
// Raw WS probe. Usage: node qa_ws_probe.js <wsUrl> [seconds] [nick]
const WebSocket = require('ws');
const url = process.argv[2];
const secs = Number(process.argv[3] || 8);
const nick = process.argv[4] || 'QA_WS';
const T = Date.now(); const ts = () => ((Date.now() - T) / 1000).toFixed(2);
const ws = new WebSocket(url);
ws.on('open', () => { console.log(ts(), 'OPEN -> send join'); ws.send(JSON.stringify({ type: 'join', name: nick })); });
ws.on('message', (d) => {
  let m; try { m = JSON.parse(d.toString()); } catch { return; }
  if (m.type === 'state') return; // too noisy
  console.log(ts(), 'RECV', m.type, m.type === 'init' ? `(opp=${m.opponentName}, you=${m.yourId})` : '');
});
ws.on('error', e => console.log(ts(), 'ERROR', e.message));
ws.on('close', (c) => console.log(ts(), 'CLOSE', c));
setTimeout(() => { console.log(ts(), 'DONE'); ws.close(); process.exit(0); }, secs * 1000);
