'use strict';
// Rooms: players, 20 Hz state relay, rut log, chat/voice relay, race, heartbeat and expiry.
const crypto = require('node:crypto');
const { BIKES, LIMITS, cleanStr, isColor, isPlate } = require('./common');
const { Race } = require('./race');

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

const send = (ws, msg) => ws.send(JSON.stringify(msg));
const sendError = (ws, code, message) => send(ws, { t: 'error', code, message });
const pub = ({ id, name, number, color, bike, cosmetics }) => ({ id, name, number, color, bike, cosmetics });

class Room {
  constructor(code, track, visibility, name, region) {
    Object.assign(this, { code, track, visibility, name, region });
    this.players = new Map(); // id -> player, in join order
    this.nextId = 1;
    this.ruts = []; // ordered [x, z, r, d] stamps
    this.rutSeq = 0; // bumped by every ruts append and groom
    this.emptySince = Date.now();
    this.race = new Race(this);
  }

  info() {
    const { code, name, track, visibility, region } = this;
    return { code, name, track, visibility, region, players: this.players.size, maxPlayers: LIMITS.maxPlayers, race: { state: this.race.state } };
  }

  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const p of this.players.values()) if (p !== except) p.ws.send(s);
  }

  join(ws, h, now) {
    const id = this.nextId++;
    const cosmetics = h.cosmetics && typeof h.cosmetics === 'object' && JSON.stringify(h.cosmetics).length <= 8192 ? h.cosmetics : {};
    const p = {
      id, ws, cosmetics,
      name: cleanStr(h.name, 20) || `Rider ${id}`,
      number: isPlate(h.number) ? h.number : 0,
      color: isColor(h.color) ? h.color : '#ffffff',
      bike: BIKES.includes(h.bike) ? h.bike : 'varg-mx1',
      pending: null, // newest state since the last batch
    };
    this.players.set(id, p);
    send(ws, { t: 'welcome', you: id, room: this.info(), players: [...this.players.values()].map(pub), serverTime: now,
      ruts: { seq: this.rutSeq, stamps: this.ruts }, race: this.race.snapshot() });
    this.broadcast({ t: 'join', player: pub(p) }, p);
    this.race.playerJoined(p, now);
    return p;
  }

  leave(p, now) {
    this.players.delete(p.id);
    if (!this.players.size) this.emptySince = now;
    this.broadcast({ t: 'leave', id: p.id });
    this.race.playerLeft(p.id, now);
  }

  handle(p, m, now) {
    switch (m.t) {
      case 'state': {
        const { t, id, ...state } = m;
        p.pending = state;
        return;
      }
      case 'ruts':
        return this.addRuts(p, m.stamps);
      case 'groom':
        this.ruts = [];
        return this.broadcast({ t: 'groom', id: p.id, seq: ++this.rutSeq }, p);
      case 'drone':
        return this.broadcast({ t: 'drone', id: p.id, on: !!m.on, pos: m.pos, rot: m.rot }, p);
      case 'crash':
        return this.broadcast({ ...m, t: 'crash', id: p.id }, p);
      case 'lap':
        if (!Number.isInteger(m.lapMs) || m.lapMs <= 0) return sendError(p.ws, 'bad_lap', 'lapMs must be a positive integer');
        this.broadcast({ t: 'lap', id: p.id, lapMs: m.lapMs, sectorsMs: Array.isArray(m.sectorsMs) ? m.sectorsMs : [] }, p);
        return this.race.lap(p.id, m.lapMs, now);
      case 'chat': {
        const text = cleanStr(m.text, LIMITS.chatMax);
        return text && this.broadcast({ t: 'chat', id: p.id, text }, p);
      }
      case 'ping':
        return send(p.ws, { t: 'pong', ct: m.ct, st: now });
      case 'voice': {
        const to = this.players.get(m.to);
        if (!to || to === p) return sendError(p.ws, 'no_such_player', 'voice.to must be the id of another rider in this room');
        return send(to.ws, { t: 'voice', from: p.id, data: m.data });
      }
      case 'race': {
        const err = this.race.action(p, m, now);
        return err && sendError(p.ws, 'race_rejected', err);
      }
      case 'hello':
        return sendError(p.ws, 'already_joined', 'hello was already received');
      default:
        return sendError(p.ws, 'unknown_type', `unknown message type: ${m.t}`);
    }
  }

  addRuts(p, stamps) {
    if (!Array.isArray(stamps) || !stamps.every(s => Array.isArray(s) && s.length === 4 && s.every(Number.isFinite))) {
      return sendError(p.ws, 'bad_ruts', 'stamps must look like [[x, z, r, d], ...] with numbers');
    }
    if (!stamps.length) return;
    for (const s of stamps) this.ruts.push(s);
    if (this.ruts.length > LIMITS.rutCap) this.ruts.splice(0, this.ruts.length - LIMITS.rutCap); // oldest go first
    this.broadcast({ t: 'ruts', id: p.id, seq: ++this.rutSeq, stamps }, p);
  }

  // Sends every rider the newest states of the others as one {t:'states', list:[{id, ...state}]}.
  flush() {
    const fresh = [];
    for (const p of this.players.values()) {
      if (!p.pending) continue;
      fresh.push([p.id, JSON.stringify({ id: p.id, ...p.pending })]);
      p.pending = null;
    }
    if (!fresh.length) return;
    for (const p of this.players.values()) {
      if (p.ws.socket.writableLength > LIMITS.maxMessage) continue; // slow link: skip a batch, newer states follow
      const list = fresh.filter(([id]) => id !== p.id).map(([, json]) => json);
      if (list.length) p.ws.send(`{"t":"states","list":[${list.join(',')}]}`);
    }
  }
}

