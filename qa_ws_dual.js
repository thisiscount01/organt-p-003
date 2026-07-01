'use strict';
// Two clients to the same server to test human-pairing path. Usage: node qa_ws_dual.js <wsUrl> [seconds]
const WebSocket = require('ws');
const url = process.argv[2];
const secs = Number(process.argv[3] || 8);
const T = Date.now(); const ts = () => ((Date.now() - T) / 1000).toFixed(2);
function mk(tag, delayMs) {
  setTimeout(() => {
    const ws = new WebSocket(url);
    ws.on('open', () => { console.log(ts(), tag, 'OPEN -> join'); ws.send(JSON.stringify({ type: 'join', name: tag })); });
    ws.on('message', d => { let m; try { m = JSON.parse(d.toString()); } catch { return; } if (m.type === 'state') return;
      console.log(ts(), tag, 'RECV', m.type, m.type === 'init' ? `(opp=${m.opponentName})` : ''); });
    ws.on('error', e => console.log(ts(), tag, 'ERR', e.message));
  }, delayMs);
}
mk('A', 0);
mk('B', 400); // B connects shortly after A -> should pair as two humans
setTimeout(() => { console.log(ts(), 'DONE'); process.exit(0); }, secs * 1000);
