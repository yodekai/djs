// server/game/GameRoom.js — v6
'use strict';
const C      = require('../../shared/constants');
const db     = require('../db');
const Player = require('./Player');
const Bot    = require('./Bot');
const Vault  = require('./Vault');
const Job    = require('./Job');
const { buildWalls, zoneOf, isSafe } = require('./Worldgen');
const { bulletHitsWall, firstWallHit, resolveWalls } = require('./Collision');

class GameRoom {
  constructor(io) {
    this.io = io;
    this.players = new Map();
    this.bullets = [];
    this.walls = buildWalls();
    this.wallsHigh = this.walls.filter(w => !w.low); // grenades ignore low cover, not real walls
    this.chatLog = [];

    this.matches = {};
    for (const key in C.SPAR_ROOMS) {
      this.matches[key] = {
        key, state:'idle', fighters:[], queue:[],
        cdVal:C.COUNTDOWN, cdTimer:1.0,
        matchTimer:0, resultTimer:0,
        lastWinner:null,
        championName:'', championStreak:0,
      };
    }

    this.vehicles = C.VEHICLE.spawn.map((p,i) => ({id:'veh_'+i, x:p.x, y:p.y, homeX:p.x, homeY:p.y, riderId:null, vx:0, vy:0, angle:0, spawnedAt:Date.now()}));

    this.bots = new Map(); // botId -> Bot instance, lives inside a match

    // Hourly PK Arena event — first one starts after the warmup interval
    this.pkEvent = { active:false, endsAt:0, nextAt:Date.now() + (C.PK_EVENT?.intervalMin || 60)*60*1000, scores:{}, names:{} };

    this._spawnRangeDummies();

    this.lobbySeats = [
      ...C.LOBBY.BAR_STOOLS.map((s,i) => ({id:'stool_'+i,    x:s.x,y:s.y, occupant:null, type:'stool',  kind:'lobby'})),
      ...C.LOBBY.BOOTHS.map((s,i)     => ({id:'booth_'+i,    x:s.x,y:s.y, occupant:null, type:'booth',  kind:'lobby'})),
    ];
    this.specSeats = [];
    for (const k in C.SPAR_ROOMS) {
      const r = C.SPAR_ROOMS[k];
      r.specSeats.forEach((s,i) => {
        this.specSeats.push({id:'spec_'+k+'_'+i, x:s.x, y:s.y, occupant:null, sparKey:k, type:'spec', kind:'spec'});
      });
    }
    this.loungeSeats = C.UPPER_LOUNGE.LOUNGE_SEATS.map((s,i) => ({id:'lounge_'+i, x:s.x, y:s.y, occupant:null, type:'lounge', kind:'lounge'}));

    this.vault = new Vault(io);
    this._vaultWall = [{ ...C.VAULT_ZONE.vault }];   // solid tower footprint for player collision
    this.chess = this._initChess();
    this.chessMoveTurn = 'w';
    this.raceMatch = { state:'idle', queue:[], racers:[], startTime:0, finishOrder:[] };

    // Vault coin reward tick
    this.vaultCoinAccum = 0;

    // ── Spawn ambient PK bots (wandering NPCs in PK zone) ──
    this._spawnPkBots(C.WANDER_BOTS ? C.WANDER_BOTS.PK_COUNT : 2);
    if (C.WANDER_BOTS) {
      this._spawnKzWanderers(C.WANDER_BOTS.KILLZONE_COUNT);
      this._spawnVaultBots(C.WANDER_BOTS.VAULT_COUNT);
    }

    this.lastTick = Date.now();
    this.interval = setInterval(() => this._tick(), 1000 / C.TICK_RATE);
    this.flushInterval = setInterval(() => db.flushVaultHoldTime(), 60000);
  }

  destroy() { clearInterval(this.interval); clearInterval(this.flushInterval); }

  addPlayer(sid, profile) {
    if (this.players.size >= C.MAX_PLAYERS) return false;
    const p = new Player(sid, profile);
    this.players.set(sid, p);
    if (p.squadId) {
      const sq = db.getSquad(p.squadId);
      if (sq) p.squadName = sq.name;
    }
    this._broadcastRoom();
    // New client needs the full identity set + full world state (vehicles/vault stream on
    // change only, so a joiner must be given the current values once).
    this._broadcastIdentities(true);
    this._vehHash = new Map();   // force next snapshot to include every vehicle
    this._vaultHash = null;      // ...and the vault
    return true;
  }

  removePlayer(sid) {
    const p = this.players.get(sid); if (!p) return;
    this._idDirty = true;
    if (p.accountEmail) {
      // Persist final state
      const acc = db.getAccount(p.accountEmail);
      if (acc) {
        acc.coins = p.coins;
        acc.wins = p.wins;
        acc.losses = p.losses;
        acc.pkKills = p.pkKills;
        db.saveAccount(p.accountEmail);
      }
    }
    this._freeAnySeat(p);
    if (p.vehicleId) { const v = this.vehicles.find(v => v.id === p.vehicleId); if (v) v.riderId = null; }
    // Remove from race queue / racers
    this.raceMatch.queue = this.raceMatch.queue.filter(id => id !== sid);
    if (this.raceMatch.racers.includes(sid)) {
      this.raceMatch.racers = this.raceMatch.racers.filter(id => id !== sid);
      if (this.raceMatch.racers.length === 0) {
        this.raceMatch.state = 'idle'; this.raceMatch.finishOrder = [];
      }
      this._broadcastRaceState();
    }
    if (p.matchKey) {
      const m = this.matches[p.matchKey];
      if (m) {
        m.fighters = m.fighters.filter(id => id !== sid);
        m.queue = m.queue.filter(id => id !== sid);
        if (m.state === 'fighting' || m.state === 'countdown') this._endMatchByDisconnect(m, sid);
      }
    }
    this.players.delete(sid);
    this._broadcastRoom();
  }

  receiveInput(sid, inp) {
    const p = this.players.get(sid); if (!p) return;
    if (!p.rateCheck('input')) return;
    p.input = {
      dx: Math.max(-1, Math.min(1, Number(inp.dx) || 0)),
      dy: Math.max(-1, Math.min(1, Number(inp.dy) || 0)),
      angle: Number(inp.angle) || 0,
      shoot: !!inp.shoot, reload: !!inp.reload, dash: !!inp.dash,
      weapon: inp.weapon || null,
    };
  }

  receiveChat(sid, text) {
    const p = this.players.get(sid); if (!p) return;
    if (!p.rateCheck('chat')) return;
    if (p.zone.type === 'spar' && p.role === 'fighter') return;
    if (p.zone.type === 'pk' || p.zone.type === 'vault') return;
    const safe = String(text).slice(0,60).replace(/[<>]/g,'').trim();
    if (!safe) return;
    if (safe.toLowerCase() === '2step') {
      p.dancing = true; p.danceTimer = 4;
      p.chatBubble = '*2-steps*'; p.chatTimer = 4;
    } else {
      p.chatBubble = safe; p.chatTimer = 4.5;
    }
    const msg = {name:p.name, text:safe, accentColor:p.accentColor, ts:Date.now()};
    this.chatLog.push(msg);
    if (this.chatLog.length > 60) this.chatLog.shift();
    this.io.emit('chatMsg', msg);
  }

