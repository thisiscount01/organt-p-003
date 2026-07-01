'use strict';
/* ════════════════════════════════════════════════════════════════════════════
 * 1v1 FPS — Authoritative game server
 *   • Static file serving (ES-module-safe MIME types)
 *   • WebSocket netcode (ws)
 *   • Matchmaking: human-vs-human, with an AI-bot fallback so a solo player
 *     who opens the link can PLAY IMMEDIATELY instead of waiting forever.
 *   • Server-authoritative hit detection (ray vs AABB + obstacle line-of-sight)
 *   • Kills, respawn, first-to-N win, auto-rematch
 *
 * Protocol (must match public client index.html):
 *   C→S : join{name} · move{x,y,z,yaw,pitch} · shoot{origin[3],dir[3]}
 *   S→C : waiting · init{yourId,opponentName,maxKills,spawnPos}
 *         state{players:{p1,p2}} · hit_confirm{killerId,targetId,remainHp}
 *         kill{killer,victim,kills} · win{winner} · opponent_left · error{message}
 * ════════════════════════════════════════════════════════════════════════════ */

const http = require('http');
const fs   = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// ─── Tunables ────────────────────────────────────────────────────────────────
const PORT          = process.env.PORT || 3000;
const TICK_HZ       = 30;                 // server simulation / broadcast rate
const TICK_MS       = 1000 / TICK_HZ;
const MAX_KILLS     = 5;                  // first to N wins
const HP_MAX        = 100;
const DMG_BODY      = 30;
const DMG_HEAD      = 60;
const SHOOT_CD_MS   = 170;                // min interval between a player's shots (anti-spam, server-side)
const RESPAWN_MS    = 600;                // matches client death overlay timing
const REMATCH_MS    = 5500;              // auto-restart after a win (matches client countdown)
const BOT_FILL_MS   = 4000;               // wait this long for a human before spawning a bot
const ARENA         = 40;
const HALF          = ARENA / 2;          // 20
const BOUND         = HALF - 0.8;         // player clamp (matches client)
const SHOT_RANGE    = 70;
const SPAWN_P1      = { x: -8, y: 1, z: 0 };
const SPAWN_P2      = { x:  8, y: 1, z: 0 };

// ─── Static obstacles (AABBs) — mirror of the client map for line-of-sight ───
// Each: {minx,maxx,miny,maxy,minz,maxz}.  Used to block shots through cover.
function box(cx, cy, cz, w, h, d) {
  return {
    minx: cx - w / 2, maxx: cx + w / 2,
    miny: cy - h / 2, maxy: cy + h / 2,
    minz: cz - d / 2, maxz: cz + d / 2,
  };
}
const OBSTACLES = [
  box(0, 2.1, 0, 1.4, 4.2, 5.5),                    // central pillar
  box(-6, 1.1,  4.5, 3.2, 2.2, 1.4),                // side crates ×4
  box(-6, 1.1, -4.5, 3.2, 2.2, 1.4),
  box( 6, 1.1,  4.5, 3.2, 2.2, 1.4),
  box( 6, 1.1, -4.5, 3.2, 2.2, 1.4),
  box(-11, 0.55,  3, 2.2, 1.1, 0.5),                // low cover ×4
  box(-11, 0.55, -3, 2.2, 1.1, 0.5),
  box( 11, 0.55,  3, 2.2, 1.1, 0.5),
  box( 11, 0.55, -3, 2.2, 1.1, 0.5),
  box(-3.5, 1.25,  2, 0.5, 2.5, 3.5),               // diagonal mid cover ×2
  box( 3.5, 1.25, -2, 0.5, 2.5, 3.5),
  box(-3, 2.75, -8, 1.0, 5.5, 1.0),                 // round pillars ×4 (approx as boxes)
  box( 3, 2.75,  8, 1.0, 5.5, 1.0),
  box(-3, 2.75,  8, 1.0, 5.5, 1.0),
  box( 3, 2.75, -8, 1.0, 5.5, 1.0),
];

// ─── Ray vs AABB (slab method). Returns entry distance t≥0 or null ───────────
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

// Player hitbox AABB centred on (x,z); body 0.6×1.8×0.6 + head up to y≈2.2
function playerBox(x, z) {
  return { minx: x - 0.32, maxx: x + 0.32, miny: 0, maxy: 2.22, minz: z - 0.32, maxz: z + 0.32 };
}

