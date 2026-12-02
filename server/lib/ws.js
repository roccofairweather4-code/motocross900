'use strict';
// WebSocket server endpoint per RFC 6455: handshake, masking, text/binary frames,
// fragmentation, ping/pong and the close handshake. No extensions or subprotocols.
const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const acceptKey = key => crypto.createHash('sha1').update(key + GUID).digest('base64');

// Answers an HTTP upgrade request. Returns a WebSocket, or null after refusing a bad handshake.
function upgrade(req, socket, head, maxMessage) {
  const h = req.headers;
  const key = h['sec-websocket-key'];
  if (h['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\n\r\n');
    return null;
  }
  if (req.method !== 'GET' || !/\bwebsocket\b/i.test(h.upgrade || '') || !/\bupgrade\b/i.test(h.connection || '') ||
      !key || Buffer.from(key, 'base64').length !== 16) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
  return new WebSocket(socket, head, maxMessage);
}

// Server frames are never masked or fragmented.
function frame(op, payload) {
  const n = payload.length;
  const ext = n < 126 ? 0 : n < 65536 ? 2 : 8;
  const head = Buffer.alloc(2 + ext);
  head[0] = 0x80 | op;
  head[1] = ext === 0 ? n : ext === 2 ? 126 : 127;
  if (ext === 2) head.writeUInt16BE(n, 2);
  if (ext === 8) head.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([head, payload]);
}

function closePayload(code, reason) {
  const p = Buffer.alloc(2);
  p.writeUInt16BE(code);
  return Buffer.concat([p, Buffer.from(reason).subarray(0, 123)]); // control frames carry <= 125 bytes
}

const validCloseCode = c => (c >= 1000 && c <= 1014 && c !== 1004 && c !== 1005 && c !== 1006) || (c >= 3000 && c <= 4999);

class WebSocket {
  constructor(socket, head, maxMessage = 1 << 20) {
    this.socket = socket;
    this.maxMessage = maxMessage;
    this.open = true; // until we send a close frame or the socket drops
    this.lastSeen = Date.now(); // any inbound bytes count, pongs included
    this.onmessage = () => {}; // (data: string | Buffer, isBinary)
    this.onclose = () => {}; // (code, reason), called once
    this._buf = Buffer.alloc(0);
    this._frags = null; // fragments of the message being received
    this._done = false;
    socket.setNoDelay(true);
    socket.on('data', d => this._data(d));
    socket.on('close', () => this._finish(1006, ''));
    socket.on('error', () => socket.destroy());
    if (head && head.length) this._data(head);
  }

  send(data) {
    if (!this.open) return;
    const bin = Buffer.isBuffer(data);
    this.socket.write(frame(bin ? 2 : 1, bin ? data : Buffer.from(String(data))));
  }

  ping() {
    if (this.open) this.socket.write(frame(9, Buffer.alloc(0)));
  }

  close(code = 1000, reason = '') {
    this._sendClose(closePayload(code, reason));
    this._finish(code, reason);
  }

  terminate() {
    this.socket.destroy();
    this._finish(1006, '');
  }

  _sendClose(payload) {
    if (!this.open) return;
    this.open = false;
    this.socket.end(frame(8, payload));
    setTimeout(() => this.socket.destroy(), 2000).unref(); // the peer gets 2 s to finish the close handshake
  }

  _finish(code, reason) {
    if (this._done) return;
    this._done = true;
    this.open = false;
    this.onclose(code, reason);
  }

  _fail(code, reason) {
    this.close(code, reason);
    return false;
  }

  _data(chunk) {
    if (this._done) return;
    this.lastSeen = Date.now();
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    while (!this._done && this._parse()) { /* one frame per pass */ }
  }

  // Consumes one frame; false when more bytes are needed or the connection failed.
  _parse() {
    const b = this._buf;
    if (b.length < 2) return false;
    const fin = (b[0] & 0x80) !== 0;
    const op = b[0] & 0x0f;
    let len = b[1] & 0x7f;
    let off = 2;
    if (b[0] & 0x70) return this._fail(1002, 'reserved bits set');
    if (!(b[1] & 0x80)) return this._fail(1002, 'client frames must be masked');
    if (op > 10 || (op > 2 && op < 8)) return this._fail(1002, 'bad opcode');
    if (op >= 8 && (!fin || len > 125)) return this._fail(1002, 'bad control frame');
    if (len === 126) {
      if (b.length < 4) return false;
      len = b.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (b.length < 10) return false;
      if (b.readUInt32BE(2) !== 0) return this._fail(1009, 'message too big');
      len = b.readUInt32BE(6);
      off = 10;
    }
    if (len > this.maxMessage) return this._fail(1009, 'message too big');
    if (b.length < off + 4 + len) return false;
    const mask = b.subarray(off, off + 4);
    const data = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
    this._buf = b.subarray(off + 4 + len);
    this._frame(fin, op, data);
    return true;
  }

  _frame(fin, op, data) {
    if (op === 8) return this._onClose(data);
    if (op === 9) return this.open && this.socket.write(frame(10, data));
    if (op === 10) return; // pong: lastSeen is already updated
    if (op === 0 && !this._frags) return this._fail(1002, 'unexpected continuation frame');
    if (op !== 0) {
      if (this._frags) return this._fail(1002, 'expected a continuation frame');
      this._frags = [];
      this._fragOp = op;
      this._fragLen = 0;
    }
    this._fragLen += data.length;
    if (this._fragLen > this.maxMessage) return this._fail(1009, 'message too big');
    this._frags.push(data);
    if (!fin) return;
    const msg = Buffer.concat(this._frags);
    const isText = this._fragOp === 1;
    this._frags = null;
    if (!isText) return this.onmessage(msg, true);
    let s;
    try { s = utf8.decode(msg); } catch { return this._fail(1007, 'invalid UTF-8'); }
    this.onmessage(s, false);
  }

  _onClose(data) {
    let code = 1005;
    let reason = '';
    if (data.length === 1) return this._fail(1002, 'bad close frame');
    if (data.length >= 2) {
      code = data.readUInt16BE(0);
      if (!validCloseCode(code)) return this._fail(1002, 'bad close code');
      try { reason = utf8.decode(data.subarray(2)); } catch { return this._fail(1007, 'invalid UTF-8'); }
    }
    this._sendClose(data.subarray(0, 2)); // echo the status code
    this._finish(code, reason);
  }
}

module.exports = { upgrade, acceptKey, WebSocket };