  receiveEmote(sid, key) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    const e = C.EMOTES.find(x => x.key === key);
    if (!e) return;
    if (e.dance) { p.dancing = true; p.danceTimer = 4; }
    p.emote = e; p.emoteTimer = 3;
    p.chatBubble = e.text; p.chatTimer = 3;
  }

  receiveDM(sid, targetId, text) {
    const from = this.players.get(sid), to = this.players.get(targetId);
    if (!from || !to) return;
    if (!from.rateCheck('dm')) return;
    const safe = String(text).slice(0,200).replace(/[<>]/g,'').trim();
    if (!safe) return;
    const msg = {fromId:sid, fromName:from.name, toId:targetId, toName:to.name, text:safe, ts:Date.now()};
    this.io.to(sid).emit('dm', msg);
    this.io.to(targetId).emit('dm', msg);
  }

  updateBio(sid, bio) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    p.bio = String(bio).slice(0,120).replace(/[<>]/g,'');
    if (p.accountEmail) db.updateProfile(p.accountEmail, {bio:p.bio});
  }

  updateAppearance(sid, d) {
    this._idDirty = true;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    const updates = {};
    if (d.gear !== undefined) {
      const g = C.GEAR_LADDER.find(x => x.id === d.gear);
      const ok = g && (
        g.id === 'none' ||
        (g.wins !== undefined && (p.wins || 0) >= g.wins) ||           // win-unlocked
        (g.shopItem && (p.owned || []).includes(g.shopItem))           // shop-bought hat
      );
      if (ok) { p.gear = d.gear; updates.gear = d.gear; }
    }
    // Colors: accept any safe 6-digit hex. (Validating against the palette meant an older
    // cached client silently had every change dropped — the change just never appeared.)
    const hex = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
    if (d.bodyType && (C.BODY_TYPES || []).some(t => t.id === d.bodyType)) { p.bodyType = d.bodyType; updates.bodyType = d.bodyType; }
    if (d.headType && (C.HEAD_TYPES || []).some(t => t.id === d.headType)) { p.headType = d.headType; updates.headType = d.headType; }
    if (hex(d.skinColor))   { p.skinColor = d.skinColor;     updates.skinColor = d.skinColor; }
    if (hex(d.hairColor))   { p.hairColor = d.hairColor;     updates.hairColor = d.hairColor; }
    if (hex(d.bodyColor))   { p.bodyColor = d.bodyColor;     updates.bodyColor = d.bodyColor; }
    if (hex(d.accentColor)) { p.accentColor = d.accentColor; updates.accentColor = d.accentColor; }
    if (p.accountEmail && Object.keys(updates).length) db.updateProfile(p.accountEmail, updates);
  }

  // ── Chess ────────────────────────────────────────────────────
  _initChess() {
    // Standard starting position. board[row][col], row 0 = black back rank.
    const back = ['R','N','B','Q','K','B','N','R'];
    const board = [];
    board.push(back.map(p => 'b' + p));            // row 0 — black back rank
    board.push(Array(8).fill('bP'));               // row 1 — black pawns
    for (let r = 2; r < 6; r++) board.push(Array(8).fill(null));
    board.push(Array(8).fill('wP'));               // row 6 — white pawns
    board.push(back.map(p => 'w' + p));            // row 7 — white back rank
    return board;
  }
  chessReset(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    this.chess = this._initChess(); this.chessMoveTurn = 'w';
    this.io.emit('chessState', {board:this.chess, turn:this.chessMoveTurn});
  }
  _chessLegal(b, fr, fc, tr, tc) {
    const piece = b[fr][fc]; if (!piece) return false;
    if (fr === tr && fc === tc) return false;
    const color = piece[0], type = piece[1];
    const tgt = b[tr][tc];
    if (tgt && tgt[0] === color) return false;               // no friendly capture
    const dr = tr - fr, dc = tc - fc, adr = Math.abs(dr), adc = Math.abs(dc);
    const clear = () => {                                     // path between, exclusive
      const sr = Math.sign(dr), sc = Math.sign(dc);
      let r = fr + sr, c = fc + sc;
      while (r !== tr || c !== tc) { if (b[r][c]) return false; r += sr; c += sc; }
      return true;
    };
    switch (type) {
      case 'P': {
        const dir = color === 'w' ? -1 : 1, start = color === 'w' ? 6 : 1;
        if (dc === 0 && dr === dir && !tgt) return true;                        // step
        if (dc === 0 && dr === 2 * dir && fr === start && !tgt && !b[fr + dir][fc]) return true; // double
        if (adc === 1 && dr === dir && tgt && tgt[0] !== color) return true;    // capture
        return false;
      }
      case 'N': return (adr === 2 && adc === 1) || (adr === 1 && adc === 2);
      case 'B': return adr === adc && clear();
      case 'R': return ((dr === 0) !== (dc === 0)) && clear();
      case 'Q': return ((adr === adc) || ((dr === 0) !== (dc === 0))) && clear();
      case 'K': return adr <= 1 && adc <= 1;
    }
    return false;
  }

  chessMove(sid, {fromR, fromC, toR, toC}) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (![fromR, fromC, toR, toC].every(v => Number.isInteger(v) && v >= 0 && v < 8)) return;
    const piece = this.chess[fromR][fromC]; if (!piece) return;
    const color = piece[0];
    if (color !== this.chessMoveTurn) return;                // must be your turn
    if (!this._chessLegal(this.chess, fromR, fromC, toR, toC)) return; // enforce real rules
    this.chess[toR][toC] = piece;
    this.chess[fromR][fromC] = null;
    // auto-promote pawn reaching the far rank
    if (piece[1] === 'P' && (toR === 0 || toR === 7)) this.chess[toR][toC] = color + 'Q';
    this.chessMoveTurn = color === 'w' ? 'b' : 'w';
    this.io.emit('chessState', {board:this.chess, turn:this.chessMoveTurn, last:{fromR,fromC,toR,toC}});
  }




  _tickWarps() {
    if (!C.PK.vaultWarp || !C.VAULT_ZONE.spawns) return;
    const w = C.PK.vaultWarp;
    for (const [, p] of this.players) {
      if (!p.alive || p.vehicleId || p.matchKey || p.inSeat) continue;
      if (p.x >= w.x && p.x <= w.x + w.w && p.y >= w.y && p.y <= w.y + w.h) {
        // Teleport to vault zone (north entry side)
        const spawns = C.VAULT_ZONE.spawns;
        const sp = spawns[Math.floor(Math.random() * spawns.length)];
        p.x = sp.x; p.y = sp.y;
        p.velX = 0; p.velY = 0;
        this.io.to(p.id).emit('warpFlash');
      }
    }
  }

  // ── Water Race ────────────────────────────────────────────────
  joinRaceQueue(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!C.WATER_RACE) return;
    if (this.raceMatch.queue.includes(sid) || this.raceMatch.racers.includes(sid)) return;
    if (p.matchKey || p.vehicleId || p.inSeat) return;
    this.raceMatch.queue.push(sid);
    this._broadcastRaceState();
    this._tryStartRace();
  }
  leaveRaceQueue(sid) {
    this.raceMatch.queue = this.raceMatch.queue.filter(id => id !== sid);
    this._broadcastRaceState();
  }
  _tryStartRace() {
    if (!C.WATER_RACE) return;
    const R = C.WATER_RACE;
    if (this.raceMatch.state !== 'idle') return;
    const avail = this.raceMatch.queue.filter(sid => { const p = this.players.get(sid); return p; });
    if (avail.length < R.minPlayers) return;
    const take = Math.min(R.maxPlayers, avail.length);
    this.raceMatch.racers = avail.slice(0, take);
    this.raceMatch.queue = this.raceMatch.queue.filter(sid => !this.raceMatch.racers.includes(sid));
    this.raceMatch.racers.forEach((sid, idx) => {
      const p = this.players.get(sid); if (!p) return;
      const lane = R.lanes[idx % R.lanes.length];
      p.x = lane.x; p.y = lane.y;
      p.raceMode = true;
    });
    this.raceMatch.state = 'racing';
    this.raceMatch.startTime = Date.now();
    this.raceMatch.finishOrder = [];
    this._broadcastRaceState();
  }
  _broadcastRaceState() {
    this.io.emit('raceState', {
      state: this.raceMatch.state,
      queueIds: this.raceMatch.queue,
      racerIds: this.raceMatch.racers,
      finishOrder: this.raceMatch.finishOrder,
      timeLeft: this.raceMatch.state === 'racing' ? Math.max(0, C.WATER_RACE.duration - (Date.now() - this.raceMatch.startTime) / 1000) : 0,
    });
  }

  // ── Seats ────────────────────────────────────────────────────
  sitDown(sid, seatId) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    // Find seat in any pool
    let seat = this.lobbySeats.find(s => s.id === seatId)
            || this.specSeats.find(s => s.id === seatId)
            || this.loungeSeats.find(s => s.id === seatId);
    if (!seat || seat.occupant) return;
    // Validate zone
    if (seat.kind === 'lobby' && p.zone.type !== 'lobby') return;
    if (seat.kind === 'spec' && p.zone.type !== 'lobby') return; // spec seats are physically in lobby (south of spar rooms)
    if (seat.kind === 'lounge' && p.zone.type !== 'upper') return;
    this._freeAnySeat(p);
    seat.occupant = sid;
    p.inSeat = true; p.seatId = seatId; p.seatKind = seat.kind;
    p.spectatingSpar = (seat.kind === 'spec') ? seat.sparKey : null;
    p.x = seat.x; p.y = seat.y;
    this._broadcastRoom();
  }

  standUp(sid) { const p = this.players.get(sid); if (!p) return; this._freeAnySeat(p); this._broadcastRoom(); }

  _freeAnySeat(p) {
    if (!p.seatId) { p.inSeat = false; p.spectatingSpar = null; return; }
    for (const pool of [this.lobbySeats, this.specSeats, this.loungeSeats]) {
      const s = pool.find(x => x.id === p.seatId);
      if (s && s.occupant === p.id) { s.occupant = null; break; }
    }
    p.inSeat = false; p.seatId = null; p.seatKind = null; p.spectatingSpar = null;
  }

  // ── Vehicles ─────────────────────────────────────────────────
  _tickVehicles() {
    const now = Date.now();
    const TTL = (C.VEHICLE.ttlMin || 15) * 60 * 1000;
    for (const v of this.vehicles) {
      if (now - v.spawnedAt < TTL) continue;
      if (v.riderId) {
        const rp = this.players.get(v.riderId);
        if (rp) rp.vehicleId = null;
        v.riderId = null;
      }
      v.x = v.homeX; v.y = v.homeY; v.vx = 0; v.vy = 0; v.angle = 0;
      v.spawnedAt = now;
    }
  }

  mountVehicle(sid, vid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (p.vehicleId) return;
    const v = this.vehicles.find(v => v.id === vid);
    if (!v || v.riderId) return;
    if (Math.hypot(p.x - v.x, p.y - v.y) > 50) return;
    v.riderId = sid; p.vehicleId = vid;
  }
  dismountVehicle(sid) {
    const p = this.players.get(sid); if (!p) return;
    if (!p.vehicleId) return;
    const v = this.vehicles.find(v => v.id === p.vehicleId);
    if (v) { v.riderId = null; v.vx = 0; v.vy = 0; }
    p.vehicleId = null;
  }

  // ── Spar queue ───────────────────────────────────────────────
  _spawnRangeDummies() {
    const gr = C.GUN_RANGE; if (!gr || !gr.targets) return;
    gr.targets.forEach((t, i) => {
      const bot = new Bot('lobby', {x:t.x, y:t.y}, 'easy');
      bot.role = 'range-dummy';
      bot.mode = 'dummy';
      bot.matchKey = null;
      bot.maxHP = 100; bot.hp = 100;
      bot.name = 'TARGET';
      bot.weapon = 'pistol';
      this.bots.set(bot.id, bot);
    });
  }
  // A player who is fair game in the open map (killzone) — not in a spar, not in the safe bubble.
  // Solid vault tower — push any entity fully out of its footprint, to the nearest edge.
  // Handles the "center inside the rect" case that the generic circle-rect resolve can't.
  _pushOutOfVault(e) {
    const v = C.VAULT_ZONE.vault, r = C.PLAYER.radius;
    if (e.x > v.x - r && e.x < v.x + v.w + r && e.y > v.y - r && e.y < v.y + v.h + r) {
      const dl = e.x - (v.x - r), dr = (v.x + v.w + r) - e.x;
      const dt = e.y - (v.y - r), db2 = (v.y + v.h + r) - e.y;
      const mn = Math.min(dl, dr, dt, db2);
      if (mn === dl) e.x = v.x - r; else if (mn === dr) e.x = v.x + v.w + r;
      else if (mn === dt) e.y = v.y - r; else e.y = v.y + v.h + r;
    }
  }

  _openWorld(p) {
    return !!p && p.alive && !p.matchKey && !p.inSeat && !p.spectatingSpar && p.zone && p.zone.type !== 'spar' && !isSafe(p.x, p.y);
  }

  // Grant XP and announce rank-ups.
  _awardXp(p, amount) {
    if (!p || !amount) return;
    const before = C.rankFor(p.xp).level;
    p.xp = (p.xp || 0) + amount;
    if (p.accountEmail) db.incrementStat(p.accountEmail, 'xp', amount);
    const after = C.rankFor(p.xp);
    if (after.level > before) {
      this.io.to(p.id).emit('rankUp', { rank: after });
      this.io.emit('chat', { system:true, text:`★ ${p.name} reached ${after.name}!`, color: after.color });
    }
  }

  // Cyber-shield (Aegis) and Dual-Saber deflection. Returns true if the victim deflects the
  // incoming bullet (no damage). Aegis: every 5th hit (a Peter Thiel counts as 2.5, so every
  // 2nd sniper shot). Saber: deflects any bullet arriving from the front arc.
  _deflectsBullet(p, b) {
    if (!p || !b) return false;
    if (p.weapon === 'aegis') {
      const w = C.WEAPONS.aegis;
      const need = w.shieldEvery || 5;
      // Peter Thiel rounds charge the shield faster (2 sniper shots trip it)
      p._shieldAccum = (p._shieldAccum || 0) + (b.weapon === 'sniper' ? need / 2 : 1);
      if (p._shieldAccum >= need) { p._shieldAccum = 0; return true; }
      return false;
    }
    if (p.weapon === 'saber') {
      // Deflect if the player is facing toward the incoming round (front arc).
      const toBullet = Math.atan2(b.y - p.y, b.x - p.x);
      const d = Math.atan2(Math.sin(p.angle - toBullet), Math.cos(p.angle - toBullet));
      return Math.abs(d) < 1.35;   // ~±77° front arc
    }
    return false;
  }

  // Vampire lifesteal — heal the shooter a subtle amount of the damage dealt.
  _lifesteal(b, dmg) {
    const w = C.WEAPONS[b.weapon];
    if (!w || !w.lifesteal) return;
    const shooter = this.players.get(b.ownerId);
    if (!shooter || !shooter.alive) return;
    const heal = Math.round(dmg * w.lifesteal);
    shooter.hp = Math.min(shooter.maxHP, shooter.hp + heal);
    if (heal > 0) this.io.to(shooter.id).emit('lifesteal', { amount: heal });
  }

  // On a confirmed hit: Leech steals ammo back; Tempo builds its fire-rate streak.
  _onWeaponHit(b) {
    const w = C.WEAPONS[b.weapon];
    if (!w) return;
    const shooter = this.players.get(b.ownerId);
    if (!shooter) return;
    if (w.ammoSteal) {
      shooter.ammo = Math.min(w.magazine, (shooter.ammo || 0) + w.ammoSteal);
      this.io.to(shooter.id).emit('ammoLeech', { ammo: shooter.ammo });
    }
    if (w.tempo) {
      shooter._tempoStacks = Math.min(20, (shooter._tempoStacks || 0) + 1);
      shooter._tempoPending = Math.max(0, (shooter._tempoPending || 0) - 1);
      this.io.to(shooter.id).emit('tempo', { stacks: shooter._tempoStacks });
    }
  }

  // Scrambler — briefly invert the victim's movement input.
  _applyScramble(b, victim) {
    const w = C.WEAPONS[b.weapon];
    if (!w || !w.scramble || !victim) return;
    victim._scrambleUntil = Date.now() + w.scramble * 1000;
    if (victim.id) this.io.to(victim.id).emit('scrambled', {});
  }

  // Shoulder turret — ALWAYS ON while the Sentinel is equipped. It independently acquires the
  // nearest valid enemy in range and fires on its own, so you fight with your hand gun while
  // it chips away. It cannot be aimed, has its own spread, and needs a brief warmup on a new
  // target, which is what keeps the combo strong rather than oppressive.
  _tickTurrets(dt) {
    for (const [, p] of this.players) {
      // Any weapon whose def carries an always-on turret (Sentinel, Siphon).
      const wdef = C.WEAPONS[p.weapon];
      if (!wdef?.turret?.alwaysOn || !p.alive || p.inSeat) { p._turretTarget = null; continue; }
      // Never fire before the bell — no shooting during a spar countdown / round break.
      if (p.matchKey) {
        const ms = this.matches[p.matchKey]?.state;
        if (ms !== 'fighting') { p._turretTarget = null; p._turretWarm = 0; continue; }
      }
      const T = wdef.turret;
      p._turretCd = (p._turretCd || 0) - dt;

      // acquire nearest valid enemy
      let best = null, bd = T.range * T.range;
      const consider = (e) => {
        if (!e || !e.alive || e.id === p.id) return;
        const dx = e.x - p.x, dy = e.y - p.y, d2 = dx*dx + dy*dy;
        if (d2 >= bd) return;
        // don't shoot through walls
        if (bulletHitsWall(p.x, p.y, e.x, e.y, this.walls) !== null) return;
        bd = d2; best = e;
      };
      for (const [, o] of this.players) { if (this._combatValid(p, o).ok) consider(o); }
      for (const [, bot] of this.bots) {
        const sameMatch = bot.matchKey && bot.matchKey === p.matchKey;
        const openWorld = !p.matchKey && (p.zone.type === 'pk' || p.zone.type === 'vault' || p.zone.type === 'lobby');
        if (sameMatch || (openWorld && this._openWorld(p))) consider(bot);
      }

      // warmup when switching targets — no instant snap onto a new face
      if (!best) { p._turretTarget = null; p._turretWarm = 0; continue; }
      if (p._turretTarget !== best.id) { p._turretTarget = best.id; p._turretWarm = T.warmup; }
      if (p._turretWarm > 0) { p._turretWarm -= dt; continue; }
      if (p._turretCd > 0) continue;

      p._turretCd = 1 / T.rate;
      const base = Math.atan2(best.y - p.y, best.x - p.x);
      const ang = base + (Math.random()*2 - 1) * T.spread;
      // muzzle sits on the shoulder, offset perpendicular to the aim
      const ox = Math.cos(base + Math.PI/2) * 7, oy = Math.sin(base + Math.PI/2) * 7;
      this.bullets.push({
        id: (this._turretBid = (this._turretBid || 0) + 1) + 900000, ownerId: p.id,
        x: p.x + ox + Math.cos(ang) * 10, y: p.y + oy + Math.sin(ang) * 10,
        vx: Math.cos(ang) * 1250, vy: Math.sin(ang) * 1250,
        damage: T.damage, lifetime: C.BULLET_LIFETIME, weapon: p.weapon === 'siphon' ? 'siphon_shot' : 'turret_shot',
        bouncesLeft: 0, ignoreRect: null, age: 0,
      });
      this.io.emit('turretFire', { id: p.id, x: Math.round(p.x + ox), y: Math.round(p.y + oy), a: Math.round(ang*100)/100, s: p.weapon === 'siphon' ? 1 : 0 });
    }
  }

  // A Tempo round that expired/hit a wall = a miss → reset the streak.
  _onWeaponMiss(b) {
    const w = C.WEAPONS[b.weapon];
    if (!w || !w.tempo) return;
    const shooter = this.players.get(b.ownerId);
    if (!shooter) return;
    shooter._tempoPending = Math.max(0, (shooter._tempoPending || 0) - 1);
    if (shooter._tempoStacks) {
      shooter._tempoStacks = 0;
      this.io.to(shooter.id).emit('tempo', { stacks: 0 });
    }
  }

  // Cryo slow — briefly reduce the victim's move speed.
  _applySlow(b, victim) {
    const w = C.WEAPONS[b.weapon];
    if (!w || !w.slow || !victim) return;
    victim._slowUntil = Date.now() + w.slow.duration * 1000;
    victim._slowFactor = w.slow.factor;
    if (victim.id) this.io.to(victim.id).emit('slowed', {});
  }

  _inGunRange(x, y) {
    const gr = C.GUN_RANGE; if (!gr) return false;
    return x >= gr.x && x <= gr.x + gr.w && y >= gr.y && y <= gr.y + gr.h;
  }

  // Personal hover-quad (T) — stainless one-seater; off while seated/queued/fighting.
  toggleHover(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (p.vehicleId) return;                 // not while on a bike
    if (p.role === 'fighter' && p.matchKey) return;  // not mid-spar
    if (p.inSeat) this._freeAnySeat(p);
    p.hover = !p.hover;
  }

  joinQueue(sid, sparKey) {
    const m = this.matches[sparKey]; if (!m) return;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (p.vehicleId) this.dismountVehicle(sid);   // pulling up to a spar on a bike → ditch it
    p.hover = false;                              // hover-quad off when queueing
    const room0 = C.SPAR_ROOMS[sparKey];
    if (room0 && room0.wager) {
      if (!p.accountEmail) { this.io.to(sid).emit('queueBlocked', {msg:'sign in to wager'}); return; }
      const ante = C.WAGER.ante;
      if ((p.coins || 0) < ante) { this.io.to(sid).emit('queueBlocked', {msg:`need ${ante}⌬ to wager`}); return; }
    }
    if (m.queue.includes(sid) || m.fighters.includes(sid)) return;
    const room = C.SPAR_ROOMS[sparKey];
    if (room && room.autoBot && m.state === 'idle') {
      this.joinQueueBot(sid, sparKey, 'medium');
      return;
    }
    m.queue.push(sid);
    this._tryStartMatch(m);
    this._broadcastRoom();
  }
  leaveQueue(sid, sparKey) {
    if (sparKey) { const m = this.matches[sparKey]; if (m) m.queue = m.queue.filter(id => id !== sid); }
    else for (const k in this.matches) this.matches[k].queue = this.matches[k].queue.filter(id => id !== sid);
    this._broadcastRoom();
  }

  _spawnPkBots(n) {
    for (let i = 0; i < n; i++) {
      const sp = C.PK.spawns[i % C.PK.spawns.length];
      const bot = new Bot('pk', sp, 'easy'); // light ambient threat, not a shredder
      bot.matchKey = null;
      bot.mode = 'pk';
      bot.role = 'pk-bot';
      bot.maxHP = 100; bot.hp = 100;
      bot.weapon = ['pistol','smg'][i % 2];
      bot.ammo = C.WEAPONS[bot.weapon].magazine;
      this.bots.set(bot.id, bot);
    }
  }

  _spawnKzWanderers(n) {
    // A handful of light prowlers spread across the map (NOT clumped in PK):
    // showdown/escalator upper area, the vault approach, and the open lobby.
    const spawns = [
      {x:400,  y:1050},  // far upper-left open (away from start + Showdown)
      {x:2300, y:1050},  // far upper-right open
      {x:2350, y:1900},  // lower-right open
      {x:520,  y:1150}, {x:2200, y:1780},
    ];
    for (let i = 0; i < n; i++) {
      const sp = spawns[i % spawns.length];
      const bot = new Bot('lobby', sp, 'easy'); // light — won't shred passers-by
      bot.matchKey = null;
      bot.mode = 'pk';
      bot.role = 'kz-bot';
      bot.homeX = sp.x; bot.homeY = sp.y;   // roam near home, don't all migrate to PK
      bot.maxHP = 90; bot.hp = 90;
      bot.weapon = 'pistol';
      bot.ammo = C.WEAPONS[bot.weapon].magazine;
      this.bots.set(bot.id, bot);
    }
  }

  _spawnVaultBots(n) {
    for (let i = 0; i < n; i++) {
      const v = C.VAULT_ZONE;
      const sp = {x: v.x + 200 + i * 300, y: v.y + 160};
      const bot = new Bot('vault', sp, 'medium'); // guardians, firm but not oppressive
      bot.matchKey = null;
      bot.mode = 'pk';
      bot.role = 'vault-bot';
      bot.maxHP = 130; bot.hp = 130;
      bot.weapon = 'smg';
      bot.ammo = C.WEAPONS[bot.weapon].magazine;
      this.bots.set(bot.id, bot);
    }
  }

  _respawnPkBot(bot) {
    const sp = C.PK.spawns[Math.floor(Math.random() * C.PK.spawns.length)];
    bot.x = sp.x; bot.y = sp.y;
    bot.hp = bot.maxHP; bot.alive = true;
    bot.ammo = C.WEAPONS[bot.weapon].magazine;
    bot.reloading = false;
  }

  joinQueueBot(sid, sparKey, difficulty='medium') {
    const m = this.matches[sparKey]; if (!m) return;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (p.vehicleId) this.dismountVehicle(sid);   // ditch the bike when starting a bot spar
    p.hover = false;
    if (m.state !== 'idle') return;
    if (p.matchKey || p.role === 'fighter') return;
    // Elite bot for the bigger/open arenas — pure skill
    if (sparKey === 'grand') difficulty = 'hard';
    if (sparKey === 'wager' || sparKey === 'showdown') difficulty = 'hard';
    const room = C.SPAR_ROOMS[sparKey];
    // Remove from any queues + free seat/vehicle, set up as fighter at spawn[0]
    for (const k in this.matches) this.matches[k].queue = this.matches[k].queue.filter(id => id !== sid);
    this._freeAnySeat(p);
    if (p.vehicleId) { const v = this.vehicles.find(v => v.id === p.vehicleId); if (v) v.riderId = null; p.vehicleId = null; }
    p.matchKey = sparKey;
    p.role = 'fighter';
    p.resetHealth(room.maxHP, true);
    p.x = room.spawn[0].x; p.y = room.spawn[0].y;

    // How many bots to fill, by mode
    let botCount = 1, fighters = [sid];
    if (sparKey === 'twos')          botCount = 3;   // you + 1 bot ally vs 2 bots
    else if (sparKey === 'arena')    botCount = 3;   // FFA: you + 3 bots
    else if (sparKey === 'showdown') botCount = 4;   // FFA: you + 4 bots
    for (let i = 0; i < botCount; i++) {
      const sp = room.spawn[(i + 1) % room.spawn.length];
      const bot = new Bot(sparKey, sp, difficulty);
      bot.maxHP = room.maxHP; bot.hp = room.maxHP;
      this.bots.set(bot.id, bot);
      fighters.push(bot.id);
    }
    m.fighters = fighters;
    m.isBot = true;   // practice match — no coins, no win/loss stats
    m.bestOf = room.bestOf || 1; m.roundNum = 1; m.rounds = {}; m.wager = false; m.pot = 0; m.ante = 0;
    m.fighters.forEach(id => { m.rounds[id] = 0; });
    this._startCountdown(m);
    this._broadcastRoom();
  }

  unstickMe(sid) {
    const p = this.players.get(sid); if (!p) return;
    if (!p.rateCheck('action')) return;
    if (p.matchKey || p.role === 'fighter') return; // can't unstick out of match
    if (p.vehicleId) {
      const v = this.vehicles.find(v => v.id === p.vehicleId);
      if (v) v.riderId = null;
      p.vehicleId = null;
    }
    this._freeAnySeat(p);
    // Always return to START (the lobby spawn), no matter where you are.
    const sa = C.LOBBY.SPAWN_AREA;
    p.x = sa.x + sa.w / 2; p.y = sa.y + sa.h / 2;
    p.velX = 0; p.velY = 0;
    if (p.hp <= 0) { p.hp = p.maxHP; p.alive = true; }
    this.io.to(sid).emit('chat', {system:true, text:'↩ Returned to start.', color:'#cfe6f0'});
    return;
  }

  _unstickOLD(sid) {
    const p = this.players.get(sid);
    // Teleport to nearest safe spot of current zone
    let target = null;
    if (p.zone.type === 'spar') {
      // push to just outside south of that spar room
      const r = p.zone.room;
      target = {x: r.x + r.w/2, y: r.y + r.h + 40};
    } else if (p.zone.type === 'pk') {
      const sp = C.PK.spawns[0]; target = {x:sp.x, y:sp.y};
    } else if (p.zone.type === 'vault') {
      const sp = C.VAULT_ZONE.spawns[0]; target = {x:sp.x, y:sp.y};
    } else if (p.zone.type === 'upper') {
      target = {x:C.UPPER_LOUNGE.SPAWN.x, y:C.UPPER_LOUNGE.SPAWN.y};
    } else {
      // lobby default: center of spawn area
      const a = C.LOBBY.SPAWN_AREA;
      target = {x:a.x + a.w/2, y:a.y + a.h/2};
    }
    p.x = target.x; p.y = target.y;
    p.hp = p.maxHP; // restore HP for safety in case stuck in unsafe spot
  }


  giftCoins(sid, targetId, amount) {
    const sender = this.players.get(sid);
    const target = this.players.get(targetId);
    if (!sender || !target || sender === target) return;
    if (!sender.rateCheck('action')) return;
    if (!sender.accountEmail || !target.accountEmail) {
      this.io.to(sid).emit('tradeResult', {ok:false, msg:'both must be signed in'});
      return;
    }
    const amt = Math.max(1, Math.min(100000, Math.floor(amount)));
    if (sender.coins < amt) {
      this.io.to(sid).emit('tradeResult', {ok:false, msg:'not enough coins'});
      return;
    }
    // Both must be in trade room
    const tr = C.TRADE_ROOM;
    if (!tr) { this.io.to(sid).emit('tradeResult', {ok:false, msg:'trade unavailable'}); return; }
    const inTrade = (p) => p.x >= tr.x && p.x <= tr.x + tr.w && p.y >= tr.y && p.y <= tr.y + tr.h;
    if (!inTrade(sender) || !inTrade(target)) {
      this.io.to(sid).emit('tradeResult', {ok:false, msg:'both must be in the trade room'});
      return;
    }
    const sc = db.adjustCoins(sender.accountEmail, -amt);
    const tc = db.adjustCoins(target.accountEmail, +amt);
    if (sc === false || tc === false) {
      this.io.to(sid).emit('tradeResult', {ok:false, msg:'transfer failed'});
      return;
    }
    sender.coins = sc; target.coins = tc;
    this.io.to(sid).emit('tradeResult', {ok:true, msg:`sent ${amt} ⌬ to ${target.name}`});
    this.io.to(targetId).emit('tradeResult', {ok:true, msg:`received ${amt} ⌬ from ${sender.name}`});
  }

  // Fill a Showdown/Arena with the waiting humans + bots so nobody plays alone.
  // Mixed (bot-containing) matches are practice — no coin reward (prevents farming).
  // Player in a partial queue hits START → fill the rest with bots and go.
  // For 2v2 this splits queued humans across OPPOSITE teams (play each other),
  // while the existing VS BOTS button remains "you + bot ally vs bot team".
  sparForceStart(sid, sparKey) {
    const m = this.matches[sparKey]; if (!m || m.state !== 'idle') return;
    const room = C.SPAR_ROOMS[sparKey]; if (!room) return;
    if (!(room.showdown || sparKey === 'arena' || sparKey === 'twos')) return;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!m.queue.includes(sid)) return;               // only queued players can start it
    const humans = m.queue.filter(id => { const pl = this.players.get(id); return pl && !pl.matchKey; });
    if (humans.length < 1) return;
    const target = room.showdown ? 5 : 4;
    this._startArenaFill(m, humans, target);
  }

  _startArenaFill(m, humans, target) {
    if (m.state !== 'idle') return;
    const room = C.SPAR_ROOMS[m.key];
    // Slot order: for 2v2, seat humans across teams first (0,2 then 1,3) so two
    // queued humans face each other; elsewhere seat in order.
    const slotOrder = (m.key === 'twos') ? [0, 2, 1, 3] : [...Array(target).keys()];
    const slots = new Array(target).fill(null);
    humans.slice(0, target).forEach((sid, i) => { slots[slotOrder[i] % target] = sid; });
    const fighters = [];
    for (let idx = 0; idx < target; idx++) {
      let id = slots[idx];
      if (id) {
        const p = this.players.get(id);
        this._freeAnySeat(p);
        if (p.vehicleId) { const v = this.vehicles.find(v => v.id === p.vehicleId); if (v) v.riderId = null; p.vehicleId = null; }
        p.matchKey = m.key; p.role = 'fighter'; p.hover = false; p.resetHealth(room.maxHP, true);
        const sp = room.spawn[idx % room.spawn.length]; p.x = sp.x; p.y = sp.y;
      } else {
        const sp = room.spawn[idx % room.spawn.length];
        const bot = new Bot(m.key, sp, room.showdown ? 'hard' : 'medium');
        bot.maxHP = room.maxHP; bot.hp = room.maxHP;
        bot.matchKey = m.key; bot.role = 'fighter';   // bind to THIS match (targets only match fighters)
        bot.homeX = sp.x; bot.homeY = sp.y;
        this.bots.set(bot.id, bot);
        id = bot.id;
      }
      fighters.push(id);
    }
    m.fighters = fighters;
    m.isBot = true;        // mixed → practice, no reward
    m.queue = m.queue.filter(sid => !fighters.includes(sid));
    m.bestOf = room.bestOf || 1; m.roundNum = 1; m.rounds = {}; m.wager = false; m.pot = 0;
    m.fighters.forEach(id => { m.rounds[id] = 0; });
    this._startCountdown(m);
    this._broadcastRoom();
  }

  _tryStartMatch(m) {
    if (m.state !== 'idle') return;
    const room = C.SPAR_ROOMS[m.key];
    const isShowdown = room.showdown;
    let need;
    if (isShowdown) need = 5;           // full FFA auto-starts (real); fewer → use START (bots fill)
    else if (m.key === 'twos') need = 4;
    else if (m.key === 'arena') need = 4;
    else need = 2;
    const avail = m.queue.filter(sid => { const p = this.players.get(sid); return p && !p.matchKey; });
    if (avail.length >= need) {
      // Showdown: take everyone in queue up to maxPlayers
      const take = isShowdown ? Math.min(room.maxPlayers || 10, avail.length) : need;
      m.fighters = avail.slice(0, take);
      m.isBot = false;
      m.queue = m.queue.filter(sid => !m.fighters.includes(sid));
      // Best-of-3 + wager setup
      m.rounds = {}; m.roundNum = 1; m.bestOf = room.bestOf || 1;
      m.fighters.forEach(id => { m.rounds[id] = 0; });
      m.wager = !!room.wager; m.pot = 0; m.ante = 0;
      if (room.wager) {
        const ante = C.WAGER.ante;
        m.ante = ante;
        for (const sid of m.fighters) {
          const fp = this.players.get(sid);
          if (fp && fp.accountEmail) {
            const c = db.adjustCoins(fp.accountEmail, -ante);
            if (c !== false) { fp.coins = c; m.pot += ante; }
          }
        }
        this.io.emit('wagerStart', {sparKey:m.key, ante, pot:m.pot});
      }
      m.queue = m.queue.filter(sid => !m.fighters.includes(sid));
      m.fighters.forEach((sid, idx) => {
        const p = this.players.get(sid); if (!p) return;
        this._freeAnySeat(p);
        if (p.vehicleId) { const v = this.vehicles.find(v => v.id === p.vehicleId); if (v) v.riderId = null; p.vehicleId = null; }
        p.hover = false;
        p.matchKey = m.key;
        p.role = 'fighter';
        p.resetHealth(room.maxHP, true);
        const sp = room.spawn[idx % room.spawn.length];
        p.x = sp.x; p.y = sp.y;
      });
      this._startCountdown(m);
    }
  }

  _startCountdown(m) {
    m.state = 'countdown';
    m.cdTimer = 2.5; // 2.5-second countdown before the fight begins
    this.io.emit('matchState', {sparKey:m.key, state:'countdown', val:Math.ceil(m.cdTimer)});
  }

  _startFight(m) {
    m.state = 'fighting';
    m.matchTimer = C.MATCH_TIMER;
    this.io.emit('matchState', {sparKey:m.key, state:'fighting'});
  }

  _endMatch(m, winnerSide, reason) {
    m.state = 'result';
    m.resultTimer = 2.2;
    let winnerName = '', winners = [], losers = [];
    const getName = (id) => this.players.get(id)?.name ?? this.bots.get(id)?.name ?? '?';
    if (Array.isArray(winnerSide)) {
      winners = winnerSide;
      losers = m.fighters.filter(id => !winnerSide.includes(id));
      winnerName = getName(winners[0]) + (winners[1] ? ' & ' + getName(winners[1]) : '');
    } else {
      winners = [winnerSide];
      losers = m.fighters.filter(id => id !== winnerSide);
      winnerName = getName(winnerSide);
    }
    const sparRoom = C.SPAR_ROOMS[m.key];
    const isPractice = !!m.isBot;
    const winReward = sparRoom?.showdown ? (sparRoom.prize || C.ECONOMY.SHOWDOWN_WIN) : C.ECONOMY.SPAR_WIN;
    for (const wid of winners) {
      const wp = this.players.get(wid);
      if (wp) {
        if (!isPractice) {
          wp.wins++; wp.streak++;
          if (wp.streak > m.championStreak) { m.championStreak = wp.streak; m.championName = wp.name; }
          if (wp.accountEmail) {
            if (!m.wager) {           // wager wins are paid via the pot, not the flat reward
              const c = db.adjustCoins(wp.accountEmail, winReward);
              if (c !== false) wp.coins = c;
            }
            db.incrementStat(wp.accountEmail, 'wins', 1);
          }
          this._questProgress(wp, 'spar_win', 1);
          if (sparRoom?.showdown) this._questProgress(wp, 'showdown_top3', 1);
          this._awardXp(wp, sparRoom?.showdown ? C.XP_AWARDS.SHOWDOWN_WIN : C.XP_AWARDS.SPAR_WIN);
        }
      }
    }
    for (const lid of losers) {
      const lp = this.players.get(lid);
      if (lp && !isPractice) {
        lp.losses++; lp.streak = 0;
        if (lp.accountEmail) db.incrementStat(lp.accountEmail, 'losses', 1);
      }
    }
    this.io.emit('matchResult', {sparKey:m.key, winnerName, winners, losers, reason, practice:isPractice, wager:!!m.wager, pot:m.pot||0});
    // Wager payout — winner takes the full pot (their ante was deducted at start)
    if (m.wager && !isPractice && (m.pot || 0) > 0) {
      const wid = winners[0];
      const wp = this.players.get(wid);
      if (wp && wp.accountEmail) {
        const c = db.adjustCoins(wp.accountEmail, m.pot);
        if (c !== false) wp.coins = c;
      }
      m.pot = 0;
    }
    if (!isPractice) this._resolveBets(m, winners);
    setTimeout(() => {
      for (const sid of m.fighters) {
        // Remove bot
        if (this.bots.has(sid)) { this.bots.delete(sid); continue; }
        const p = this.players.get(sid);
        // Only reposition players who are STILL in this match (survivors). Anyone who died
        // and was already ejected (matchKey cleared) is left where they are — no yanking back.
        if (p && p.matchKey === m.key) {
          p.matchKey = null; p.role = 'free';
          const r = C.SPAR_ROOMS[m.key];
          const qm = r.queueMarker;
          p.x = qm.x; p.y = qm.y + 24;
          p.hp = p.maxHP = C.PLAYER.maxHP;
          p.alive = true;
        }
      }
      m.fighters = []; m.state = 'idle'; m.isBot = false;
      m.wager = false; m.pot = 0; m.ante = 0; m.rounds = {}; m.roundNum = 1; m.bestOf = 1;
      this._tryStartMatch(m);
      this._broadcastRoom();
    }, 2200);
  }

  _endMatchByDisconnect(m, leaverId) {
    const remaining = m.fighters.filter(id => id !== leaverId);
    if (!remaining.length) { m.state = 'idle'; m.fighters = []; return; }
    // If only a bot remains, just clean up
    if (remaining.every(id => this.bots.has(id))) {
      for (const id of remaining) this.bots.delete(id);
      m.fighters = []; m.state = 'idle'; return;
    }
    if (m.key === 'twos') {
      const teamA = [m.fighters[0], m.fighters[1]];
      const leftA = teamA.includes(leaverId);
      const winners = leftA ? [m.fighters[2], m.fighters[3]].filter(Boolean) : teamA.filter(id => id !== leaverId);
      this._endMatch(m, winners.length ? winners : [remaining[0]], 'disconnect');
    } else {
      this._endMatch(m, remaining[0], 'disconnect');
    }
  }

  // ── Shop ─────────────────────────────────────────────────────
  purchaseItem(sid, itemId) {
    this._idDirty = true;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    const item = C.SHOP_ITEMS[itemId];
    if (!item) { this.io.to(sid).emit('shopResult',{ok:false, msg:'unknown item'}); return; }
    // Guests shop with session coins/inventory (not persisted).
    if (!p.accountEmail) {
      p.owned = p.owned || [];
      if (p.owned.includes(itemId)) { this.io.to(sid).emit('shopResult',{ok:true, itemId, coins:p.coins, owned:p.owned}); return; }
      if ((p.coins || 0) < item.price) { this.io.to(sid).emit('shopResult',{ok:false, msg:'not enough coins'}); return; }
      p.coins -= item.price;
      p.owned = [...p.owned, itemId];
      this.io.to(sid).emit('shopResult', {ok:true, itemId, coins:p.coins, owned:p.owned});
      return;
    }
    const res = db.purchaseItem(p.accountEmail, itemId, item);
    if (res.ok) {
      p.coins = res.coins;
      p.owned = res.owned;
      this.io.to(sid).emit('shopResult', {ok:true, itemId, coins:p.coins, owned:p.owned});
    } else {
      this.io.to(sid).emit('shopResult', {ok:false, msg:res.msg});
    }
  }

  equipItem(sid, slot, itemId) {
    this._idDirty = true;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail) {
      // guest: session equip
      p.equipped = p.equipped || {};
      p.equipped[slot] = itemId || null;
      this.io.to(sid).emit('equipped', {slot, itemId, equipped:p.equipped});
      return;
    }
    if (db.equipItem(p.accountEmail, itemId, slot)) {
      p.equipped[slot] = itemId || null;
      this.io.to(sid).emit('equipped', {slot, itemId, equipped:p.equipped});
    }
  }

  // ── Squads ───────────────────────────────────────────────────
  squadCreate(sid, name) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail) { this.io.to(sid).emit('squadResult',{ok:false, msg:'sign in to create squad'}); return; }
    if (p.coins < C.ECONOMY.SQUAD_CREATE_COST) { this.io.to(sid).emit('squadResult',{ok:false, msg:'need 200 coins'}); return; }
    const res = db.createSquad(p.accountEmail, name);
    if (res.ok) {
      db.adjustCoins(p.accountEmail, -C.ECONOMY.SQUAD_CREATE_COST);
      p.coins -= C.ECONOMY.SQUAD_CREATE_COST;
      p.squadId = res.squad.id; p.squadName = res.squad.name;
      this.io.to(sid).emit('squadResult', {ok:true, squad:res.squad, coins:p.coins});
    } else {
      this.io.to(sid).emit('squadResult', {ok:false, msg:res.msg});
    }
  }

  // Squad owner invites an online player. Target must accept to join.
  squadInvite(sid, targetId) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail || !p.squadId) { this.io.to(sid).emit('squadResult',{ok:false, msg:'create or join a squad first'}); return; }
    const s = db.getSquad(p.squadId);
    if (!s) { this.io.to(sid).emit('squadResult',{ok:false, msg:'squad not found'}); return; }
    if (s.owner !== p.accountEmail) { this.io.to(sid).emit('squadResult',{ok:false, msg:'only the squad owner can invite'}); return; }
    if (s.members.length >= (C.SQUAD?.MAX_MEMBERS || 10)) { this.io.to(sid).emit('squadResult',{ok:false, msg:'squad is full (10)'}); return; }
    const t = this.players.get(targetId);
    if (!t || t === p) { this.io.to(sid).emit('squadResult',{ok:false, msg:'player not found'}); return; }
    if (!t.accountEmail) { this.io.to(sid).emit('squadResult',{ok:false, msg:'that player is a guest'}); return; }
    if (t.squadId) { this.io.to(sid).emit('squadResult',{ok:false, msg:'they are already in a squad'}); return; }
    if (!this._squadInvites) this._squadInvites = new Map();
    this._squadInvites.set(targetId, {squadId:p.squadId, at:Date.now()});
    this.io.to(targetId).emit('squadInvite', {squadId:p.squadId, squadName:s.name, fromName:p.name});
    this.io.to(sid).emit('squadResult', {ok:true, msg:`invite sent to ${t.name}`});
  }

  squadJoin(sid, squadId) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail) { this.io.to(sid).emit('squadResult',{ok:false, msg:'sign in to join squad'}); return; }
    // must have a pending invite to that squad
    const inv = this._squadInvites && this._squadInvites.get(sid);
    if (!inv || inv.squadId !== squadId) { this.io.to(sid).emit('squadResult',{ok:false, msg:'you need an invite to join'}); return; }
    const res = db.joinSquad(p.accountEmail, squadId);
    if (res.ok) {
      this._squadInvites.delete(sid);
      p.squadId = squadId; p.squadName = res.squad.name;
      this.io.to(sid).emit('squadResult', {ok:true, squad:res.squad});
      // notify squad members
      for (const em of res.squad.members) { const mp = this._findPlayerByEmail(em); if (mp && mp.id !== sid) this.io.to(mp.id).emit('squadResult', {ok:true, refresh:true, msg:`${p.name} joined the squad`}); }
    } else {
      this.io.to(sid).emit('squadResult', {ok:false, msg:res.msg});
    }
  }

  squadLeave(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail || !p.squadId) return;
    db.leaveSquad(p.accountEmail);
    p.squadId = null; p.squadName = null;
    this.io.to(sid).emit('squadResult', {ok:true, left:true});
  }

  squadList(sid) {
    const p = this.players.get(sid); if (!p) return;
    const all = db.getAllSquads().map(s => ({id:s.id, name:s.name, memberCount:s.members.length, vaultHoldSec:s.vaultHoldSec, hatUnlocked:s.hatUnlocked}));
    let mySquad = null;
    if (p.squadId) {
      const s = db.getSquad(p.squadId);
      if (s) {
        mySquad = {
          id:s.id, name:s.name, owner:s.owner,
          members:s.members.map(em => {
            const acc = db.getAccount(em);
            return {email:em, name:acc?.name || '?', online:!!this._findPlayerByEmail(em)};
          }),
          vaultHoldSec:s.vaultHoldSec, hatUnlocked:s.hatUnlocked,
        };
      }
    }
    this.io.to(sid).emit('squadList', {all, mySquad});
  }

  _findPlayerByEmail(email) {
    for (const [,p] of this.players) if (p.accountEmail === email) return p;
    return null;
  }

  // ── Job ──────────────────────────────────────────────────────
  jobStart(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail) { this.io.to(sid).emit('jobResult',{ok:false, msg:'sign in to work'}); return; }
    // Must be near job NPC
    const nx = C.LOBBY.JOB_NPC.x, ny = C.LOBBY.JOB_NPC.y;
    if (Math.hypot(p.x - nx, p.y - ny) > 60) { this.io.to(sid).emit('jobResult',{ok:false, msg:'go to bartender'}); return; }
    const res = Job.startShift(p);
    this.io.to(sid).emit('jobResult', res);
  }
  jobPour(sid, color) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    Job.pourBottle(p, color);
  }
  jobEnd(sid) {
    const p = this.players.get(sid); if (!p) return;
    Job.endShift(p);
  }

  // ── Tick ─────────────────────────────────────────────────────
  _tick() {
    const now = Date.now();
    const dt = Math.min((now - this.lastTick) / 1000, 0.05);
    this.lastTick = now;

    this._pkEventTick(now);

    // Coalesced roomInfo broadcast (≤5Hz)
    if (this._roomDirty && now - (this._lastRoomCast || 0) > 200) {
      this._roomDirty = false; this._lastRoomCast = now;
      this._broadcastRoomNow();
    }

    // Match timers
    for (const key in this.matches) {
      const m = this.matches[key];
      // Multi-arenas: a full queue starts automatically; a partial one waits for START.
      const rm = C.SPAR_ROOMS[key];
      if (m.state === 'idle' && (rm.showdown || key === 'arena' || key === 'twos')) {
        const humans = m.queue.filter(sid => { const pl = this.players.get(sid); return pl && !pl.matchKey; });
        const target = rm.showdown ? 5 : 4;
        if (humans.length >= target) this._tryStartMatch(m);
      }
      if (m.state === 'countdown') {
        const prevCeil = Math.ceil(m.cdTimer);
        m.cdTimer -= dt;
        const nowCeil = Math.ceil(m.cdTimer);
        if (m.cdTimer <= 0) {
          this._startFight(m);
        } else if (nowCeil !== prevCeil) {
          // emit each new whole-second tick (3 → 2 → 1)
          this.io.emit('matchState', {sparKey:m.key, state:'countdown', val:nowCeil});
        }
      }
      if (m.state === 'result') m.resultTimer -= dt;
      if (m.state === 'roundbreak') {
        m.breakTimer -= dt;
        if (m.breakTimer <= 0) this._startCountdown(m);
      }
      if (m.state === 'fighting') {
        m.matchTimer -= dt;
        if (m.matchTimer <= 0) {
          if (m.key === 'twos') {
            const t1 = [m.fighters[0],m.fighters[1]].reduce((s,id) => s + (this.players.get(id)?.hp || 0), 0);
            const t2 = [m.fighters[2],m.fighters[3]].reduce((s,id) => s + (this.players.get(id)?.hp || 0), 0);
            this._endMatch(m, t1 >= t2 ? [m.fighters[0],m.fighters[1]] : [m.fighters[2],m.fighters[3]], 'timeout');
          } else {
            const getHP = (id) => this.players.get(id)?.hp ?? this.bots.get(id)?.hp ?? 0;
            const a = getHP(m.fighters[0]);
            const b = getHP(m.fighters[1]);
            const winnerId = a >= b ? m.fighters[0] : m.fighters[1];
            if ((m.bestOf || 1) > 1) this._awardRound(m, winnerId, 'timeout');
            else this._endMatch(m, winnerId, 'timeout');
          }
        }
      }
    }

    // Vehicles
    for (const v of this.vehicles) {
      if (v.riderId) {
        const rider = this.players.get(v.riderId);
        if (!rider) { v.riderId = null; continue; }
        // Prevent vehicle into spar/pk/vault entry
        const inp = rider.input;
        let mvx = inp.dx, mvy = inp.dy;
        const ml = Math.hypot(mvx, mvy);
        if (ml > 1) { mvx /= ml; mvy /= ml; }
        v.vx = mvx * C.VEHICLE.speed; v.vy = mvy * C.VEHICLE.speed;
        v.x += v.vx * dt; v.y += v.vy * dt;
        // Vehicle angle tracks movement direction (smoothed)
        if (ml > 0.1) {
          const target = Math.atan2(mvy, mvx);
          let da = target - v.angle;
          while (da > Math.PI) da -= Math.PI*2;
          while (da < -Math.PI) da += Math.PI*2;
          v.angle += da * Math.min(1, dt * 8);
        }
        for (const w of this.walls) {
          const nx = Math.max(w.x, Math.min(v.x, w.x + w.w));
          const ny = Math.max(w.y, Math.min(v.y, w.y + w.h));
          const dx = v.x - nx, dy = v.y - ny, d2 = dx*dx + dy*dy, r = C.VEHICLE.radius;
          if (d2 < r * r) {
            const d = Math.sqrt(d2) || 0.001;
            v.x += (dx/d) * (r - d);
            v.y += (dy/d) * (r - d);
          }
        }
        v.x = Math.max(C.PERIMETER.x+20, Math.min(C.PERIMETER.x+C.PERIMETER.w-20, v.x));
        v.y = Math.max(C.PERIMETER.y+20, Math.min(C.PERIMETER.y+C.PERIMETER.h-20, v.y));
        rider.x = v.x; rider.y = v.y;
        rider.angle = inp.angle || rider.angle;
        const z = zoneOf(v.x, v.y);
        if (z.type === 'spar') this.dismountVehicle(v.riderId);
      }
    }

    // Players
    for (const [, p] of this.players) {
      // Job tick
      Job.tick(p, dt);

      // Died while riding → free the vehicle so respawn isn't stuck on it
      if (p.vehicleId && !p.alive) {
        const dv = this.vehicles.find(vv => vv.id === p.vehicleId);
        if (dv) { dv.riderId = null; dv.vx = 0; dv.vy = 0; }
        p.vehicleId = null;
      }

      // Auto-stand from seat on movement input
      if (p.inSeat && p.input && (p.input.dx || p.input.dy)) {
        this._freeAnySeat(p);
        this._broadcastRoom();
      }

      // Auto-spectate: STANDING ON a spectator seat views that spar; slide off = stop. But
      // standing near a queue marker means you're trying to QUEUE — never sit there.
      if (!p.matchKey && !p.inSeat) {
        let atQueue = false;
        for (const k in C.SPAR_ROOMS) {
          const qm = C.SPAR_ROOMS[k].queueMarker;
          if (qm && Math.abs(p.x - qm.x) < 70 && Math.abs(p.y - qm.y) < 70) { atQueue = true; break; }
        }
        let onSpec = null;
        if (!atQueue) {
          for (const s of this.specSeats) {
            if (Math.abs(p.x - s.x) < 20 && Math.abs(p.y - s.y) < 20) { onSpec = s; break; }
          }
        }
        if (onSpec) { if (p.spectatingSpar !== onSpec.sparKey) { p.spectatingSpar = onSpec.sparKey; p._specAuto = true; } }
        else if (p._specAuto) { p.spectatingSpar = null; p._specAuto = false; }
      }


      if (p.vehicleId) {
        // Mounted: the vehicle loop already set p.x/p.y. Run the SAME tick() as everyone
        // else — it skips movement for riders (vehicleId) but handles shooting/reload/zone
        // through the single canonical code path. (Fixes double-fire from a duplicate path.)
        const v = this.vehicles.find(vv => vv.id === p.vehicleId);
        const newB = p.tick(dt, this.walls);
        // Re-sync rider to the vehicle so tick's wall-resolve can't drift them off the craft
        if (v) { p.x = v.x; p.y = v.y; }
        for (const b of newB) {
          if (b.melee) this._processMelee(b, p);
          else this.bullets.push(b);
        }
        continue;
      }
      const newB = p.tick(dt, this.walls);
      // The vault is a solid tower — never allow standing inside its footprint (no camping
      // in the hitbox). Fight around it.
      if (!p.vehicleId) this._pushOutOfVault(p);
      // During a spar countdown / round break, fighters can move but not deal damage yet.
      const ms = this.matches[p.matchKey]?.state;
      if (p.role === 'fighter' && p.matchKey && (ms === 'countdown' || ms === 'roundbreak')) continue;
      for (const b of newB) {
        if (b.melee) this._processMelee(b, p);
        else this.bullets.push(b);
      }
    }

    // Bots — AI and combat (spar bots + PK bots)
    for (const [, bot] of this.bots) {
      if (bot.role === 'range-dummy') {
        // Stationary gun-range target — no AI; respawn shortly after being shot
        if (!bot.alive) {
          bot.respawnTimer = (bot.respawnTimer ?? 3) - dt;
          if (bot.respawnTimer <= 0) { bot.hp = bot.maxHP; bot.alive = true; bot.respawnTimer = 3; }
        }
        continue;
      }
      if (bot.mode === 'pk') {
        if (!bot.alive) {
          bot.respawnTimer = (bot.respawnTimer ?? 4) - dt;
          if (bot.respawnTimer <= 0) {
            if (bot.role === 'pk-bot') this._respawnPkBot(bot);
            else { bot.x = bot.homeX ?? bot.x; bot.y = bot.homeY ?? bot.y; bot.hp = bot.maxHP; bot.alive = true; }
            bot.respawnTimer = 4;
          }
          continue;
        }
        // Acquire nearest foe: any open-world player OR another ambient bot (they kill each other)
        let target = null, td = 380;
        for (const [, p] of this.players) {
          if (!p.alive || !this._openWorld(p)) continue;
          const d = Math.hypot(p.x - bot.x, p.y - bot.y);
          if (d < td) { td = d; target = p; }
        }
        for (const [, ob] of this.bots) {
          if (ob === bot || !ob.alive || ob.mode !== 'pk') continue;
          const d = Math.hypot(ob.x - bot.x, ob.y - bot.y);
          if (d < td) { td = d; target = ob; }
        }
        bot.zone = { type: (bot.role === 'pk-bot' ? 'pk' : bot.role === 'vault-bot' ? 'vault' : 'lobby'), room: C.PK };
        const newB = bot.tick(dt, this.walls, target); this._pushOutOfVault(bot);
        if (bot.role === 'pk-bot') {
          // true PK bots stay in the PK rect
          bot.x = Math.max(C.PK.x + 20, Math.min(C.PK.x + C.PK.w - 20, bot.x));
          bot.y = Math.max(C.PK.y + 20, Math.min(C.PK.y + C.PK.h - 20, bot.y));
        } else {
          // prowlers/guardians roam near their home (don't migrate to PK)
          const hx = bot.homeX ?? bot.x, hy = bot.homeY ?? bot.y, R = 320;
          const dh = Math.hypot(bot.x - hx, bot.y - hy);
          if (dh > R) { bot.x = hx + (bot.x - hx) / dh * R; bot.y = hy + (bot.y - hy) / dh * R; }
          bot.x = Math.max(60, Math.min(C.WORLD.W - 60, bot.x));
          bot.y = Math.max(60, Math.min(C.WORLD.H - 60, bot.y));
          // Keep ambient bots OUT of every spar room AND a buffer around it — they shouldn't
          // hover at the edge trying to shoot into matches.
          const MG = 48;
          for (const k in C.SPAR_ROOMS) {
            const s = C.SPAR_ROOMS[k];
            if (bot.x > s.x - MG && bot.x < s.x + s.w + MG && bot.y > s.y - MG && bot.y < s.y + s.h + MG) {
              const left = bot.x - (s.x - MG), right = (s.x + s.w + MG) - bot.x;
              const top = bot.y - (s.y - MG), bottom = (s.y + s.h + MG) - bot.y;
              const mn = Math.min(left, right, top, bottom);
              if (mn === left) bot.x = s.x - MG - 1; else if (mn === right) bot.x = s.x + s.w + MG + 1;
              else if (mn === top) bot.y = s.y - MG - 1; else bot.y = s.y + s.h + MG + 1;
            }
          }
        }
        for (const b of newB) {
          if (b.melee) this._processMelee(b, bot);
          else this.bullets.push(b);
        }
        continue;
      }
      // Spar bot — target nearest living enemy fighter (player or bot)
      const m = this.matches[bot.matchKey];
      if (!m || m.state !== 'fighting') continue;
      const teamA = m.key === 'twos' ? [m.fighters[0], m.fighters[1]] : null;
      const botInA = teamA ? teamA.includes(bot.id) : false;
      let target = null, td = 1e9;
      for (const id of m.fighters) {
        if (id === bot.id) continue;
        if (teamA && (teamA.includes(id) === botInA)) continue; // skip teammates
        const ent = this.players.get(id) || this.bots.get(id);
        if (!ent || !ent.alive) continue;
        if (ent.matchKey !== m.key) continue;   // left/ejected the match → NOT a target (fixes outside-arena distraction)
        const d = Math.hypot(ent.x - bot.x, ent.y - bot.y);
        if (d < td) { td = d; target = ent; }
      }
      const newB = bot.tick(dt, this.walls, target);
      // Keep match bots INSIDE their arena — never let them drift toward people outside it.
      const rr = C.SPAR_ROOMS[bot.matchKey];
      if (rr) {
        bot.x = Math.max(rr.x + 18, Math.min(rr.x + rr.w - 18, bot.x));
        bot.y = Math.max(rr.y + 18, Math.min(rr.y + rr.h - 18, bot.y));
      }
      for (const b of newB) {
        if (b.melee) this._processMelee(b, bot);
        else this.bullets.push(b);
      }
    }

    // Vault
    this.vault.tick(dt);
    this._tickTurrets(dt);
    this._tickWarps();
    this._tickVehicles();

    // Vault coin reward — squad owns? give each member +1 coin/min while in vault zone
    this.vaultCoinAccum += dt;
    if (this.vaultCoinAccum >= 60) {
      this.vaultCoinAccum = 0;
      const owner = db.getCurrentVaultOwner();
      if (owner) {
        for (const [, p] of this.players) {
          if (p.squadId === owner.id && p.zone.type === 'vault' && p.accountEmail) {
            const c = db.adjustCoins(p.accountEmail, C.ECONOMY.VAULT_OWN_COIN_PER_MIN);
            if (c !== false) p.coins = c;
          }
        }
      }
    }

    // Bullets
    const dead = [];
    for (const b of this.bullets) {
      const px = b.x, py = b.y;
      // Path style — slight non-linear flavor for select weapons
      if (b.pathStyle && b.pathStyle !== 'straight') {
        b.age = (b.age || 0) + dt;
        const sp = Math.hypot(b.vx, b.vy) || 1;
        const dx = b.vx / sp, dy = b.vy / sp;     // forward unit
        const perpX = -dy, perpY = dx;             // perpendicular unit
        if (b.pathStyle === 'wave') {
          // Sine-modulated lateral velocity around base direction
          const phase = b.age * (b.pathFreq || 9);
          const w = Math.cos(phase) * (b.pathAmp || 5) * 8;
          b.vx = dx * sp + perpX * w * b.pathSide;
          b.vy = dy * sp + perpY * w * b.pathSide;
        } else if (b.pathStyle === 'drift') {
          // Constant lateral velocity (slight drift)
          b.vx = dx * sp + perpX * (b.pathAmp || 5) * b.pathSide;
          b.vy = dy * sp + perpY * (b.pathAmp || 5) * b.pathSide;
        } else if (b.pathStyle === 'curve') {
          // Gradual curve — accelerate perpendicular
          b.vx += perpX * (b.pathAmp || 0.8) * sp * dt * b.pathSide;
          b.vy += perpY * (b.pathAmp || 0.8) * sp * dt * b.pathSide;
        }
      }
      const bw = C.WEAPONS[b.weapon];
      // Magnet — gently curve toward the nearest enemy (assist, not auto-aim)
      if (bw && bw.homing) {
        let tx = null, ty = null, bd = bw.homing.radius * bw.homing.radius;
        for (const [, e] of this.players) { if (e.id === b.ownerId || !e.alive) continue; const dx=e.x-b.x, dy=e.y-b.y, d2=dx*dx+dy*dy; if (d2<bd){bd=d2;tx=e.x;ty=e.y;} }
        for (const [, e] of this.bots) { if (!e.alive) continue; const dx=e.x-b.x, dy=e.y-b.y, d2=dx*dx+dy*dy; if (d2<bd){bd=d2;tx=e.x;ty=e.y;} }
        if (tx !== null) {
          const ang = Math.atan2(ty - b.y, tx - b.x);
          const sp = Math.hypot(b.vx, b.vy) || 1;
          b.vx += Math.cos(ang) * bw.homing.strength * dt;
          b.vy += Math.sin(ang) * bw.homing.strength * dt;
          const ns = Math.hypot(b.vx, b.vy) || 1;   // preserve speed
          b.vx = b.vx / ns * sp; b.vy = b.vy / ns * sp;
        }
      }
      // Boomerang — decelerate, stop, then fly back to the thrower
      if (bw && bw.returns) {
        b.age = (b.age || 0) + dt;
        if (!b._returning && b.age >= bw.returns) {
          b._returning = true;
          const o = this.players.get(b.ownerId) || this.bots.get(b.ownerId);
          if (o) { const ang = Math.atan2(o.y - b.y, o.x - b.x); const sp = Math.hypot(b.vx, b.vy) || 1; b.vx = Math.cos(ang)*sp; b.vy = Math.sin(ang)*sp; }
        }
        if (b._returning) {
          const o = this.players.get(b.ownerId) || this.bots.get(b.ownerId);
          if (o) { const ang = Math.atan2(o.y - b.y, o.x - b.x); const sp = Math.hypot(b.vx, b.vy) || 1; b.vx = Math.cos(ang)*sp; b.vy = Math.sin(ang)*sp;
            if (Math.hypot(o.x-b.x, o.y-b.y) < 18) { dead.push(b); continue; } }
        }
      }
      b.x += b.vx * dt; b.y += b.vy * dt; b.lifetime -= dt;
      if (b.lifetime <= 0) { this._onWeaponMiss(b); dead.push(b); continue; }
      let wset = this.walls;
      if (b.ignoreRect) {
        const ir = b.ignoreRect;   // clears ONLY the cover you hung your gun over
        wset = this.walls.filter(w => !(w.x === ir.x && w.y === ir.y && w.w === ir.w && w.h === ir.h));
      } else if (C.WEAPONS[b.weapon]?.overObstacles) {
        wset = this.wallsHigh;
      }
      const wallHit = firstWallHit(px, py, b.x, b.y, wset);
      if (wallHit !== null) {
        if ((b.bouncesLeft || 0) > 0) {
          // Ricochet — reflect the bullet off the surface it struck (one bounce).
          const w = wallHit.wall;
          const hx = px + wallHit.t * (b.x - px), hy = py + wallHit.t * (b.y - py);
          const dLeft = Math.abs(hx - w.x), dRight = Math.abs(hx - (w.x + w.w));
          const dTop = Math.abs(hy - w.y), dBot = Math.abs(hy - (w.y + w.h));
          const minD = Math.min(dLeft, dRight, dTop, dBot);
          if (minD === dLeft || minD === dRight) b.vx = -b.vx; else b.vy = -b.vy;
          b.bouncesLeft--;
          const spd = Math.hypot(b.vx, b.vy) || 1;
          b.x = hx + (b.vx / spd) * 3; b.y = hy + (b.vy / spd) * 3;  // nudge off the wall
          this.io.emit('ricochet', { x: Math.round(hx), y: Math.round(hy) });
        } else {
          this._onWeaponMiss(b); dead.push(b); continue;
        }
      }
      // Check vault hit
      if (this.vault.testBulletHit(b)) {
        const shooter = this.players.get(b.ownerId);
        if (shooter && (shooter.zone.type === 'vault' || shooter.zone.type === 'pk')) {
          const owner = db.getCurrentVaultOwner();
          if (owner && shooter.squadId && shooter.squadId === owner.id) {
            this.vault.heal?.(b.damage, shooter);      // your squad owns it → repair it
          } else {
            this.vault.applyDamage(b.damage, shooter);  // enemy vault → damage it
          }
        }
        dead.push(b);
        continue;
      }
      // Player/bot hit on a bot
      let hitBot = false;
      for (const [, bot] of this.bots) {
        if (bot.id === b.ownerId || !bot.alive) continue;
        const shooterP = this.players.get(b.ownerId);
        const shooterB = this.bots.get(b.ownerId);
        let canHit = false;
        if (bot.role === 'range-dummy') {
          canHit = !!(shooterP && this._inGunRange(shooterP.x, shooterP.y));
        } else if (bot.mode === 'pk') {
          canHit = (!!shooterP && this._openWorld(shooterP)) || (!!shooterB && shooterB.mode === 'pk' && shooterB.id !== bot.id);
        } else if (shooterP) {
          canHit = (shooterP.matchKey === bot.matchKey && shooterP.role === 'fighter');
        } else if (shooterB && shooterB.matchKey === bot.matchKey) {
          // bot vs bot in same spar — block teammates in 2v2
          const m = this.matches[bot.matchKey];
          if (m && m.key === 'twos') {
            const teamA = [m.fighters[0], m.fighters[1]];
            canHit = teamA.includes(shooterB.id) !== teamA.includes(bot.id);
          } else canHit = true; // FFA / 1v1
        }
        if (!canHit) continue;
        if (Math.hypot(b.x - bot.x, b.y - bot.y) <= C.PLAYER.radius + C.BULLET_RADIUS) {
          const dmg = bot.takeDamage(b.damage);
          this.io.emit('hit', {targetId:bot.id, damage:dmg, bx:b.x, by:b.y, weapon:b.weapon});
          this._lifesteal(b, dmg);
          this._applySlow(b, bot); this._applyScramble(b, bot);
          this._onWeaponHit(b);
          dead.push(b); hitBot = true;
          if (!bot.alive) {
            if (bot.role === 'range-dummy') {
              bot.respawnTimer = 3; // pops back up shortly
            } else if (bot.mode === 'pk') {
              if (shooterP && shooterP.accountEmail) {
                const c = db.adjustCoins(shooterP.accountEmail, C.ECONOMY.PK_KILL);
                if (c !== false) shooterP.coins = c;
                this._pkEventScore(shooterP);
              }
              if (shooterP) this.io.emit('pkKill', {killerName:shooterP.name, victimName:bot.name, victimId:bot.id});
              bot.respawnTimer = 4;
            } else {
              this._onBotKilled(bot, shooterP || shooterB);
            }
          }
          break;
        }
      }
      if (hitBot) continue;
      for (const [sid, p] of this.players) {
        if (sid === b.ownerId || !p.alive) continue;
        let shooter = this.players.get(b.ownerId);
        const botShooter = this.bots.get(b.ownerId);
        if (botShooter) {
          // PK/ambient bot — hit any open-world player
          if (botShooter.mode === 'pk') {
            if (!this._openWorld(p)) continue;
          } else {
            if (botShooter.matchKey !== p.matchKey || p.role !== 'fighter') continue;
            const m = this.matches[botShooter.matchKey];
            if (m && m.key === 'twos') {
              const teamA = [m.fighters[0], m.fighters[1]];
              if (teamA.includes(botShooter.id) === teamA.includes(p.id)) continue; // teammate
            }
          }
          if (Math.hypot(b.x - p.x, b.y - p.y) <= C.PLAYER.radius + C.BULLET_RADIUS) {
            if (this._deflectsBullet(p, b)) { this.io.emit('deflect', {targetId:sid, x:Math.round(b.x), y:Math.round(b.y)}); dead.push(b); break; }
            const dmg = p.takeDamage(b.damage);
            this.io.emit('hit', {targetId:sid, damage:dmg, bx:b.x, by:b.y, weapon:b.weapon});
            this._lifesteal(b, dmg);
            this._applySlow(b, p); this._applyScramble(b, p);
            this._onWeaponHit(b);
            dead.push(b);
            if (!p.alive) {
              if (botShooter.mode === 'pk') {
                p.losses++; p.streak = 0;
                p.respawnTimer = C.PK.respawn;
                this.io.emit('pkKill', {killerName:botShooter.name, victimName:p.name, victimId:p.id});
              } else {
                this._onPlayerKilledByBot(p, botShooter);
              }
            }
            break;
          }
          continue;
        }
        if (!shooter) continue;
        const inSameSpar = p.matchKey && p.matchKey === shooter.matchKey && p.role === 'fighter' && shooter.role === 'fighter';
        // PK + Vault are ONE combat unit — anyone in either zone can fight anyone else in either.
        const bothPKVault = (p.zone.type === 'pk' || p.zone.type === 'vault') && (shooter.zone.type === 'pk' || shooter.zone.type === 'vault');
        // Killzone: outside spar match, outside safe area, neither in spar
        const bothInKillzone = !p.matchKey && !shooter.matchKey
                              && !isSafe(p.x, p.y) && !isSafe(shooter.x, shooter.y)
                              && p.zone.type !== 'spar' && shooter.zone.type !== 'spar';
        if (!inSameSpar && !bothPKVault && !bothInKillzone) continue;
        // Friendly fire in 2v2
        if (inSameSpar && p.matchKey === 'twos') {
          const m = this.matches['twos'];
          if (m) {
            const teamA = [m.fighters[0],m.fighters[1]];
            if (teamA.includes(sid) === teamA.includes(b.ownerId)) continue;
          }
        }
        // Squadmates never damage each other inside the PK/Vault unit (fight as a unit)
        if (bothPKVault && p.squadId && shooter.squadId && p.squadId === shooter.squadId) continue;
        if (Math.hypot(b.x - p.x, b.y - p.y) <= C.PLAYER.radius + C.BULLET_RADIUS) {
          if (this._deflectsBullet(p, b)) { this.io.emit('deflect', {targetId:sid, x:Math.round(b.x), y:Math.round(b.y)}); dead.push(b); break; }
          const dmg = p.takeDamage(b.damage);
          this.io.emit('hit', {targetId:sid, damage:dmg, bx:b.x, by:b.y, weapon:b.weapon});
          this._lifesteal(b, dmg);
          this._applySlow(b, p); this._applyScramble(b, p);
          this._onWeaponHit(b);
          dead.push(b);
          if (!p.alive) this._onKill(p, shooter, inSameSpar);
          break;
        }
      }
    }
    // Explosive rounds (grenade launcher) detonate wherever they were removed (impact/wall/timeout)
    for (const b of dead) { const wd = C.WEAPONS[b.weapon]; if (wd && wd.explosive) this._explode(b); }
    this.bullets = this.bullets.filter(b => !dead.includes(b));

    this._broadcastSnap();
  }

  _processMelee(swing, owner) {
    const ownerIsBot = owner.isBot;
    // Bot swinger → only hit their player opponent
    if (ownerIsBot) {
      for (const [sid, p] of this.players) {
        if (!p.alive) continue;
        if (p.matchKey !== owner.matchKey || p.role !== 'fighter') continue;
        const dx = p.x - owner.x, dy = p.y - owner.y;
        const dist = Math.hypot(dx, dy);
        if (dist > swing.range + C.PLAYER.radius) continue;
        const tAng = Math.atan2(dy, dx);
        let diff = tAng - swing.angle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        if (Math.abs(diff) > 0.9) continue;
        const dmg = p.takeDamage(swing.damage);
        this.io.emit('hit', {targetId:sid, damage:dmg, bx:p.x, by:p.y, weapon:'blade'});
        if (!p.alive) this._onPlayerKilledByBot(p, owner);
      }
      this.io.emit('swing', {x:swing.x, y:swing.y, angle:swing.angle, range:swing.range, ownerId:swing.ownerId, weapon:swing.weapon});
      return;
    }
    // Player swinger → hit bots first, then players
    // Melee also cracks the vault (swing at the tower to breach / repair as owner)
    if (!ownerIsBot && owner.zone && (owner.zone.type === 'vault' || owner.zone.type === 'pk')) {
      const v = C.VAULT_ZONE.vault;
      const cxv = Math.max(v.x, Math.min(owner.x, v.x + v.w));
      const cyv = Math.max(v.y, Math.min(owner.y, v.y + v.h));
      if (Math.hypot(cxv - owner.x, cyv - owner.y) <= swing.range + C.PLAYER.radius) {
        const vOwner = db.getCurrentVaultOwner();
        if (vOwner && owner.squadId && owner.squadId === vOwner.id) this.vault.heal?.(swing.damage, owner);
        else this.vault.applyDamage(swing.damage, owner);
      }
    }
    for (const [, bot] of this.bots) {
      if (!bot.alive) continue;
      if (bot.matchKey !== owner.matchKey) continue;
      const dx = bot.x - owner.x, dy = bot.y - owner.y;
      const dist = Math.hypot(dx, dy);
      if (dist > swing.range + C.PLAYER.radius) continue;
      const tAng = Math.atan2(dy, dx);
      let diff = tAng - swing.angle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      if (Math.abs(diff) > 0.9) continue;
      const dmg = bot.takeDamage(swing.damage);
      this.io.emit('hit', {targetId:bot.id, damage:dmg, bx:bot.x, by:bot.y, weapon:'blade'});
      if (!bot.alive) this._onBotKilled(bot, owner);
    }
    for (const [sid, p] of this.players) {
      if (sid === owner.id || !p.alive) continue;
      const inSameSpar = p.matchKey && p.matchKey === owner.matchKey && p.role === 'fighter' && owner.role === 'fighter';
      const bothPKVault = (p.zone.type === 'pk' || p.zone.type === 'vault') && (owner.zone.type === 'pk' || owner.zone.type === 'vault');
      const bothInKillzone = !p.matchKey && !owner.matchKey
                            && !isSafe(p.x, p.y) && !isSafe(owner.x, owner.y)
                            && p.zone.type !== 'spar' && owner.zone.type !== 'spar';
      if (!inSameSpar && !bothPKVault && !bothInKillzone) continue;
      if (inSameSpar && p.matchKey === 'twos') {
        const m = this.matches['twos'];
        if (m) { const teamA = [m.fighters[0],m.fighters[1]]; if (teamA.includes(sid) === teamA.includes(owner.id)) continue; }
      }
      if (bothPKVault && p.squadId && owner.squadId && p.squadId === owner.squadId) continue;
      const dx = p.x - owner.x, dy = p.y - owner.y;
      const dist = Math.hypot(dx, dy);
      if (dist > swing.range + C.PLAYER.radius) continue;
      const tAng = Math.atan2(dy, dx);
      let diff = tAng - swing.angle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      if (Math.abs(diff) > 0.9) continue;
      const dmg = p.takeDamage(swing.damage);
      this.io.emit('hit', {targetId:sid, damage:dmg, bx:p.x, by:p.y, weapon:'blade'});
      if (!p.alive) this._onKill(p, owner, inSameSpar);
    }
    // Melee works on the vault tower too — swing near it to breach (or repair, if your squad owns it)
    if (owner.zone && (owner.zone.type === 'vault' || owner.zone.type === 'pk')) {
      const v = C.VAULT_ZONE.vault;
      const nx = Math.max(v.x, Math.min(owner.x, v.x + v.w));
      const ny = Math.max(v.y, Math.min(owner.y, v.y + v.h));
      if (Math.hypot(owner.x - nx, owner.y - ny) <= swing.range + C.PLAYER.radius) {
        const tAng = Math.atan2(ny - owner.y, nx - owner.x);
        let diff = tAng - swing.angle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        if (Math.abs(diff) <= 0.9) {
          const ownerSquad = db.getCurrentVaultOwner();
          if (ownerSquad && owner.squadId && owner.squadId === ownerSquad.id) this.vault.heal?.(swing.damage, owner);
          else this.vault.applyDamage(swing.damage, owner);
        }
      }
    }
    this.io.emit('swing', {x:swing.x, y:swing.y, angle:swing.angle, range:swing.range, ownerId:swing.ownerId, weapon:swing.weapon});
  }

  // ── Best-of-3 rounds ──
  _awardRound(m, winnerId, reason) {
    if (!m || (m.state !== 'fighting' && m.state !== 'countdown')) return;
    if (!winnerId) { this._endMatch(m, m.fighters[0], reason); return; }
    m.rounds[winnerId] = (m.rounds[winnerId] || 0) + 1;
    const target = Math.ceil((m.bestOf || 1) / 2);  // 2 for best-of-3
    this.io.emit('roundEnd', {sparKey:m.key, winnerId, rounds:m.rounds, roundNum:m.roundNum, target});
    if (m.rounds[winnerId] >= target) {
      this._endMatch(m, winnerId, reason);
    } else {
      this._nextRound(m);
    }
  }
  _nextRound(m) {
    m.roundNum = (m.roundNum || 1) + 1;
    const room = C.SPAR_ROOMS[m.key];
    m.fighters.forEach((id, idx) => {
      const sp = room.spawn[idx % room.spawn.length];
      const p = this.players.get(id);
      if (p) { p.x = sp.x; p.y = sp.y; p.hp = p.maxHP = room.maxHP; p.alive = true; }
      else { const b = this.bots.get(id); if (b) { b.x = sp.x; b.y = sp.y; b.hp = b.maxHP = room.maxHP; b.alive = true; } }
    });
    m.state = 'roundbreak'; m.breakTimer = 1.6;
    this.io.emit('matchState', {sparKey:m.key, state:'roundbreak', roundNum:m.roundNum});
  }

  // Alive fighters in a match — counts both human players and bots.
  _aliveFighters(m) {
    return m.fighters.filter(id => {
      const p = this.players.get(id); if (p) return p.matchKey === m.key && p.alive;
      const b = this.bots.get(id); if (b) return b.alive;
      return false;
    });
  }

  // A fighter (player or bot) died in a spar — resolve win/elimination for any mode.
  _eliminateFromSpar(m, deadId, reason) {
    if (!m || (m.state !== 'fighting' && m.state !== 'countdown')) return;
    const room = C.SPAR_ROOMS[m.key];
    const isBestOf = (m.bestOf || 1) > 1;

    // Release a dead fighter IMMEDIATELY, right beside that spar's queue board — free to walk
    // off the moment they die. Never held until the round ends, never flung to the lobby start.
    const releaseDead = (id) => {
      const dp = this.players.get(id);
      if (!dp) return;
      dp.matchKey = null; dp.role = 'free';
      dp.hp = dp.maxHP = C.PLAYER.maxHP; dp.alive = true;
      const qm = room && room.queueMarker;
      if (qm) { dp.x = qm.x + (Math.random() - 0.5) * 40; dp.y = qm.y + 30; }
    };

    // FFA (Showdown + Arena)
    if (room && (room.showdown || m.key === 'arena')) {
      releaseDead(deadId);
      m.fighters = m.fighters.filter(id => id !== deadId);   // out of the roster entirely
      const alive = this._aliveFighters(m);
      if (alive.length === 1) this._endMatch(m, alive[0], reason);
      else if (alive.length === 0) { m.state = 'idle'; m.fighters = []; m.isBot = false; this.io.emit('matchState', {sparKey:m.key, state:'idle'}); }
      return;
    }
    // 2v2
    if (m.key === 'twos') {
      releaseDead(deadId);
      const teamA = [m.fighters[0], m.fighters[1]];
      const alive = this._aliveFighters(m);
      const aliveA = alive.filter(id => teamA.includes(id));
      const aliveB = alive.filter(id => !teamA.includes(id));
      if (aliveA.length === 0) this._endMatch(m, m.fighters.filter(id => !teamA.includes(id)), reason);
      else if (aliveB.length === 0) this._endMatch(m, teamA, reason);
      return;
    }
    // 1v1
    const alive = this._aliveFighters(m);
    if (alive.length <= 1) {
      const winnerId = alive[0] || m.fighters.find(id => id !== deadId);
      // Best-of (wager) keeps the round system — the loser is respawned for the next round.
      if (isBestOf) this._awardRound(m, winnerId, reason);
      else { releaseDead(deadId); this._endMatch(m, winnerId, reason); }
    }
  }

  _onBotKilled(bot, killer) {
    this._eliminateFromSpar(this.matches[bot.matchKey], bot.id, 'kill');
  }

  _onPlayerKilledByBot(victim, bot) {
    this._eliminateFromSpar(this.matches[bot.matchKey], victim.id, 'kill');
  }

  // Shared target-validity check (mirrors the bullet loop) — used by AoE explosions.
  _combatValid(shooter, p) {
    if (!shooter || !p || p === shooter) return { ok:false };
    const inSameSpar = p.matchKey && p.matchKey === shooter.matchKey && p.role === 'fighter' && shooter.role === 'fighter';
    const bothPK    = p.zone && shooter.zone && p.zone.type === 'pk' && shooter.zone.type === 'pk';
    const bothVault = p.zone && shooter.zone && (p.zone.type === 'vault' || p.zone.type === 'pk') && (shooter.zone.type === 'vault' || shooter.zone.type === 'pk');
    const bothKz = !p.matchKey && !shooter.matchKey && !isSafe(p.x, p.y) && !isSafe(shooter.x, shooter.y)
                 && p.zone && shooter.zone && p.zone.type !== 'spar' && shooter.zone.type !== 'spar';
    if (!inSameSpar && !bothPK && !bothVault && !bothKz) return { ok:false };
    if (inSameSpar && p.matchKey === 'twos') {
      const m = this.matches['twos'];
      if (m) { const tA = [m.fighters[0], m.fighters[1]]; if (tA.includes(p.id) === tA.includes(shooter.id)) return { ok:false }; }
    }
    if (bothVault && p.squadId && shooter.squadId && p.squadId === shooter.squadId) return { ok:false };
    return { ok:true, inSameSpar };
  }

  // Grenade / explosive detonation: radial damage with linear falloff to valid targets.
  _explode(b) {
    const wdef = C.WEAPONS[b.weapon];
    if (!wdef || !wdef.explosive) return;
    const shooter = this.players.get(b.ownerId) || this.bots.get(b.ownerId);
    const R = wdef.splashRadius || 70, maxD = wdef.splashDamage || 30;
    if (!shooter) { this.io.emit('explosion', { x: Math.round(b.x), y: Math.round(b.y), r: R }); return; }
    this._blast(b.x, b.y, R, maxD, shooter, b.weapon, !!wdef.selfDamage);
    if (wdef.cluster) {
      // scatter satellite blasts — wider area coverage, weaker each (no self-damage)
      for (let i = 0; i < 3; i++) {
        const ang = (i / 3) * Math.PI * 2 + Math.random() * 1.2;
        const sx = b.x + Math.cos(ang) * R * 0.85, sy = b.y + Math.sin(ang) * R * 0.85;
        this._blast(sx, sy, R * 0.7, maxD * 0.5, shooter, b.weapon, false);
      }
    }
  }

  // One radial blast at (cx,cy). Extracted so cluster rounds can chain several.
  _blast(cx, cy, R, maxD, shooter, weapon, selfDamage) {
    this.io.emit('explosion', { x: Math.round(cx), y: Math.round(cy), r: Math.round(R) });
    const falloff = (dist) => Math.max(0.4, 1 - (dist / R) * 0.6);
    for (const [sid, p] of this.players) {
      if (!p.alive) continue;
      const dist = Math.hypot(p.x - cx, p.y - cy);
      if (dist > R) continue;
      const isSelf = (p === shooter);
      if (isSelf) { if (!selfDamage) continue; }
      else { const v = this._combatValid(shooter, p); if (!v.ok) continue; }
      const inSameSpar = p.matchKey && p.matchKey === shooter.matchKey && p.role === 'fighter';
      const dmg = p.takeDamage(Math.round(maxD * falloff(dist)));
      this.io.emit('hit', { targetId: sid, damage: dmg, bx: cx, by: cy, weapon });
      if (!p.alive) {
        if (isSelf) {
          this.io.emit('chat', {system:true, text:`💥 ${p.name} blew themselves up`, color:'#e08060'});
          if (p.matchKey) this._eliminateFromSpar(this.matches[p.matchKey], p.id, 'kill');
          else { p.respawnTimer = 3; p.losses++; p.streak = 0; p.combatStreak = 0; p.bountyValue = 0; }
        } else this._onKill(p, shooter, inSameSpar);
      }
    }
    for (const [, bot] of this.bots) {
      if (!bot.alive) continue;
      const dist = Math.hypot(bot.x - cx, bot.y - cy);
      if (dist > R) continue;
      let canHit = false;
      if (bot.role === 'range-dummy') canHit = this._inGunRange(shooter.x, shooter.y);
      else if (bot.mode === 'pk') canHit = this._openWorld(shooter) || (shooter.mode === 'pk');
      else canHit = shooter.matchKey && shooter.matchKey === bot.matchKey && shooter.role === 'fighter';
      if (!canHit) continue;
      const dmg = bot.takeDamage(Math.round(maxD * falloff(dist)));
      this.io.emit('hit', { targetId: bot.id, damage: dmg, bx: cx, by: cy, weapon });
      if (!bot.alive) {
        if (bot.role === 'range-dummy') bot.respawnTimer = 3;
        else if (bot.mode === 'pk') {
          if (shooter.accountEmail) { const c = db.adjustCoins(shooter.accountEmail, C.ECONOMY.PK_KILL); if (c !== false) shooter.coins = c; this._pkEventScore(shooter); }
          this.io.emit('pkKill', { killerName: shooter.name, victimName: bot.name, victimId: bot.id });
          bot.respawnTimer = 4;
        } else this._onBotKilled(bot, shooter);
      }
    }
  }

  _onKill(victim, killer, inSameSpar) {
    // Glitch patch: free vehicle if rider dies
    if (victim.vehicleId) {
      const v = this.vehicles.find(v => v.id === victim.vehicleId);
      if (v) { v.riderId = null; v.vx = 0; v.vy = 0; }
      victim.vehicleId = null;
    }
    // Helper — handles bounty claim + combat streak escalation
    const handleCombatKill = (zoneType) => {
      // Claim victim's bounty if any
      if (victim.bountyValue > 0 && killer.accountEmail) {
        const claimed = victim.bountyValue;
        const c = db.adjustCoins(killer.accountEmail, claimed);
        if (c !== false) killer.coins = c;
        this.io.emit('chat', {system:true, text:`💀 ${killer.name} claimed the ⌬${claimed} bounty on ${victim.name}!`, color:'#ffc040'});
        victim.bountyValue = 0;
      }
      // Reset victim streak/bounty
      victim.combatStreak = 0;
      victim.bountyValue = 0;
      // Bump killer combat streak + check bounty thresholds
      killer.combatStreak++;
      for (const t of C.BOUNTY.THRESHOLDS) {
        if (killer.combatStreak === t.streak) {
          killer.bountyValue = t.amount;
          this.io.emit('chat', {system:true, text:`⚠ ${killer.name} is WANTED — ⌬${t.amount} bounty`, color:'#e03a30'});
          break;
        }
      }
      // Quest: streak5
      if (killer.combatStreak >= 5) this._questProgress(killer, 'streak5', 1);
      // Quest: zone-specific kills
      if (zoneType === 'pk') this._questProgress(killer, 'pk_kill', 1);
      else if (zoneType === 'kz') this._questProgress(killer, 'kz_kill', 1);
    };
    // Killzone (anywhere outside spar match + outside pk/vault)
    if (!inSameSpar && victim.zone.type !== 'pk' && victim.zone.type !== 'vault') {
      killer.streak++;
      victim.losses++; victim.streak = 0;
      victim.respawnTimer = 3;
      if (killer.accountEmail) {
        const c = db.adjustCoins(killer.accountEmail, C.ECONOMY.KILLZONE_KILL || 50);
        if (c !== false) killer.coins = c;
      }
      handleCombatKill('kz'); this._awardXp(killer, C.XP_AWARDS.KILL);
      this.io.emit('pkKill', {killerName:killer.name, victimName:victim.name, victimId:victim.id});
      return;
    }
    if (victim.zone.type === 'pk') {
      killer.pkKills = (killer.pkKills || 0) + 1;
      killer.streak++;
      victim.losses++; victim.streak = 0;
      victim.respawnTimer = C.PK.respawn;
      if (killer.accountEmail) {
        const c = db.adjustCoins(killer.accountEmail, C.ECONOMY.PK_KILL);
        if (c !== false) killer.coins = c;
        db.incrementStat(killer.accountEmail, 'pkKills', 1);
      }
      handleCombatKill('pk'); this._awardXp(killer, C.XP_AWARDS.PK_KILL);
      this._pkEventScore(killer);
      this.io.emit('pkKill', {killerName:killer.name, victimName:victim.name, victimId:victim.id});
    } else if (victim.zone.type === 'vault') {
      killer.streak++;
      victim.respawnTimer = C.VAULT_ZONE.respawn;
      if (killer.accountEmail) {
        const c = db.adjustCoins(killer.accountEmail, C.ECONOMY.VAULT_KILL);
        if (c !== false) killer.coins = c;
        db.incrementStat(killer.accountEmail, 'vaultKills', 1);
      }
      handleCombatKill('vault');
      this.io.emit('pkKill', {killerName:killer.name, victimName:victim.name, victimId:victim.id, vault:true});
    } else if (inSameSpar) {
      this._eliminateFromSpar(this.matches[victim.matchKey], victim.id, 'kill');
    }
  }

  // ── Hourly PK Arena event ─────────────────────────────────────
  _pkEventTick(now) {
    const cfg = C.PK_EVENT; if (!cfg) return;
    const ev = this.pkEvent;
    if (!ev.active && now >= ev.nextAt) this._startPkEvent(now);
    if (ev.active && now >= ev.endsAt) this._endPkEvent();
  }
  _startPkEvent(now) {
    const cfg = C.PK_EVENT;
    const ev = this.pkEvent;
    ev.active = true;
    ev.endsAt = now + cfg.durationMin * 60 * 1000;
    ev.nextAt = ev.endsAt + cfg.intervalMin * 60 * 1000;
    ev.scores = {}; ev.names = {};
    this.io.emit('pkEvent', {state:'start', endsAt:ev.endsAt, prize:cfg.prize, durationMin:cfg.durationMin});
    this.io.emit('pkFeed', {text:`⚔ PK ARENA EVENT LIVE — top squad wins ${cfg.prize}⌬ each · ${cfg.durationMin} min`, big:true});
  }
  _pkEventScore(player) {
    const ev = this.pkEvent;
    if (!ev.active || !player) return;
    const sqId = player.squadId;
    if (!sqId) return;           // only squad members score for the squad event
    ev.scores[sqId] = (ev.scores[sqId] || 0) + 1;
    ev.names[sqId] = player.squadName || sqId;
  }
  _endPkEvent() {
    const ev = this.pkEvent;
    ev.active = false;
    const cfg = C.PK_EVENT;
    // Find top squad by kills
    let topId = null, topKills = -1;
    for (const sqId in ev.scores) {
      if (ev.scores[sqId] > topKills) { topKills = ev.scores[sqId]; topId = sqId; }
    }
    if (topId && topKills > 0) {
      let paid = 0;
      for (const [, p] of this.players) {
        if (p.squadId === topId && p.accountEmail) {
          const c = db.adjustCoins(p.accountEmail, cfg.prize);
          if (c !== false) p.coins = c;
          paid++;
        }
      }
      const name = ev.names[topId] || 'a squad';
      this.io.emit('pkEvent', {state:'end', winnerSquad:name, kills:topKills, prize:cfg.prize});
      this.io.emit('pkFeed', {text:`🏆 ${name} won the PK Arena (${topKills} kills) — ${cfg.prize}⌬ to ${paid} member(s)`, big:true});
    } else {
      this.io.emit('pkEvent', {state:'end', winnerSquad:null});
      this.io.emit('pkFeed', {text:'PK Arena event ended — no squad scored', big:false});
    }
    ev.scores = {}; ev.names = {};
  }

  // ── Broadcast ────────────────────────────────────────────────
  // Coalesced: callers mark dirty; the tick emits at most every 200ms.
  // (Was rebuilt + emitted from ~11 call sites, incl. per-join/queue spam.)
  _broadcastRoom() { this._roomDirty = true; }
  _broadcastRoomNow() {
    const matches = {};
    for (const k in this.matches) {
      const m = this.matches[k];
      matches[k] = {
        state:m.state,
        fighters:m.fighters.map(id => {
          const p = this.players.get(id) || this.bots.get(id);
          return p ? {id, name:p.name, bot:!!p.isBot, alive:!!p.alive} : null;
        }).filter(Boolean),
        queue:m.queue.map(id => { const p = this.players.get(id); return p ? {id, name:p.name} : null; }).filter(Boolean),
        championName:m.championName, championStreak:m.championStreak,
        matchTimer:Math.ceil(m.matchTimer),
        aliveCount:this._aliveFighters ? this._aliveFighters(m).length : 0,
      };
    }
    const seats = [
      ...this.lobbySeats.map(s => ({id:s.id, x:s.x, y:s.y, type:s.type, occupied:!!s.occupant, kind:s.kind})),
      ...this.specSeats.map(s => ({id:s.id, x:s.x, y:s.y, type:s.type, occupied:!!s.occupant, kind:s.kind, sparKey:s.sparKey})),
      ...this.loungeSeats.map(s => ({id:s.id, x:s.x, y:s.y, type:s.type, occupied:!!s.occupant, kind:s.kind})),
    ];
    const online = [];
    for (const [id, p] of this.players) online.push({id, name:p.name, squadName:p.squadName});
    // Leaderboard: merge persistent account wins with live online players, dedupe by name.
    const board = {};
    for (const e of db.getTopByWins(8)) board[e.name] = e.wins;
    for (const [, p] of this.players) { if ((p.wins||0) > (board[p.name]||0)) board[p.name] = p.wins; }
    const leaderboard = Object.entries(board)
      .filter(([,w]) => w > 0)
      .sort((a,b) => b[1] - a[1]).slice(0, 3)
      .map(([name, wins]) => ({name, wins}));
    const pkEvent = this.pkEvent.active
      ? {active:true, endsAt:this.pkEvent.endsAt}
      : {active:false, nextAt:this.pkEvent.nextAt};
    this.io.emit('roomInfo', {total:this.players.size, max:C.MAX_PLAYERS, matches, seats, online, leaderboard, pkEvent});
  }

  // ─── Daily quests ─────────────────────────────────
  _questProgress(player, questType, amount) {
    if (!player || !player.accountEmail) return;
    const acc = db.getAccount(player.accountEmail);
    if (!acc) return;
    // Roll new daily quests if date changed
    const today = new Date().toISOString().slice(0, 10);
    if (!acc.dailyQuests || acc.dailyQuests.date !== today) {
      const pool = [...C.QUESTS.DAILY].sort(() => Math.random() - 0.5);
      acc.dailyQuests = {
        date: today,
        quests: pool.slice(0, C.QUESTS.DAILY_COUNT).map(q => ({...q, progress: 0, claimed: false})),
      };
    }
    for (const q of acc.dailyQuests.quests) {
      if (q.type === questType && !q.claimed) {
        q.progress = Math.min(q.target, q.progress + amount);
        if (q.progress >= q.target && !q.claimed) {
          q.claimed = true;
          const c = db.adjustCoins(player.accountEmail, q.reward);
          if (c !== false) player.coins = c;
          this.io.to(player.id).emit('chat', {system:true, text:`✓ Daily complete: ${q.name} (+⌬${q.reward})`, color:'#80e0c0'});
        }
      }
    }
    db.saveAccount(player.accountEmail);
  }

  // ─── Spectator betting ────────────────────────────
  _placeBet(sid, matchKey, fighterIdx, amount) {
    const p = this.players.get(sid);
    const m = this.matches[matchKey];
    if (!p || !m) return {ok:false, reason:'invalid'};
    if (m.state !== 'queued' && m.state !== 'countdown') return {ok:false, reason:'bets-closed'};
    if (p.coins < amount) return {ok:false, reason:'broke'};
    if (!m.bets) m.bets = {};
    if (m.bets[sid]) return {ok:false, reason:'already-bet'};
    const fighter = m.fighters[fighterIdx];
    if (!fighter) return {ok:false, reason:'bad-fighter'};
    // Deduct
    const c = db.adjustCoins(p.accountEmail, -amount);
    if (c === false) return {ok:false, reason:'broke'};
    p.coins = c;
    m.bets[sid] = {fighterIdx, amount, fighterId:fighter};
    this.io.to(sid).emit('chat', {system:true, text:`🎲 Bet ⌬${amount} placed`, color:'#80c0ff'});
    return {ok:true};
  }

  _resolveBets(m, winnerIds) {
    if (!m.bets) return;
    const winSet = new Set(winnerIds);
    let totalPool = 0, winnerPool = 0;
    for (const sid in m.bets) {
      const bet = m.bets[sid];
      totalPool += bet.amount;
      if (winSet.has(bet.fighterId)) winnerPool += bet.amount;
    }
    if (totalPool === 0) return;
    const houseCut = totalPool * C.BETTING.HOUSE_CUT;
    const payable = totalPool - houseCut;
    for (const sid in m.bets) {
      const bet = m.bets[sid];
      if (!winSet.has(bet.fighterId)) continue;
      const p = this.players.get(sid); if (!p) continue;
      const payout = winnerPool > 0 ? Math.floor(payable * (bet.amount / winnerPool)) : 0;
      if (p.accountEmail && payout > 0) {
        const c = db.adjustCoins(p.accountEmail, payout);
        if (c !== false) p.coins = c;
        this.io.to(sid).emit('chat', {system:true, text:`🎲 Bet won! +⌬${payout}`, color:'#80e0c0'});
      }
    }
  }

  // Emit identity (cold) payloads only for entities whose identity actually changed.
  // Cuts per-tick bandwidth by ~80% vs shipping every field 30x/sec.
  _broadcastIdentities(force) {
    this._idHashes ??= new Map();
    const changed = [];
    const seen = new Set();
    const check = (e) => {
      seen.add(e.id);
      const h = e.identityHash();
      if (force || this._idHashes.get(e.id) !== h) { this._idHashes.set(e.id, h); changed.push(e.toIdentity()); }
    };
    for (const [, p] of this.players) check(p);
    for (const [, b] of this.bots) check(b);
    // drop stale entries
    for (const id of this._idHashes.keys()) if (!seen.has(id)) this._idHashes.delete(id);
    if (changed.length) this.io.emit('identities', changed);
  }

  _broadcastSnap() {
    // Throttle to 30Hz — game logic stays at 60Hz, but snapshot every other tick
    this._snapCounter = (this._snapCounter || 0) + 1;
    if (this._snapCounter % 2 !== 0) return;

    // Identity deltas ride along at 6Hz (or immediately when someone joins/leaves).
    if (this._snapCounter % 10 === 0 || this._idDirty) { this._broadcastIdentities(false); this._idDirty = false; }

    // Vehicles: only send ones that actually moved / changed rider. Parked bikes are static
    // and were costing ~350 bytes every tick for nothing.
    const vehs = [];
    this._vehHash ??= new Map();
    for (const v of this.vehicles) {
      const rx = Math.round(v.x), ry = Math.round(v.y), ra = Math.round((v.angle||0)*1000)/1000;
      const h = rx + ',' + ry + ',' + ra + ',' + (v.riderId || '');
      if (this._vehHash.get(v.id) !== h) { this._vehHash.set(v.id, h); vehs.push({id:v.id, x:rx, y:ry, riderId:v.riderId, angle:ra}); }
    }
    const snapBullet = b => ({id:b.id, x:Math.round(b.x), y:Math.round(b.y), vx:Math.round(b.vx), vy:Math.round(b.vy), weapon:b.weapon});
    // Vault: only when it changes
    const vsnap = this.vault.snap();
    const vhash = JSON.stringify(vsnap);
    const vaultOut = (this._vaultHash !== vhash) ? (this._vaultHash = vhash, vsnap) : undefined;

    const players = [];
    for (const [, p] of this.players) players.push(p.toSnap());
    for (const [, b] of this.bots) players.push(b.toSnap());
    const out = { players, bullets: this.bullets.map(snapBullet) };
    if (vehs.length) out.vehicles = vehs;
    if (vaultOut) out.vault = vaultOut;
    this.io.emit('snapshot', out);
  }

}

module.exports = GameRoom;
