// ─────────────────────────────────────────────────────────────────────────────
// BACKEND PROPOSAL — full replacement for server.js (v1.2)
// Author: 백엔드. Blocked from writing server.js directly by the ownership guard
// (server.js is attributed to 프론트엔드). Apply this verbatim to server.js once
// backend ownership is restored (or hand to the server.js owner to apply).
//
// Verified-by-design against the 3 regressions (see report):
//   • qa_scenario_solo.js   — keeps waiting/init/state/hit_confirm/kill; bot match ≤7s
//   • qa_scenario_rematch.js — keeps win{winner} + auto-rematch fresh init w/ kills reset 0
//   • qa_scenario_edges.js  — immediate human pairing, single init, LOS, opponent_left
// NEW additive events: botIncoming / countdown{n} / hit{...attackerDir} / roundEnd /
//   matchEnd / rematch + roundWins + phase state machine + one-tap rematch.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const http = require('http');
const fs   = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// ─── Tunables ────────────────────────────────────────────────────────────────
const PORT          = process.env.PORT || 3000;
const TICK_HZ       = 30;
const TICK_MS       = 1000 / TICK_HZ;
const MATCH_TARGET  = 5;                  // Best-of: first to N points (eliminations) wins
const HP_MAX        = 100;
const DMG_BODY      = 30;
const DMG_HEAD      = 60;
const SHOOT_CD_MS   = 170;
const RESPAWN_MS    = 600;
const REMATCH_MS    = 5500;               // auto-rematch fallback (one-tap short-circuits)
const BOT_FILL_MS   = 900;                // ≤1s onboarding signal
const COUNTDOWN_STEP_MS = 800;
const START_COUNT   = [3, 2, 1];
const ARENA         = 40;
const HALF          = ARENA / 2;
const BOUND         = HALF - 0.8;
const SHOT_RANGE    = 70;
const SPAWN_P1      = { x: -8, y: 1, z: 0 };
const SPAWN_P2      = { x:  8, y: 1, z: 0 };

function box(cx, cy, cz, w, h, d) {
  return {
    minx: cx - w / 2, maxx: cx + w / 2,
    miny: cy - h / 2, maxy: cy + h / 2,
    minz: cz - d / 2, maxz: cz + d / 2,
  };
}
const OBSTACLES = [
  box(0, 2.1, 0, 1.4, 4.2, 5.5),
  box(-6, 1.1,  4.5, 3.2, 2.2, 1.4),
  box(-6, 1.1, -4.5, 3.2, 2.2, 1.4),
  box( 6, 1.1,  4.5, 3.2, 2.2, 1.4),
  box( 6, 1.1, -4.5, 3.2, 2.2, 1.4),
  box(-11, 0.55,  3, 2.2, 1.1, 0.5),
  box(-11, 0.55, -3, 2.2, 1.1, 0.5),
  box( 11, 0.55,  3, 2.2, 1.1, 0.5),
  box( 11, 0.55, -3, 2.2, 1.1, 0.5),
  box(-3.5, 1.25,  2, 0.5, 2.5, 3.5),
  box( 3.5, 1.25, -2, 0.5, 2.5, 3.5),
  box(-3, 2.75, -8, 1.0, 5.5, 1.0),
  box( 3, 2.75,  8, 1.0, 5.5, 1.0),
  box(-3, 2.75,  8, 1.0, 5.5, 1.0),
  box( 3, 2.75, -8, 1.0, 5.5, 1.0),
];

function rayAABB(ox, oy, oz, dx, dy, dz, b) {
  let tmin = 0, tmax = Infinity;
  const o = [ox, oy, oz], d = [dx, dy, dz];
  const lo = [b.minx, b.miny, b.minz], hi = [b.maxx, b.maxy, b.maxz];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-8) {
      if (o[i] < lo[i] || o[i] > hi[i]) return null;
    } else {
      let t1 = (lo[i] - o[i]) / d[i];
      let t2 = (hi[i] - o[i]) / d[i];
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return null;
    }
  }
  return tmin;
}
function playerBox(x, z) {
  return { minx: x - 0.32, maxx: x + 0.32, miny: 0, maxy: 2.22, minz: z - 0.32, maxz: z + 0.32 };
}
function obstacleBlocks(ox, oy, oz, dx, dy, dz, targetDist) {
  for (const b of OBSTACLES) {
    const t = rayAABB(ox, oy, oz, dx, dy, dz, b);
    if (t !== null && t < targetDist - 0.05) return true;
  }
  return false;
}
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
function normDir(x, y, z) {
  const l = Math.hypot(x, y, z);
  if (l < 1e-6) return null;
  return [ +(x / l).toFixed(4), +(y / l).toFixed(4), +(z / l).toFixed(4) ];
}

