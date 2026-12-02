'use strict';
// REST JSON API under /api. Every response carries Access-Control-Allow-Origin: *.
const zlib = require('node:zlib');
const { TRACKS, RANKED_TRACKS, STYLES, BIKES, LIMITS, cleanStr, httpError } = require('./common');

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
const PREFLIGHT = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function sendJson(res, status, body, extra) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { ...JSON_HEADERS, 'Content-Length': buf.length, ...extra }).end(buf);
}

// Reads a JSON object body of at most `limit` bytes. Oversized bodies are drained and refused with 413.
function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size <= limit) chunks.push(c);
      else if (size > 4 * limit) { reject(httpError(413, `body over ${limit} bytes`)); req.destroy(); }
    });
    req.on('end', () => {
      if (size > limit) return reject(httpError(413, `body over ${limit} bytes`));
      let v;
      try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject(httpError(400, 'body must be JSON')); }
      if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(httpError(400, 'body must be a JSON object'));
      resolve(v);
    });
    req.on('error', reject);
  });
}

function createApi({ config, store, rooms, version }) {
  const hits = new Map(); // ip -> timestamps of POST /api/times in the last minute

  function rateLimited(ip, now) {
    if (hits.size > 10_000) for (const [k, v] of hits) if (now - v[v.length - 1] > 60_000) hits.delete(k);
    const recent = (hits.get(ip) || []).filter(t => now - t < 60_000);
    const limited = recent.length >= LIMITS.timesPerMinute;
    if (!limited) recent.push(now);
    hits.set(ip, recent);
    return limited;
  }

  const clientIp = req =>
    (config.trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;

  return async function api(req, res, url) {
    const p = url.pathname;
    const m = req.method;
    const q = url.searchParams;
    let match;
    try {
      if (m === 'OPTIONS') return res.writeHead(204, PREFLIGHT).end();

      if (m === 'GET' && p === '/api/health') {
        return sendJson(res, 200, { ok: true, region: config.region, regionName: config.regionName, version, serverTime: Date.now() });
      }

      if (m === 'GET' && p === '/api/rooms') {
        const region = q.get('region') || 'all';
        return sendJson(res, 200, region === 'all' || region === config.region ? rooms.list() : []);
      }

      if (m === 'POST' && p === '/api/rooms') {
        const b = await readJson(req, 16 * 1024);
        if (!TRACKS.includes(b.track)) throw httpError(400, `track must be one of ${TRACKS.join(', ')}`);
        if (b.visibility !== 'public' && b.visibility !== 'unlisted') throw httpError(400, "visibility must be 'public' or 'unlisted'");
        if (rooms.byCode.size >= LIMITS.maxRooms) throw httpError(503, 'this server is full, try another region');
        const room = rooms.create(b.track, b.visibility, cleanStr(b.name, 32));
        return sendJson(res, 201, { code: room.code, joinPath: `/room/${room.code}`, room: room.info() });
      }

      if (m === 'GET' && (match = p.match(/^\/api\/rooms\/([^/]+)$/))) {
        const room = rooms.get(match[1]);
        if (!room) throw httpError(404, 'room not found');
        return sendJson(res, 200, room.info());
      }

      if (m === 'GET' && p === '/api/leaderboard') {
        const track = q.get('track');
        const style = q.get('style') || 'sim';
        const bike = q.get('bike') || 'all';
        const limit = q.has('limit') ? Number(q.get('limit')) : 50;
        if (track === 'sundown') throw httpError(400, 'sundown is free roam and has no rankings');
        if (!RANKED_TRACKS.includes(track)) throw httpError(400, `track must be one of ${RANKED_TRACKS.join(', ')}`);
        if (!STYLES.includes(style)) throw httpError(400, 'style must be sim or arc');
        if (bike !== 'all' && !BIKES.includes(bike)) throw httpError(400, `bike must be all or one of ${BIKES.join(', ')}`);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw httpError(400, 'limit must be an integer from 1 to 100');
        return sendJson(res, 200, { entries: store.leaderboard(track, style, bike, limit) });
      }

      if (m === 'POST' && p === '/api/times') {
        if (rateLimited(clientIp(req), Date.now())) throw httpError(429, 'too many submissions, try again in a minute');
        return sendJson(res, 200, await store.submit(await readJson(req, 2 * 1024 * 1024)));
      }

      if (m === 'GET' && (match = p.match(/^\/api\/ghosts\/([^/]+)$/))) {
        const ghost = await store.readGhost(match[1]);
        if (!ghost) throw httpError(404, 'ghost not found');
        if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
          return res.writeHead(200, { ...JSON_HEADERS, 'Content-Length': ghost.length }).end(ghost);
        }
        const gz = await new Promise((ok, fail) => zlib.gzip(ghost, (e, out) => (e ? fail(e) : ok(out))));
        return res.writeHead(200, { ...JSON_HEADERS, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Content-Length': gz.length }).end(gz);
      }

      throw httpError(404, 'not found');
    } catch (e) {
      if (!e.status) console.error(e);
      if (res.headersSent) return res.destroy();
      sendJson(res, e.status || 500, { error: e.status ? e.message : 'internal error' });
    }
  };
}

module.exports = { createApi };
