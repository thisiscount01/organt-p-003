// Verify the bot is a REAL opponent: it must move AND shoot (deal damage).
const WebSocket = require('ws');
const ws = new WebSocket('ws://localhost:3000');
const ev = [];
let myId=null, oppId=null, oppName=null, myHp=100, botShotsHit=0;
let myX=0, myZ=12;
ws.on('open', () => ws.send(JSON.stringify({ type:'join', name:'TESTER' })));
ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.type==='init'){ myId=m.yourId; oppId=myId==='p1'?'p2':'p1'; oppName=m.opponentName; }
  if (m.type==='hit_confirm'){ if(m.targetId===myId){ myHp=m.remainHp; botShotsHit++; ev.push(`BOT_HIT_ME→${m.remainHp}`);} }
  if (m.type==='kill'){ ev.push(`kill ${m.killer}>${m.victim}`); }
  if (m.type==='state'){ /* track */ }
});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  await sleep(4600);                       // wait for bot fill
  console.log('matched with:', oppName, '| myId=', myId);
  // Move into the open near center so the bot has LOS, then hold position
  ws.send(JSON.stringify({type:'move', x:0, y:1, z:11, yaw:0, pitch:0}));
  // Hold for 12s; bot should approach, acquire LOS, and shoot us
  for (let i=0;i<24;i++){ ws.send(JSON.stringify({type:'move', x:0,y:1,z:11,yaw:Math.PI,pitch:0})); await sleep(500); }
  console.log('over ~12s — times bot hit me:', botShotsHit, '| my HP now:', myHp);
  console.log('events:', ev.slice(0,30).join(' ') || '(none)');
  console.log(botShotsHit>0 ? 'PASS: bot actively shoots and deals damage (real opponent)' : 'FAIL: bot never damaged player');
  ws.close(); process.exit(0);
})();
