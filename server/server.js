'use strict';
// Motocross game backend: Unity Web build hosting, REST API under /api, WebSocket rooms at /ws.
const http = require('node:http');
const path = require('node:path');
const { upgrade } = require('./lib/ws');
const { Rooms } = require('./lib/rooms');
const { Store } = require('./lib/store');
const { createApi } = require('./lib/api');
const { createStatic } = require('./lib/static');
const { LIMITS } = require('./lib/common');
const { version } = require('./package.json');

function start(opts = {}) {
  const env = process.env;
  const config = {
    port: opts.port ?? Number(env.PORT || 8080),
    region: opts.region || env.REGION || 'local',
    regionName: opts.regionName || env.REGION_NAME || 'Local dev',
    webDir: path.resolve(opts.webDir || env.WEB_DIR || path.join(__dirname, '..', 'build', 'web')),
    dataDir: path.resolve(opts.dataDir || path.join(__dirname, 'data')),
    trustProxy: opts.trustProxy ?? env.TRUST_PROXY === '1',
  };
  const store = new Store(config.dataDir);
  const rooms = new Rooms(config.region);
  const api = createApi({ config, store, rooms, version });
  const serveStatic = createStatic(config.webDir);

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return res.writeHead(400).end(); }
    const handler = url.pathname.startsWith('/api/') ? api : serveStatic;
    handler(req, res, url).catch(err => {
      console.error(err);
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    let url = null;
    try { url = new URL(req.url, 'http://localhost'); } catch { /* answered below */ }
    if (url?.pathname !== '/ws') return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    const ws = upgrade(req, socket, head, LIMITS.maxMessage);
    if (ws) rooms.connect(ws, url.searchParams.get('room') || '');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, () => resolve({
      server, rooms, store, config,
      port: server.address().port,
      close() {
        rooms.close();
        server.closeAllConnections();
        return new Promise(done => server.close(done));
      },
    }));
  });
}

if (require.main === module) {
  start().then(
    ({ config, port }) => console.log(`[${config.region}] ${config.regionName}: http://localhost:${port} (web: ${config.webDir}, data: ${config.dataDir})`),
    err => { console.error(`could not start: ${err.message}`); process.exit(1); },
  );
}

module.exports = { start };
