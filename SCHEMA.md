# P-003 FPS 1v1 — Server-authoritative event schema (backend contract)

> Owner: 백엔드 (server.js). Consumers: 프론트(index.html) · 모션(motion.js) · 사운드(audio-manager.js).
> Status: **PROPOSED / implemented in backend draft, pending server.js ownership unblock.**
> All NEW events are **additive** — legacy events (`hit_confirm`, `kill`, `win`) stay emitted so the
> current client keeps working during cutover. New client binds to the richer set below.

## Match state machine (`phase`)
```
waiting ──(opponent found)──► countdown ──(3·2·1 GO)──► round
   ▲                                                      │
   │                              (someone reaches N)     ▼
 rematch ◄──── matchEnd ◄───────────────────────────── (elimination bumps score)
```
`phase ∈ { "waiting", "countdown", "round", "matchEnd" }` — present on every `state` broadcast.
Shots only resolve while `phase === "round"` (pre-round / result-screen shots are ignored, no error).

## C→S (client → server)
| type | payload | notes |
|------|---------|-------|
| `join` | `{name}` | enters matchmaking |
| `move` | `{x,y,z,yaw,pitch}` | clamped to arena |
| `shoot` | `{origin:[x,y,z], dir:[x,y,z]}` | server ray-vs-AABB + LOS; only in `round` |
| `rematch` | `{}` | **one-tap** rematch; valid only at `matchEnd`; short-circuits the auto timer |

## S→C (server → client) — authoritative
| type | payload | when |
|------|---------|------|
| `waiting` | `{}` | solo, waiting for opponent |
| `botIncoming` | `{opponentName, inMs}` | **≤1s after join** — replaces silent spinner; announces incoming bot + when the round starts |
| `init` | `{yourId, opponentName, maxKills, roundsToWin, spawnPos:{x,y,z}, phase}` | match/rematch start (exactly **one per match**). `maxKills===roundsToWin===N` (Best-of-N target) |
| `countdown` | `{n}` | visible pre-round beat; emitted `3 → 2 → 1 → 0`; **n:0 = GO** (round goes live) |
| `state` | `{phase, players:{p1,p2}}` | 30 Hz. Each player: `{x,y,z,yaw,hp,kills,roundWins}` (`kills===roundWins`, running score) |
| `hit_confirm` | `{killerId, targetId, remainHp}` | **legacy**, kept for compat |
| `hit` | `{killerId, targetId, dmg, hp, attackerDir}` | **NEW**. `dmg` 30 body / 60 head. `hp` = target remaining. `attackerDir` see below |
| `kill` | `{killer, victim, kills:{p1,p2}}` | **legacy**, kept. `kills` = roundWins after this elimination |
| `roundEnd` | `{winner, score:{p1,p2}}` | **NEW**. Per-point beat; `winner` = pid who scored; `score` = roundWins |
| `win` | `{winner}` | **legacy**, kept; fires together with `matchEnd` |
| `matchEnd` | `{winner, score:{p1,p2}}` | **NEW**. Decisive result; `phase` → `matchEnd` |
| `rematch` | `{}` | **NEW**. Clean reset is starting; followed by `init` + fresh `countdown` |
| `opponent_left` | `{}` | human opponent disconnected |
| `error` | `{message}` | |

## `attackerDir` convention (for 모션 directional flinch)
- Unit 3-vector in **world space**, pointing **FROM the victim TOWARD the attacker**
  (i.e. "where the shot came from"). Example: attacker to the victim's right ⇒ `attackerDir ≈ [+1,0,0]`.
- Computed server-side from `shotOrigin − victimTorso`, normalized (4-dp). Rounded arrays only.
- **`attackerDir` may be `null`** if degenerate — motion must fall back to a non-directional flinch.
- Suggested motion mapping: knock the view **away** from the attacker (impulse along `−attackerDir`)
  and/or tilt toward it; visual-only, must not desync aim (server yaw/pitch untouched).

## Scoring model (Best-of-N)
- A **point = one elimination**. `roundWins` (== `kills`) is the always-visible score.
- Match target `N = maxKills = roundsToWin` (default **5**, tunable — game designer owns the number).
- First side to `N` points ⇒ `roundEnd` (final point) → `win` + `matchEnd`.
- Between points: instant-ish respawn (`RESPAWN_MS≈600`), continuous flow (no per-point countdown).
- Full visible `countdown` (3·2·1) only at **match start** and **rematch** (the onboarding beats).

## Reset guarantees (server-authoritative, "리셋 없음" fix)
On `rematch` (one-tap OR auto after `REMATCH_MS`), the server clean-resets BOTH players:
`roundWins→0, kills→0, hp→100, pos→spawn, yaw/pitch→0, alive→true, lastShot→0`, cancels all pending
timers, re-emits `init` + a fresh `countdown`. If either side has left, rematch is skipped (no ghost match).

## Onboarding timing (TTFF ≤ 10s)
`join → waiting` → (≤`BOT_FILL_MS`=900ms) `botIncoming` → `init` → `countdown 3·2·1` (~2.4s) →
`round` live at **~3.3s**. No silent gap > ~1s. Two humans present within the window pair instead of a bot.
