// Deterministic QA unit test of motion.js
//  (b) stop<=150ms at playable fps, strictly monotone decel, 0 constant-speed glide
//  (f) dt-based: at low fps (0.5-5) velocity is killed within ~1 frame (no fps-proportional drift)
const Motion = require('./motion.js');
function run(fps){
  const dt = 1/fps;
  const st = Motion.createState({pos:{x:0,z:0}});
  for(let t=0;t<1;t+=dt) Motion.integrateLocal(st,{forward:1,strafe:0,yaw:0},dt); // hold W 1s
  const vTop = Math.hypot(st.vel.x,st.vel.z);
  let prev = vTop, glide=0, frames=0, ms=0, nonMono=0, stopped=false, samples=[];
  for(let i=0;i<5000 && !stopped;i++){
    Motion.integrateLocal(st,{forward:0,strafe:0,yaw:0},dt); // release keys
    frames++; ms += dt*1000;
    const v = Math.hypot(st.vel.x,st.vel.z);
    if(samples.length<8) samples.push(+v.toFixed(3));
    if(v>prev+1e-9) nonMono++;                   // speed went UP = not monotone
    if(Math.abs(v-prev)<1e-9 && v>1e-6) glide++; // constant non-zero speed = ice-glide
    if(v===0) stopped=true;
    prev=v;
  }
  return {fps, vTop:+vTop.toFixed(3), frames, ms:+ms.toFixed(1), glide, nonMono, samples};
}
console.log('motion.js CFG: MAX_SPEED~5.0 ACCEL 38 FRICTION_K 20 STOP_SNAP 0.45\n');
let allPass=true;
for(const fps of [60, 30, 5, 1, 0.5]){
  const r = run(fps);
  const playable = fps>=30;
  const monoOK  = r.nonMono===0;
  const glideOK = r.glide===0;
  // playable fps: assert 150ms wall-clock. low fps: assert <=2 frames (no fps-proportional multi-frame glide).
  const frameOK = r.frames<=2;
  const msOK    = r.ms<=150;
  const pass = monoOK && glideOK && (playable ? msOK : frameOK);
  if(!pass) allPass=false;
  console.log(`fps=${fps}\tvTop=${r.vTop}\tstop=${r.frames}frame/${r.ms}ms\tglide=${r.glide}\tnonMono=${r.nonMono}`);
  console.log(`   => monotone:${monoOK?'PASS':'FAIL'} zeroGlide:${glideOK?'PASS':'FAIL'} ` + (playable?`stop<=150ms:${msOK?'PASS':'FAIL'}`:`stops<=2frames(dt-indep):${frameOK?'PASS':'FAIL'}`));
  console.log(`   decel (u/s): ${r.samples.join(', ')} ...`);
}
const vb=Motion.viewBob(123.4, 0);
const vbPass=(vb.x===0&&vb.y===0&&vb.roll===0);
if(!vbPass) allPass=false;
console.log('\nviewBob(speed=0) ->', JSON.stringify(vb), '=> settles to 0 when stationary:', vbPass?'PASS':'FAIL');
console.log('\nMOTION OVERALL:', allPass?'PASS':'FAIL');