// Is the straight segment from origin toward target blocked by an obstacle
// before reaching distance `targetDist`?  (line-of-sight test)
function obstacleBlocks(ox, oy, oz, dx, dy, dz, targetDist) {
  for (const b of OBSTACLES) {
    const t = rayAABB(ox, oy, oz, dx, dy, dz, b);
    if (t !== null && t < targetDist - 0.05) return true;
  }
  return false;
}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ════════════════════════════════════════════════════════════════════════════
// GAME
// ════════════════════════════════════════════════════════════════════════════
let gameSeq = 0;

class Game {
  constructor(a, b) {
    this.id = ++gameSeq;
    this.over = false;
    // a → p1, b → p2.  Either may be a Bot (no .ws).
    this.players = {
      p1: this._mkPlayer('p1', a, SPAWN_P1),
      p2: this._mkPlayer('p2', b, SPAWN_P2),
    };
    a.game = this; a.pid = 'p1';
    b.game = this; b.pid = 'p2';

    // Tell each side who they are
    this._send('p1', { type: 'init', yourId: 'p1', opponentName: this.players.p2.name, maxKills: MAX_KILLS, spawnPos: SPAWN_P1 });
    this._send('p2', { type: 'init', yourId: 'p2', opponentName: this.players.p1.name, maxKills: MAX_KILLS, spawnPos: SPAWN_P2 });

    if (this.players.p1.bot) this.players.p1.bot.attach(this, 'p1', 'p2');
    if (this.players.p2.bot) this.players.p2.bot.attach(this, 'p2', 'p1');

    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  _mkPlayer(pid, conn, spawn) {
    return {
      pid,
      conn,                       // Client (has .ws) or Bot wrapper
      bot:  conn.bot || null,
      name: conn.name || (conn.bot ? 'BOT' : '상대방'),
      x: spawn.x, y: spawn.y, z: spawn.z, yaw: 0, pitch: 0,
      hp: HP_MAX, kills: 0, alive: true,
      lastShot: 0,
    };
  }

  _send(pid, obj) {
    const p = this.players[pid];
    if (p && p.conn && p.conn.send) p.conn.send(obj);
  }
  _broadcast(obj) { this._send('p1', obj); this._send('p2', obj); }

  opp(pid) { return pid === 'p1' ? 'p2' : 'p1'; }

  onMove(pid, m) {
    const p = this.players[pid];
    if (!p || !p.alive) return;
    if (typeof m.x === 'number') p.x = clamp(m.x, -BOUND, BOUND);
    if (typeof m.z === 'number') p.z = clamp(m.z, -BOUND, BOUND);
    if (typeof m.y === 'number') p.y = m.y;
    if (typeof m.yaw === 'number') p.yaw = m.yaw;
    if (typeof m.pitch === 'number') p.pitch = m.pitch;
  }

  // shot from `pid` with world origin + normalized dir
  onShoot(pid, origin, dir) {
    if (this.over) return;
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
    // Blocked by cover?
    if (obstacleBlocks(ox, oy, oz, dx, dy, dz, t)) return;

    // Hit! headshot if entry point is in the upper band
    const hitY = oy + dy * t;
    const dmg  = hitY >= 1.55 ? DMG_HEAD : DMG_BODY;
    target.hp  = Math.max(0, target.hp - dmg);

    this._broadcast({ type: 'hit_confirm', killerId: pid, targetId: target.pid, remainHp: target.hp });

    if (target.hp <= 0) this._handleKill(shooter, target);
  }

  _handleKill(killer, victim) {
    killer.kills++;
    victim.alive = false;
    this._broadcast({
      type: 'kill', killer: killer.pid, victim: victim.pid,
      kills: { p1: this.players.p1.kills, p2: this.players.p2.kills },
    });

    if (killer.kills >= MAX_KILLS) { this._win(killer.pid); return; }

    // Respawn the victim after the death animation window
    setTimeout(() => {
      if (this.over) return;
      const sp = victim.pid === 'p1' ? SPAWN_P1 : SPAWN_P2;
      victim.x = sp.x; victim.y = sp.y; victim.z = sp.z;
      victim.yaw = 0; victim.pitch = 0;
      victim.hp = HP_MAX; victim.alive = true;
      if (victim.bot) victim.bot.onRespawn();
    }, RESPAWN_MS);
  }

  _win(winnerPid) {
    if (this.over) return;
    this._broadcast({ type: 'win', winner: winnerPid });
    this.over = true;
    clearInterval(this.timer);
    // Auto-rematch if both sides are still around
    setTimeout(() => this._rematch(), REMATCH_MS);
  }

  _rematch() {
    const p1c = this.players.p1.conn, p2c = this.players.p2.conn;
    const p1Live = this.players.p1.bot || (p1c.ws && p1c.ws.readyState === 1);
    const p2Live = this.players.p2.bot || (p2c.ws && p2c.ws.readyState === 1);
    if (!p1Live || !p2Live) return; // someone left; cleanup already handled by close
    // Reset both players & restart
    this.over = false;
    for (const pid of ['p1', 'p2']) {
      const p = this.players[pid];
      const sp = pid === 'p1' ? SPAWN_P1 : SPAWN_P2;
      Object.assign(p, { x: sp.x, y: sp.y, z: sp.z, yaw: 0, pitch: 0, hp: HP_MAX, kills: 0, alive: true, lastShot: 0 });
      if (p.bot) p.bot.onRespawn();
      this._send(pid, {
        type: 'init', yourId: pid,
        opponentName: this.players[this.opp(pid)].name,
        maxKills: MAX_KILLS, spawnPos: sp,
      });
    }
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  tick() {
    if (this.over) return;
    const dt = TICK_MS / 1000;
    for (const pid of ['p1', 'p2']) {
      const p = this.players[pid];
      if (p.bot && p.alive) p.bot.update(dt);
    }
    this._broadcast({
      type: 'state',
      players: {
        p1: this._snap(this.players.p1),
        p2: this._snap(this.players.p2),
      },
    });
  }

  _snap(p) {
    return { x: +p.x.toFixed(3), y: +p.y.toFixed(3), z: +p.z.toFixed(3), yaw: +p.yaw.toFixed(3), hp: p.hp, kills: p.kills };
  }

  // A human connection dropped
  onLeave(pid) {
    if (this.over && !this.players[this.opp(pid)].bot) { this._cleanup(); return; }
    this.over = true;
    clearInterval(this.timer);
    const oppPid = this.opp(pid);
    if (!this.players[oppPid].bot) this._send(oppPid, { type: 'opponent_left' });
    this._cleanup();
  }

  _cleanup() {
    this.over = true;
    clearInterval(this.timer);
    for (const pid of ['p1', 'p2']) {
      const p = this.players[pid];
      if (p.bot) p.bot.stop();
    }
  }
}

// ════════════════════════════════════════════════════════════════════════════
// BOT — server-side AI opponent so a solo player can actually play
// ════════════════════════════════════════════════════════════════════════════
class Bot {
  constructor(name) {
    this.bot = this;            // marker so Game treats this conn as a bot
    this.name = name;
    this.send = () => {};       // bot ignores outbound messages
    this.game = null;
    this.pid = null; this.foe = null;
    this.aimErr = 0;
    this.reaction = 0;          // accumulates LOS time before bot fires
    this.repathT = 0;
    this.tx = 0; this.tz = 0;   // desired position
    this.lastShotAt = 0;
  }
  attach(game, pid, foe) {
    this.game = game; this.pid = pid; this.foe = foe;
    this._pickTarget();
  }
  onRespawn() { this.reaction = 0; this._pickTarget(); }
  stop() { this.game = null; }

  _self() { return this.game.players[this.pid]; }
  _enemy() { return this.game.players[this.foe]; }

  _pickTarget() {
    const e = this._enemy(); if (!e) return;
    // Strafe to a point at medium range on a random side of the enemy
    const side = Math.random() < 0.5 ? 1 : -1;
    const baseAng = Math.atan2(this._self().z - e.z, this._self().x - e.x);
    const a = baseAng + side * (0.5 + Math.random() * 0.9);
    const dist = 7 + Math.random() * 7;
    this.tx = clamp(e.x + Math.cos(a) * dist, -BOUND, BOUND);
    this.tz = clamp(e.z + Math.sin(a) * dist, -BOUND, BOUND);
    this.repathT = 0.7 + Math.random() * 1.1;
    this.aimErr = (Math.random() - 0.5) * 0.10; // ±~3°
  }

  update(dt) {
    const me = this._self(), e = this._enemy();
    if (!me || !e || !me.alive) return;
    const BOT_SPEED = 4.3;

    // ── Move toward desired strafing point ──
    this.repathT -= dt;
    if (this.repathT <= 0 || (Math.hypot(this.tx - me.x, this.tz - me.z) < 0.6)) this._pickTarget();
    let mvx = this.tx - me.x, mvz = this.tz - me.z;
    const ml = Math.hypot(mvx, mvz);
    if (ml > 0.05) {
      mvx /= ml; mvz /= ml;
      let nx = clamp(me.x + mvx * BOT_SPEED * dt, -BOUND, BOUND);
      let nz = clamp(me.z + mvz * BOT_SPEED * dt, -BOUND, BOUND);
      // Avoid walking inside cover boxes (simple push-out on the central area)
      if (!insideAnyObstacle(nx, nz)) { me.x = nx; me.z = nz; }
      else { this._pickTarget(); }
    }
    me.y = 1;

    // ── Aim toward enemy (yaw smoothing — also drives the visible model) ──
    const ex = e.x - me.x, ez = e.z - me.z;
    const desiredYaw = Math.atan2(-ex, -ez) + this.aimErr; // match client fw=-sin(yaw),-cos(yaw)
    let dyaw = desiredYaw - me.yaw;
    while (dyaw >  Math.PI) dyaw -= Math.PI * 2;
    while (dyaw < -Math.PI) dyaw += Math.PI * 2;
    me.yaw += dyaw * Math.min(1, dt * 7);              // turn speed
    const distH = Math.hypot(ex, ez);

    // ── Actual shot vector: aim straight at the enemy TORSO from the bot eye.
    //    (Eye y≈2.6 sits above the 2.22-tall hitbox, so a flat shot whiffs —
    //     the bot must aim downward. Compute the real 3-D direction to torso.) ──
    const eyeY = me.y + 1.6;                            // 2.6
    const torsoY = 1.05;
    let sx = e.x - me.x, sy = torsoY - eyeY, sz = e.z - me.z;
    const sl = Math.hypot(sx, sy, sz) || 1;
    sx /= sl; sy /= sl; sz /= sl;
    me.pitch = Math.asin(Math.max(-1, Math.min(1, sy))); // cosmetic model tilt

    const aimAng = Math.abs(dyaw);
    const clearLOS = !obstacleBlocks(me.x, eyeY, me.z, sx, sy, sz, sl);

    if (aimAng < 0.16 && clearLOS && distH < SHOT_RANGE) {
      this.reaction += dt;
      const now = Date.now();
      if (this.reaction > 0.28 && now - this.lastShotAt > 320) {
        this.lastShotAt = now;
        // small angular jitter so the bot isn't a perfect laser (beatable)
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

// ════════════════════════════════════════════════════════════════════════════
// CONNECTION (human) wrapper
// ════════════════════════════════════════════════════════════════════════════
class Client {
  constructor(ws) {
    this.ws = ws;
    this.bot = null;
    this.name = '';
    this.game = null;
    this.pid = null;
    this.joined = false;
  }
  send(obj) {
    if (this.ws.readyState === 1) { try { this.ws.send(JSON.stringify(obj)); } catch {} }
  }
}

// ─── Matchmaking ──────────────────────────────────────────────────────────────
let waiting = null;        // a Client waiting for a human opponent
let botFillTimer = null;

function enqueue(client) {
  if (waiting && waiting.ws.readyState === 1) {
    // Pair two humans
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
        new Game(solo, new Bot(botName()));
      }
    }, BOT_FILL_MS);
  }
}

const BOT_NAMES = ['NOVA', 'GHOST', 'RAPTOR', 'VIPER', 'ECHO', 'BLITZ', 'WRAITH', 'HUNTER'];
let botNi = 0;
function botName() { return BOT_NAMES[(botNi++) % BOT_NAMES.length] + '-BOT'; }

function dropWaiting(client) {
  if (waiting === client) {
    waiting = null;
    clearTimeout(botFillTimer); botFillTimer = null;
  }
}

// ════════════════════════════════════════════════════════════════════════════
// HTTP static server
// ════════════════════════════════════════════════════════════════════════════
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
  // Security: never serve server.js / package.json / dotfiles, only known assets
  if (!ALLOWED.has(urlPath)) { res.writeHead(404); res.end('Not found'); return; }
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// WebSocket
// ════════════════════════════════════════════════════════════════════════════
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
    }
  });

  ws.on('close', () => {
    dropWaiting(client);
    if (client.game && client.pid) client.game.onLeave(client.pid);
  });
  ws.on('error', () => {});
});

// Keep-alive ping (Render idles idle sockets)
setInterval(() => {
  wss.clients.forEach((ws) => { if (ws.readyState === 1) { try { ws.ping(); } catch {} } });
}, 25000);

server.listen(PORT, () => {
  console.log(`1v1 FPS server listening on :${PORT}`);
});