class Rooms {
  constructor(region) {
    this.region = region;
    this.byCode = new Map();
    this.sockets = new Set();
    this.lastPing = Date.now();
    this.timer = setInterval(() => this.tick(), LIMITS.tickMs);
    this.timer.unref();
  }

  create(track, visibility, name) {
    let code;
    do code = Array.from({ length: 5 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
    while (this.byCode.has(code));
    const room = new Room(code, track, visibility, name || `Room ${code}`, this.region);
    this.byCode.set(code, room);
    return room;
  }

  get(code) {
    return this.byCode.get(String(code).toUpperCase());
  }

  list() {
    return [...this.byCode.values()].filter(r => r.visibility === 'public').map(r => r.info());
  }

  // Takes a fresh WebSocket from /ws?room=CODE.
  connect(ws, code) {
    this.sockets.add(ws);
    const room = this.get(code);
    let player = null;
    const refuse = (c, message) => { sendError(ws, c, message); ws.close(1008, c); };
    ws.onclose = () => {
      this.sockets.delete(ws);
      if (player) room.leave(player, Date.now());
    };
    if (!room) return refuse('room_not_found', 'no room with that code (it may have expired)');
    ws.onmessage = data => {
      let m;
      try { m = JSON.parse(data); } catch { return sendError(ws, 'bad_json', 'messages must be JSON'); }
      if (!m || typeof m !== 'object' || typeof m.t !== 'string') return sendError(ws, 'bad_message', 'messages look like {"t": "...", ...}');
      try {
        if (player) return room.handle(player, m, Date.now());
        if (m.t !== 'hello') return refuse('hello_required', 'the first message must be hello');
        if (this.byCode.get(room.code) !== room) return refuse('room_not_found', 'this room has expired');
        if (room.players.size >= LIMITS.maxPlayers) return refuse('room_full', `rooms hold ${LIMITS.maxPlayers} riders`);
        player = room.join(ws, m, Date.now());
      } catch (e) {
        console.error(e);
        sendError(ws, 'server_error', 'the server could not handle that message');
      }
    };
  }

  tick() {
    const now = Date.now();
    for (const room of this.byCode.values()) {
      if (!room.players.size && now - room.emptySince > LIMITS.roomTtlMs) { this.byCode.delete(room.code); continue; }
      room.flush();
      room.race.tick(now);
    }
    const ping = now - this.lastPing >= LIMITS.pingEveryMs;
    if (ping) this.lastPing = now;
    for (const ws of this.sockets) {
      if (now - ws.lastSeen > LIMITS.silentMs) ws.terminate();
      else if (ping) ws.ping();
    }
  }

  close() {
    clearInterval(this.timer);
    for (const ws of this.sockets) ws.terminate();
  }
}

module.exports = { Rooms };