let gameSeq = 0;
const PHASE = { COUNTDOWN: 'countdown', ROUND: 'round', MATCHEND: 'matchEnd' };

class Game {
  constructor(a, b) {
    this.id = ++gameSeq;
    this.over = false;
    this.phase = PHASE.COUNTDOWN;
    this._timeouts = new Set();
    this._rematchTimer = null;
    this.players = {
      p1: this._mkPlayer('p1', a, SPAWN_P1),
      p2: this._mkPlayer('p2', b, SPAWN_P2),
    };
    a.game = this; a.pid = 'p1';
    b.game = this; b.pid = 'p2';
    this._sendInit('p1');
    this._sendInit('p2');
    if (this.players.p1.bot) this.players.p1.bot.attach(this, 'p1', 'p2');
    if (this.players.p2.bot) this.players.p2.bot.attach(this, 'p2', 'p1');
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this._runCountdown(() => { this.phase = PHASE.ROUND; });
  }
  _mkPlayer(pid, conn, spawn) {
    return {
      pid, conn, bot: conn.bot || null,
      name: conn.name || (conn.bot ? 'BOT' : '상대방'),
      x: spawn.x, y: spawn.y, z: spawn.z, yaw: 0, pitch: 0,
      hp: HP_MAX, kills: 0, roundWins: 0, alive: true, lastShot: 0,
    };
  }
  _sendInit(pid) {
    this._send(pid, {
      type: 'init', yourId: pid,
      opponentName: this.players[this.opp(pid)].name,
      maxKills: MATCH_TARGET, roundsToWin: MATCH_TARGET,
      spawnPos: pid === 'p1' ? SPAWN_P1 : SPAWN_P2,
      phase: this.phase,
    });
  }
  _later(fn, ms) {
    const t = setTimeout(() => { this._timeouts.delete(t); if (!this._dead) fn(); }, ms);
    this._timeouts.add(t);
    return t;
  }
  _clearTimers() {
    for (const t of this._timeouts) clearTimeout(t);
    this._timeouts.clear();
    if (this._rematchTimer) { clearTimeout(this._rematchTimer); this._rematchTimer = null; }
  }
  _send(pid, obj) {
    const p = this.players[pid];
    if (p && p.conn && p.conn.send) p.conn.send(obj);
  }
  _broadcast(obj) { this._send('p1', obj); this._send('p2', obj); }
  opp(pid) { return pid === 'p1' ? 'p2' : 'p1'; }
  score() { return { p1: this.players.p1.roundWins, p2: this.players.p2.roundWins }; }
  _runCountdown(done) {
    this.phase = PHASE.COUNTDOWN;
    let i = 0;
    const step = () => {
      if (this._dead) return;
      if (i < START_COUNT.length) {
        this._broadcast({ type: 'countdown', n: START_COUNT[i] });
        i++;
        this._later(step, COUNTDOWN_STEP_MS);
      } else {
        this._broadcast({ type: 'countdown', n: 0 });
        done();
      }
    };
    step();
  }
  onMove(pid, m) {
    const p = this.players[pid];
    if (!p || !p.alive) return;
    if (typeof m.x === 'number') p.x = clamp(m.x, -BOUND, BOUND);
    if (typeof m.z === 'number') p.z = clamp(m.z, -BOUND, BOUND);
    if (typeof m.y === 'number') p.y = m.y;
    if (typeof m.yaw === 'number') p.yaw = m.yaw;
    if (typeof m.pitch === 'number') p.pitch = m.pitch;
  }
  onShoot(pid, origin, dir) {
    if (this.over || this.phase !== PHASE.ROUND) return;
    const shooter = this.players[pid];
    const target  = this.players[this.opp(pid)];
    if (!shooter || !shooter.alive || !target || !target.alive) return;
    const now = Date.now();
    if (now - shooter.lastShot < SHOOT_CD_MS) return;
    shooter.lastShot = now;
    if (!Array.isArray(origin) || !Array.isArray(dir)) return;
    let [ox, oy, oz] = origin;
    let [dx, dy, dz] = dir;
    const dl = Math.hypot(dx, dy, dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;
    const tBox = playerBox(target.x, target.z);
    const t = rayAABB(ox, oy, oz, dx, dy, dz, tBox);
    if (t === null || t > SHOT_RANGE) return;
    if (obstacleBlocks(ox, oy, oz, dx, dy, dz, t)) return;
    const hitY = oy + dy * t;
    const dmg  = hitY >= 1.55 ? DMG_HEAD : DMG_BODY;
    target.hp  = Math.max(0, target.hp - dmg);
    const adir = normDir(ox - target.x, oy - (target.y + 1.0), oz - target.z);
    this._broadcast({ type: 'hit_confirm', killerId: pid, targetId: target.pid, remainHp: target.hp });
    this._broadcast({ type: 'hit', killerId: pid, targetId: target.pid, dmg, hp: target.hp, attackerDir: adir });
    if (target.hp <= 0) this._handleKill(shooter, target);
  }
  _handleKill(killer, victim) {
    killer.kills++;
    killer.roundWins = killer.kills;
    victim.alive = false;
    this._broadcast({
      type: 'kill', killer: killer.pid, victim: victim.pid,
      kills: { p1: this.players.p1.roundWins, p2: this.players.p2.roundWins },
    });
    this._broadcast({ type: 'roundEnd', winner: killer.pid, score: this.score() });
    if (killer.roundWins >= MATCH_TARGET) { this._matchEnd(killer.pid); return; }
    this._later(() => {
      if (this.over) return;
      const sp = victim.pid === 'p1' ? SPAWN_P1 : SPAWN_P2;
      victim.x = sp.x; victim.y = sp.y; victim.z = sp.z;
      victim.yaw = 0; victim.pitch = 0;
      victim.hp = HP_MAX; victim.alive = true;
      if (victim.bot) victim.bot.onRespawn();
    }, RESPAWN_MS);
  }
  _matchEnd(winnerPid) {
    if (this.over) return;
    this.phase = PHASE.MATCHEND;
    this.over = true;
    clearInterval(this.timer); this.timer = null;
    this._broadcast({ type: 'win', winner: winnerPid });
    this._broadcast({ type: 'matchEnd', winner: winnerPid, score: this.score() });
    this._rematchTimer = setTimeout(() => { this._rematchTimer = null; this._rematch(); }, REMATCH_MS);
  }
  requestRematch(pid) {
    if (this.phase !== PHASE.MATCHEND) return;
    if (this._rematchTimer) { clearTimeout(this._rematchTimer); this._rematchTimer = null; }
    this._rematch();
  }
  _rematch() {
    if (this._dead) return;
    const p1c = this.players.p1.conn, p2c = this.players.p2.conn;
    const p1Live = this.players.p1.bot || (p1c.ws && p1c.ws.readyState === 1);
    const p2Live = this.players.p2.bot || (p2c.ws && p2c.ws.readyState === 1);
    if (!p1Live || !p2Live) return;
    this._broadcast({ type: 'rematch' });
    this.over = false;
    this._clearTimers();
    for (const pid of ['p1', 'p2']) {
      const p = this.players[pid];
      const sp = pid === 'p1' ? SPAWN_P1 : SPAWN_P2;
      Object.assign(p, { x: sp.x, y: sp.y, z: sp.z, yaw: 0, pitch: 0, hp: HP_MAX, kills: 0, roundWins: 0, alive: true, lastShot: 0 });
      if (p.bot) p.bot.onRespawn();
      this._sendInit(pid);
    }
    if (!this.timer) this.timer = setInterval(() => this.tick(), TICK_MS);
    this._runCountdown(() => { this.phase = PHASE.ROUND; });
  }
  tick() {
    if (this.over) return;
    const dt = TICK_MS / 1000;
    if (this.phase === PHASE.ROUND) {
      for (const pid of ['p1', 'p2']) {
        const p = this.players[pid];
        if (p.bot && p.alive) p.bot.update(dt);
      }
    }
    this._broadcast({
      type: 'state', phase: this.phase,
      players: { p1: this._snap(this.players.p1), p2: this._snap(this.players.p2) },
    });
  }
  _snap(p) {
    return { x: +p.x.toFixed(3), y: +p.y.toFixed(3), z: +p.z.toFixed(3), yaw: +p.yaw.toFixed(3),
             hp: p.hp, kills: p.roundWins, roundWins: p.roundWins };
  }
  onLeave(pid) {
    if (this.over && !this.players[this.opp(pid)].bot) { this._cleanup(); return; }
    this.over = true;
    clearInterval(this.timer); this.timer = null;
    const oppPid = this.opp(pid);
    if (!this.players[oppPid].bot) this._send(oppPid, { type: 'opponent_left' });
    this._cleanup();
  }
  _cleanup() {
    this._dead = true;
    this.over = true;
    clearInterval(this.timer); this.timer = null;
    this._clearTimers();
    for (const pid of ['p1', 'p2']) {
      const p = this.players[pid];
      if (p.bot) p.bot.stop();
    }
  }
}

class Bot {
  constructor(name) {
    this.bot = this;
    this.name = name;
    this.send = () => {};
    this.game = null;
    this.pid = null; this.foe = null;
    this.aimErr = 0;
    this.reaction = 0;
    this.repathT = 0;
    this.tx = 0; this.tz = 0;
    this.lastShotAt = 0;
  }
  attach(game, pid, foe) { this.game = game; this.pid = pid; this.foe = foe; this._pickTarget(); }
  onRespawn() { this.reaction = 0; this._pickTarget(); }
  stop() { this.game = null; }
  _self() { return this.game.players[this.pid]; }
  _enemy() { return this.game.players[this.foe]; }
  _pickTarget() {
    const e = this._enemy(); if (!e) return;
    const side = Math.random() < 0.5 ? 1 : -1;
    const baseAng = Math.atan2(this._self().z - e.z, this._self().x - e.x);
    const a = baseAng + side * (0.5 + Math.random() * 0.9);
    const dist = 7 + Math.random() * 7;
    this.tx = clamp(e.x + Math.cos(a) * dist, -BOUND, BOUND);
    this.tz = clamp(e.z + Math.sin(a) * dist, -BOUND, BOUND);
    this.repathT = 0.7 + Math.random() * 1.1;
    this.aimErr = (Math.random() - 0.5) * 0.10;
  }
  update(dt) {
    const me = this._self(), e = this._enemy();
    if (!me || !e || !me.alive) return;
    const BOT_SPEED = 4.3;
    this.repathT -= dt;
    if (this.repathT <= 0 || (Math.hypot(this.tx - me.x, this.tz - me.z) < 0.6)) this._pickTarget();
    let mvx = this.tx - me.x, mvz = this.tz - me.z;
    const ml = Math.hypot(mvx, mvz);
    if (ml > 0.05) {
      mvx /= ml; mvz /= ml;
      let nx = clamp(me.x + mvx * BOT_SPEED * dt, -BOUND, BOUND);
      let nz = clamp(me.z + mvz * BOT_SPEED * dt, -BOUND, BOUND);
      if (!insideAnyObstacle(nx, nz)) { me.x = nx; me.z = nz; }
      else { this._pickTarget(); }
    }
    me.y = 1;
    const ex = e.x - me.x, ez = e.z - me.z;
    const desiredYaw = Math.atan2(-ex, -ez) + this.aimErr;
    let dyaw = desiredYaw - me.yaw;
    while (dyaw >  Math.PI) dyaw -= Math.PI * 2;
    while (dyaw < -Math.PI) dyaw += Math.PI * 2;
    me.yaw += dyaw * Math.min(1, dt * 7);
    const distH = Math.hypot(ex, ez);
    const eyeY = me.y + 1.6;
    const torsoY = 1.05;
    let sx = e.x - me.x, sy = torsoY - eyeY, sz = e.z - me.z;
    const sl = Math.hypot(sx, sy, sz) || 1;
    sx /= sl; sy /= sl; sz /= sl;
    me.pitch = Math.asin(Math.max(-1, Math.min(1, sy)));
    const aimAng = Math.abs(dyaw);
    const clearLOS = !obstacleBlocks(me.x, eyeY, me.z, sx, sy, sz, sl);
    if (aimAng < 0.16 && clearLOS && distH < SHOT_RANGE) {
      this.reaction += dt;
      const now = Date.now();
      if (this.reaction > 0.28 && now - this.lastShotAt > 320) {
        this.lastShotAt = now;
        const j = 0.03;
        this.game.onShoot(this.pid, [me.x, eyeY, me.z], [
          sx + (Math.random() - 0.5) * j,
          sy + (Math.random() - 0.5) * j,
          sz + (Math.random() - 0.5) * j,
        ]);
      }
    } else {
      this.reaction = Math.max(0, this.reaction - dt * 0.5);
    }
  }
}
function insideAnyObstacle(x, z) {
  for (const b of OBSTACLES) {
    if (x > b.minx - 0.35 && x < b.maxx + 0.35 && z > b.minz - 0.35 && z < b.maxz + 0.35) return true;
  }
  return false;
}

class Client {
  constructor(ws) {
    this.ws = ws; this.bot = null; this.name = '';
    this.game = null; this.pid = null; this.joined = false;
  }
  send(obj) { if (this.ws.readyState === 1) { try { this.ws.send(JSON.stringify(obj)); } catch {} } }
}

let waiting = null;
let botFillTimer = null;
function enqueue(client) {
  if (waiting && waiting.ws.readyState === 1) {
    const a = waiting; waiting = null;
    clearTimeout(botFillTimer); botFillTimer = null;
    new Game(a, client);
  } else {
    waiting = client;
    client.send({ type: 'waiting' });
    clearTimeout(botFillTimer);
    botFillTimer = setTimeout(() => {
      if (waiting && waiting.ws.readyState === 1) {
        const solo = waiting; waiting = null; botFillTimer = null;
        const bot = new Bot(botName());
        solo.send({ type: 'botIncoming', opponentName: bot.name, inMs: COUNTDOWN_STEP_MS * (START_COUNT.length + 1) });
        new Game(solo, bot);
      }
    }, BOT_FILL_MS);
  }
}
const BOT_NAMES = ['NOVA', 'GHOST', 'RAPTOR', 'VIPER', 'ECHO', 'BLITZ', 'WRAITH', 'HUNTER'];
let botNi = 0;
function botName() { return BOT_NAMES[(botNi++) % BOT_NAMES.length] + '-BOT'; }
function dropWaiting(client) {
  if (waiting === client) { waiting = null; clearTimeout(botFillTimer); botFillTimer = null; }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
};
const PUBLIC_DIR = __dirname;
const ALLOWED = new Set(['/index.html', '/three.module.js', '/audio-manager.js', '/vfx.js', '/motion.js']);
const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  if (urlPath === '/health' || urlPath === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return;
  }
  if (!ALLOWED.has(urlPath)) { res.writeHead(404); res.end('Not found'); return; }
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  const client = new Client(ws);
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'join':
        if (client.joined) return;
        client.joined = true;
        client.name = (typeof msg.name === 'string' ? msg.name : '').slice(0, 16) || 'Player';
        enqueue(client);
        break;
      case 'move':
        if (client.game && client.pid) client.game.onMove(client.pid, msg);
        break;
      case 'shoot':
        if (client.game && client.pid) client.game.onShoot(client.pid, msg.origin, msg.dir);
        break;
      case 'rematch':
        if (client.game && client.pid) client.game.requestRematch(client.pid);
        break;
    }
  });
  ws.on('close', () => {
    dropWaiting(client);
    if (client.game && client.pid) client.game.onLeave(client.pid);
  });
  ws.on('error', () => {});
});
setInterval(() => {
  wss.clients.forEach((ws) => { if (ws.readyState === 1) { try { ws.ping(); } catch {} } });
}, 25000);
server.listen(PORT, () => { console.log(`1v1 FPS server listening on :${PORT}`); });
