'use strict';
// Shared game rules and limits. Tests shorten the timings by mutating LIMITS.

const TRACKS = ['switchback', 'blen-nelen', 'bluebud', 'sorel-point', 'sundown'];
const RANKED_TRACKS = TRACKS.filter(t => t !== 'sundown'); // sundown is free roam: no rankings
const STYLES = ['sim', 'arc'];
const BIKES = ['varg-mx1', 'varg-sm', 'talaria-komodo-mx', '125', '250', '450f', '250f', 'pit'];

const LIMITS = {
  maxPlayers: 16,
  maxRooms: 1000,
  roomTtlMs: 10 * 60_000, // a room lives this long after its last rider leaves
  rutCap: 200_000,
  chatMax: 200,
  maxMessage: 1 << 20, // inbound WebSocket message cap
  timesPerMinute: 30, // POST /api/times per IP
  tickMs: 50, // 20 Hz state batches
  pingEveryMs: 5000,
  silentMs: 15_000, // drop clients we have not heard from (pongs count)
  stagingAutoMs: 20_000,
  countdownMinMs: 3000,
  countdownMaxMs: 6000,
  finishWindowMs: 60_000,
  resultsMs: 15_000,
  defaultLaps: 3,
};

// Removes control/format characters, trims, and caps the length in code points.
function cleanStr(s, max) {
  if (typeof s !== 'string') return '';
  return Array.from(s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()).slice(0, max).join('').trim();
}

const isColor = c => typeof c === 'string' && /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(c);
const isPlate = n => Number.isInteger(n) && n >= 0 && n <= 999;
const httpError = (status, message) => Object.assign(new Error(message), { status });

module.exports = { TRACKS, RANKED_TRACKS, STYLES, BIKES, LIMITS, cleanStr, isColor, isPlate, httpError };
