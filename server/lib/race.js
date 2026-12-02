'use strict';
// Server-authoritative race state machine, one per room. All times are server Date.now() ms.
// idle -> staging -> countdown -> running -> finished -> idle
const crypto = require('node:crypto');
const { LIMITS } = require('./common');

class Race {
  constructor(room) { // room: { players: Map(id -> {id, name, number}), broadcast(msg) }
    this.room = room;
    this.reset();
  }

  reset() {
    this.state = 'idle';
    this.laps = LIMITS.defaultLaps;
    this.entrants = [];
    this.stagedAt = this.gateDropAt = this.startAt = this.finishBy = this.idleAt = null;
    this.results = null;
  }

  snapshot() {
    const { state, laps, gateDropAt, startAt, finishBy, results } = this;
    const entrants = this.entrants.map(({ id, name, number, lane, ready, watching, lapsDone, totalMs, lateJoin, dnf }) =>
      ({ id, name, number, lane, ready, watching, lapsDone, totalMs, lateJoin, dnf }));
    return { state, laps, entrants, gateDropAt, startAt, finishBy, results };
  }

  emit() {
    this.room.broadcast({ t: 'race', ...this.snapshot() });
  }

  find(id) {
    return this.entrants.find(e => e.id === id);
  }

  add(p, now, lateJoin = false) {
    const lane = lateJoin ? null : Math.max(0, ...this.entrants.map(e => e.lane || 0)) + 1;
    this.entrants.push({ id: p.id, name: p.name, number: p.number, lane, ready: false, watching: false,
      lapsDone: 0, totalMs: 0, lateJoin, dnf: false, joinedAt: now, startAt: null, finishedAt: null });
  }

  // Handles {t:'race', action}. Returns an error message, or undefined when applied.
  action(p, m, now) {
    const e = this.find(p.id);
    switch (m.action) {
      case 'stage': {
        if (this.state !== 'idle') return 'a race is already on';
        const laps = m.laps ?? LIMITS.defaultLaps;
        if (!Number.isInteger(laps) || laps < 1 || laps > 20) return 'laps must be an integer from 1 to 20';
        Object.assign(this, { state: 'staging', laps, stagedAt: now });
        for (const q of this.room.players.values()) this.add(q, now); // lanes in join order
        break;
      }
      case 'ready':
      case 'unready':
      case 'watch':
        if (this.state !== 'staging' || !e) return 'only possible while staging';
        e.ready = m.action === 'ready';
        e.watching = m.action === 'watch';
        break;
      case 'join':
        if (this.state === 'staging') {
          if (e) e.watching = false;
          else this.add(p, now);
        } else if (this.state === 'running') {
          if (e && !e.watching) return 'you are already racing';
          if (e) Object.assign(e, { watching: false, lateJoin: true, lane: null, joinedAt: now });
          else this.add(p, now, true);
        } else return 'there is no race to join';
        break;
      case 'cancel':
        if (!['staging', 'countdown', 'running'].includes(this.state)) return 'there is no race to cancel';
        if (!e || e.watching) return 'only riders in the race can cancel it';
        this.reset();
        break;
      default:
        return 'unknown race action';
    }
    this.update(now);
    this.emit();
  }

  playerJoined(p, now) {
    if (this.state !== 'staging') return;
    this.add(p, now);
    this.emit();
  }

  playerLeft(id, now) {
    const e = this.find(id);
    if (!e || this.state === 'finished') return;
    if (this.state === 'staging') this.entrants.splice(this.entrants.indexOf(e), 1);
    else e.dnf = true;
    this.update(now);
    this.emit();
  }

  // A rider crossed the timing line.
  lap(id, lapMs, now) {
    const e = this.find(id);
    if (this.state !== 'running' || !e || e.watching || e.dnf || e.finishedAt) return;
    if (e.lateJoin && e.startAt === null) {
      // Late joiners race from their first timing-line crossing after joining.
      if (now - lapMs < e.joinedAt) { e.startAt = now; return; } // that lap began before they joined
      e.startAt = now - lapMs;
    }
    e.lapsDone++;
    e.totalMs = now - (e.lateJoin ? e.startAt : this.startAt);
    if (e.lapsDone >= this.laps) {
      e.finishedAt = now;
      this.finishBy ??= now + LIMITS.finishWindowMs; // the first finisher opens the finish window
    }
    this.update(now);
    this.emit();
  }

  tick(now) {
    if (this.update(now)) this.emit();
  }

  // Time- and roster-driven transitions. Returns true when the state changed.
  update(now) {
    const riders = this.entrants.filter(e => !e.watching);
    switch (this.state) {
      case 'staging': {
        if (!this.entrants.length) { this.reset(); return true; }
        const ready = riders.filter(e => e.ready).length;
        if (!ready || (ready < riders.length && now - this.stagedAt < LIMITS.stagingAutoMs)) return false;
        for (const e of riders) if (!e.ready) e.watching = true; // did not ready up in time
        this.state = 'countdown';
        this.gateDropAt = now + crypto.randomInt(LIMITS.countdownMinMs, LIMITS.countdownMaxMs + 1);
        return true;
      }
      case 'countdown':
        if (riders.every(e => e.dnf)) { this.reset(); return true; }
        if (now < this.gateDropAt) return false;
        this.state = 'running';
        this.startAt = this.gateDropAt;
        return true;
      case 'running':
        if (!riders.every(e => e.dnf || e.finishedAt) && !(this.finishBy && now >= this.finishBy)) return false;
        this.state = 'finished';
        this.idleAt = now + LIMITS.resultsMs;
        this.results = riders.slice().sort((a, b) => b.lapsDone - a.lapsDone || a.totalMs - b.totalMs)
          .map(({ id, name, number, lapsDone, totalMs, lateJoin, dnf }, i) => ({ pos: i + 1, id, name, number, lapsDone, totalMs, lateJoin, dnf }));
        return true;
      case 'finished':
        if (now < this.idleAt) return false;
        this.reset();
        return true;
      default:
        return false;
    }
  }
}

module.exports = { Race };
