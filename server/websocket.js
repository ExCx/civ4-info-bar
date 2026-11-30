'use strict';

const crypto = require('node:crypto');
const EventEmitter = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 4 * 1024 * 1024;
const MAX_BUFFER = 8 * 1024 * 1024;

class WebSocketClient extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.isAlive = true;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', () => this.close());
    socket.on('close', () => this._markClosed());
  }

  send(text) {
    if (this.closed) return;
    const payload = Buffer.from(String(text), 'utf8');
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x81;
      header[1] = length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch (error) {
      this._markClosed();
    }
  }

  ping() {
    if (this.closed) return;
    try {
      this.socket.write(Buffer.from([0x89, 0x00]));
    } catch (error) {
      this._markClosed();
    }
  }

  close() {
    if (this.closed) return;
    try {
      this.socket.write(Buffer.from([0x88, 0x02, 0x03, 0xE8]));
      this.socket.end();
    } catch (error) {
      this.socket.destroy();
    }
    this._markClosed();
  }

  destroy() {
    this.socket.destroy();
    this._markClosed();
  }

  _markClosed() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_BUFFER) {
      this.destroy();
      return;
    }
    this._parseFrames();
  }

  _parseFrames() {
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (length === 126) {
        if (this.buffer.length < offset + 2) return;
        length = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (this.buffer.length < offset + 8) return;
        const longLength = this.buffer.readBigUInt64BE(offset);
        offset += 8;
        if (longLength > BigInt(MAX_PAYLOAD)) {
          this.destroy();
          return;
        }
        length = Number(longLength);
      }
      if (length > MAX_PAYLOAD) {
        this.destroy();
        return;
      }

      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) return;

      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (mask) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= mask[i % 4];
        }
      }
      this._handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      this.close();
      return;
    }
    if (opcode === 0x9) {
      this._sendControl(0xA, payload);
      return;
    }
    if (opcode === 0xA) {
      this.isAlive = true;
      return;
    }
    if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      if (opcode !== 0x0) this.fragmentOpcode = opcode;
      this.fragments.push(payload);
      if (!fin) return;
      const message = Buffer.concat(this.fragments);
      this.fragments = [];
      if (this.fragmentOpcode === 0x1) this.emit('message', message.toString('utf8'));
      return;
    }
    this.destroy();
  }

  _sendControl(opcode, payload) {
    if (this.closed) return;
    const body = Buffer.from(payload || Buffer.alloc(0));
    const header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = body.length;
    try {
      this.socket.write(Buffer.concat([header, body]));
    } catch (error) {
      this._markClosed();
    }
  }
}

/** Attach a dependency-free WebSocket hub on `httpServer` at `pathname`. */
function createHub(httpServer, pathname = '/ws') {
  const hub = new EventEmitter();
  hub.clients = new Set();

  httpServer.on('upgrade', (request, socket, head) => {
    let pathOnly;
    try {
      pathOnly = new URL(request.url, 'http://localhost').pathname;
    } catch (error) {
      socket.destroy();
      return;
    }
    if (pathOnly !== pathname || request.headers.upgrade !== 'websocket') {
      socket.destroy();
      return;
    }
    const key = request.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Accept: ' + accept,
        '',
        '',
      ].join('\r\n')
    );
    const client = new WebSocketClient(socket);
    if (head && head.length > 0) client._onData(head);
    hub.clients.add(client);
    client.on('close', () => hub.clients.delete(client));
    hub.emit('connection', client);
  });

  hub.broadcast = (text) => {
    for (const client of hub.clients) {
      if (!client.closed) client.send(text);
    }
  };

  hub.startHeartbeat = (intervalMs = 30000) => {
    const timer = setInterval(() => {
      for (const client of hub.clients) {
        if (client.closed) continue;
        if (!client.isAlive) {
          client.destroy();
          continue;
        }
        client.isAlive = false;
        client.ping();
      }
    }, intervalMs);
    timer.unref?.();
    hub.heartbeat = timer;
  };

  hub.closeAll = () => {
    if (hub.heartbeat) clearInterval(hub.heartbeat);
    for (const client of hub.clients) client.close();
    hub.clients.clear();
  };

  return hub;
}

module.exports = { createHub, WebSocketClient };
