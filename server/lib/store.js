'use strict';
// Lap times and ghosts on disk: data/times.json (rewritten atomically) and data/ghosts/<id>.json.
// shortcut: times.json is rewritten whole on every submission; move to an append-only log once it passes ~50 MB.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { RANKED_TRACKS, STYLES, BIKES, cleanStr, isColor, isPlate, httpError } = require('./common');

const GHOST_ID = /^[a-f0-9]{16}$/;
const TOP_GHOSTS = 50;
const byLap = (a, b) => a.lapMs - b.lapMs || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

function validateTime(b) {
  const need = (ok, msg) => { if (!ok) throw httpError(400, msg); };
  need(typeof b.clientId === 'string' && /^[\w-]{8,64}$/.test(b.clientId), 'clientId must be 8-64 characters of A-Z a-z 0-9 _ -');
  const name = cleanStr(b.name, 20);
  need(name, 'name is required');
  need(isPlate(b.number), 'number must be an integer from 0 to 999');
  need(isColor(b.color), 'color must be hex like #ff8800');
  need(RANKED_TRACKS.includes(b.track), `track must be one of ${RANKED_TRACKS.join(', ')}`);
  need(Number.isInteger(b.courseVersion) && b.courseVersion >= 0, 'courseVersion must be a non-negative integer');
  need(STYLES.includes(b.style), 'style must be sim or arc');
  need(BIKES.includes(b.bike), `bike must be one of ${BIKES.join(', ')}`);
  need(Number.isInteger(b.lapMs) && b.lapMs >= 20000 && b.lapMs <= 900000, 'lapMs must be an integer from 20000 to 900000');
  const s = b.sectorsMs;
  need(Array.isArray(s) && s.length >= 1 && s.length <= 32 && s.every(x => Number.isInteger(x) && x > 0), 'sectorsMs must be 1-32 positive integers');
  need(Math.abs(s.reduce((a, x) => a + x, 0) - b.lapMs) <= 5, 'sectorsMs must add up to lapMs (within 5 ms)');
  const samples = b.ghost?.samples;
  need(Array.isArray(samples) && samples.length >= 2, 'ghost.samples must be an array of at least 2 samples');
  for (let i = 0; i < samples.length; i++) {
    const t = samples[i]?.t;
    need(Number.isFinite(t) && (i === 0 || t > samples[i - 1].t), 'ghost.samples[].t must be numbers (ms) that keep increasing');
  }
  need(Math.abs(samples[samples.length - 1].t - samples[0].t - b.lapMs) <= b.lapMs * 0.02, 'ghost duration must be within 2% of lapMs');
  const { clientId, number, color, track, courseVersion, style, bike, lapMs } = b;
  return { clientId, name, number, color, track, courseVersion, style, bike, lapMs, sectorsMs: s };
}

async function writeAtomic(file, data) {
  const tmp = `${file}.tmp`;
  const fh = await fs.promises.open(tmp, 'w');
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  for (let i = 0; ; i++) {
    try {
      return await fs.promises.rename(tmp, file);
    } catch (e) { // Windows: scanners and indexers can lock the target for a moment
      if (i >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      await new Promise(r => setTimeout(r, 50 * (i + 1)));
    }
  }
}

function load(file) {
  if (!fs.existsSync(file)) return [];
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(v)) return v;
  } catch { /* fall through */ }
  const aside = `${file}.corrupt-${Date.now()}`;
  fs.renameSync(file, aside); // keep the bad file instead of overwriting it on the next save
  console.error(`times.json was unreadable; moved it to ${aside} and started empty`);
  return [];
}

class Store {
  constructor(dir) {
    this.file = path.join(dir, 'times.json');
    this.ghostDir = path.join(dir, 'ghosts');
    fs.mkdirSync(this.ghostDir, { recursive: true });
    this.times = load(this.file);
    this.chain = Promise.resolve();
    this.queued = null;
  }

  ghostFile(id) {
    return path.join(this.ghostDir, `${id}.json`);
  }

  readGhost(id) {
    return GHOST_ID.test(id) ? fs.promises.readFile(this.ghostFile(id)).catch(() => null) : Promise.resolve(null);
  }

  async submit(body) {
    const rec = validateTime(body);
    rec.id = rec.ghostId = crypto.randomBytes(8).toString('hex');
    rec.date = new Date().toISOString();
    await writeAtomic(this.ghostFile(rec.id), JSON.stringify(body.ghost)); // first, so times.json never points at a missing ghost
    // No awaits from here to save(): concurrent submissions cannot interleave.
    const personalBest = this.times.every(r => r.clientId !== rec.clientId || r.track !== rec.track || r.style !== rec.style ||
      r.bike !== rec.bike || r.courseVersion !== rec.courseVersion || rec.lapMs < r.lapMs);
    this.times.push(rec);
    const dropped = this.prune(rec);
    // Where this lap places on the merged (all bikes) board, counting the player's own faster entries.
    const rank = 1 + this.board(rec.track, rec.style, 'all').filter(r => r !== rec && r.lapMs <= rec.lapMs).length;
    const ghostId = rec.ghostId;
    await this.save();
    await Promise.all(dropped.map(id => fs.promises.unlink(this.ghostFile(id)).catch(() => {})));
    return { ok: true, ghostId, rank, personalBest };
  }

  // Ghosts stay for each player's best per (track, style, bike, courseVersion) and the top 50 of (track, style, bike).
  // Returns the ghost ids that lost their place.
  prune({ track, style, bike }) {
    const group = this.times.filter(r => r.track === track && r.style === style && r.bike === bike).sort(byLap);
    const keep = new Set(group.slice(0, TOP_GHOSTS).map(r => r.id));
    const seen = new Set();
    for (const r of group) {
      const k = `${r.clientId}|${r.courseVersion}`;
      if (!seen.has(k)) { seen.add(k); keep.add(r.id); }
    }
    const dropped = [];
    for (const r of group) if (r.ghostId && !keep.has(r.id)) { dropped.push(r.ghostId); r.ghostId = null; }
    return dropped;
  }

  // Best lap per (clientId, bike) for a track/style, fastest first; bike 'all' merges every bike.
  board(track, style, bike) {
    const best = new Map();
    for (const r of this.times) {
      if (r.track !== track || r.style !== style || (bike !== 'all' && r.bike !== bike)) continue;
      const k = `${r.clientId}|${r.bike}`;
      const b = best.get(k);
      if (!b || byLap(r, b) < 0) best.set(k, r);
    }
    return [...best.values()].sort(byLap);
  }

  leaderboard(track, style, bike, limit) {
    return this.board(track, style, bike).slice(0, limit).map((r, i) => ({
      rank: i + 1, name: r.name, number: r.number, color: r.color, bike: r.bike, style: r.style,
      lapMs: r.lapMs, sectorsMs: r.sectorsMs, ghostId: r.ghostId, courseVersion: r.courseVersion, date: r.date,
    }));
  }

  // Coalesces concurrent saves; each caller resolves after a write that includes its record.
  save() {
    if (!this.queued) {
      this.queued = this.chain.then(() => {
        this.queued = null;
        return writeAtomic(this.file, JSON.stringify(this.times));
      });
      this.chain = this.queued.catch(() => {});
    }
    return this.queued;
  }
}

module.exports = { Store };
