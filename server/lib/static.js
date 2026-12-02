'use strict';
// Serves the Unity Web build: MIME types, Unity's pre-compressed .br/.gz files, SPA deep links.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.symbols': 'application/octet-stream',
  '.unityweb': 'application/octet-stream',
  '.bundle': 'application/octet-stream',
  '.json': 'application/json',
  '.css': 'text/css',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};
const ENCODINGS = { '.br': 'br', '.gz': 'gzip' };
const SPA_ROUTE = /^\/(rooms|leaderboards|how-to-ride|ride\/[^/]+|room\/[^/]+)?\/?$/;

const text = (res, status, body) => res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(body);

async function sendIndex(req, res, webDir) {
  let html;
  try { html = await fs.promises.readFile(path.join(webDir, 'index.html'), 'utf8'); } catch {
    return text(res, 404, `index.html not found in ${webDir}: build the Unity Web player there or set WEB_DIR`);
  }
  // Unity's template uses relative URLs (Build/..., TemplateData/...); a base tag keeps them working on /room/CODE etc.
  if (!/<base\s/i.test(html)) html = html.replace(/<head(\s[^>]*)?>/i, m => `${m}<base href="/">`);
  const body = Buffer.from(html);
  res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-cache', 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function createStatic(webDir) {
  return async function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'Method not allowed');
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { return text(res, 400, 'Bad path'); }
    if (SPA_ROUTE.test(rel)) return sendIndex(req, res, webDir);
    const file = path.join(webDir, rel);
    if (!file.startsWith(webDir + path.sep) || rel.includes('\0')) return text(res, 404, 'Not found');
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st || !st.isFile()) return text(res, 404, 'Not found');

    const ext = path.extname(file).toLowerCase();
    const enc = ENCODINGS[ext];
    const type = TYPES[path.extname(enc ? file.slice(0, -ext.length) : file).toLowerCase()] || 'application/octet-stream';
    // Browsers only accept br over HTTPS/localhost; clients that do not accept the encoding get it decompressed here.
    const decode = enc && !(req.headers['accept-encoding'] || '').includes(enc);
    const etag = `W/"${st.size}-${Math.round(st.mtimeMs)}${decode ? '-decoded' : ''}"`;
    const headers = { 'Cache-Control': 'no-cache', ETag: etag };
    if (enc) headers.Vary = 'Accept-Encoding';
    if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();
    headers['Content-Type'] = type;
    if (enc && !decode) headers['Content-Encoding'] = enc;
    if (!decode) headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    const src = fs.createReadStream(file).on('error', () => res.destroy());
    if (!decode) return src.pipe(res);
    src.pipe(enc === 'br' ? zlib.createBrotliDecompress() : zlib.createGunzip()).on('error', () => res.destroy()).pipe(res);
  };
}

module.exports = { createStatic };
