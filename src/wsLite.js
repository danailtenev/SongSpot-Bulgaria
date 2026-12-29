// Minimal, zero-dependency RFC 6455 WebSocket server helper for Party Rooms
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 64 * 1024;

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  return Buffer.concat([header, payload]);
}

export function rejectUpgrade(socket, status = 400, reason = 'Bad Request', extraHeaders = '') {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n` +
      'Connection: close\r\n' +
      'Content-Length: 0\r\n' +
      extraHeaders +
      '\r\n'
    );
  } catch {}
  try {
    socket.destroy();
  } catch {}
}

export function acceptWebSocket(req, socket, head, { onMessage, onClose } = {}) {
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];
  if (version !== undefined && String(version).trim() !== '13') {
    rejectUpgrade(socket, 426, 'Upgrade Required', 'Sec-WebSocket-Version: 13\r\n');
    return null;
  }
  if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim()) {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key.trim() + WS_GUID)
    .digest('base64');

  socket.setNoDelay(true);
  socket.setTimeout(0);
  socket.setKeepAlive(true, 15_000);

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n` +
    '\r\n'
  );

  let closed = false;
  let alive = true;
  let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragChunks = [];
  let fragOpcode = 0;

  const client = {
    get isOpen() {
      return !closed && !socket.destroyed && socket.writable;
    },
    sendText(str) {
      if (closed || socket.destroyed || !socket.writable) return false;
      try {
        socket.write(encodeFrame(0x1, Buffer.from(String(str), 'utf8')));
        return true;
      } catch {
        cleanup();
        return false;
      }
    },
    sendJson(obj) {
      return this.sendText(JSON.stringify(obj));
    },
    ping() {
      if (closed || socket.destroyed || !socket.writable) return;
      try {
        socket.write(encodeFrame(0x9, Buffer.alloc(0)));
      } catch {
        cleanup();
      }
    },
    close(code = 1000) {
      if (closed) return;
      try {
        const body = Buffer.allocUnsafe(2);
        body.writeUInt16BE(code, 0);
        socket.write(encodeFrame(0x8, body));
      } catch {}
      cleanup();
      // Ensure the socket cannot linger half-open if a peer ignores our FIN
      setTimeout(() => {
        if (!socket.destroyed) {
          try { socket.destroy(); } catch {}
        }
      }, 250).unref?.();
    }
  };

  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    rxBuf = Buffer.alloc(0);
    fragChunks = [];
    if (!socket.destroyed) {
      try { socket.end(); } catch {}
    }
    onClose?.(client);
  }

  function processBuffer() {
    while (!closed && rxBuf.length >= 2) {
      const b0 = rxBuf[0];
      const b1 = rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      // RFC 6455 §5.1: client-to-server frames MUST be masked
      if (!masked) {
        client.close(1002);
        return;
      }

      if (payloadLen === 126) {
        if (rxBuf.length < 4) return;
        payloadLen = rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rxBuf.length < 10) return;
        const hi = rxBuf.readUInt32BE(2);
        const lo = rxBuf.readUInt32BE(6);
        if (hi !== 0 || lo > MAX_FRAME_BYTES) {
          client.close(1009);
          return;
        }
        payloadLen = lo;
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        client.close(1009);
        return;
      }

      const frameEnd = offset + 4 + payloadLen;
      if (rxBuf.length < frameEnd) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      const mask = [rxBuf[offset], rxBuf[offset + 1], rxBuf[offset + 2], rxBuf[offset + 3]];
      const dataStart = offset + 4;
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = rxBuf[dataStart + i] ^ mask[i & 3];
      }

      rxBuf = rxBuf.subarray(frameEnd);
      alive = true;

      if (opcode === 0x8) {
        client.close(1000);
        return;
      }
      if (opcode === 0x9) {
        // Respond to ping with pong
        try { socket.write(encodeFrame(0xa, payload)); } catch {}
        continue;
      }
      if (opcode === 0xa) {
        // Pong received
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) {
            onMessage?.(payload.toString('utf8'), client);
          }
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
        }
      } else if (opcode === 0x0 && fragChunks.length > 0) {
        fragChunks.push(payload);
        const total = fragChunks.reduce((acc, b) => acc + b.length, 0);
        if (total > MAX_FRAME_BYTES) {
          client.close(1009);
          return;
        }
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const op = fragOpcode;
          fragChunks = [];
          fragOpcode = 0;
          if (op === 0x1) {
            onMessage?.(full.toString('utf8'), client);
          }
        }
      }
    }
  }

  const pingTimer = setInterval(() => {
    if (closed) return;
    if (!alive) {
      cleanup();
      try { socket.destroy(); } catch {}
      return;
    }
    alive = false;
    client.ping();
  }, 15_000);
  pingTimer.unref?.();

  socket.on('data', (chunk) => {
    if (closed) return;
    if (rxBuf.length + chunk.length > MAX_FRAME_BYTES * 2) {
      client.close(1009);
      return;
    }
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : chunk;
    processBuffer();
  });

  socket.on('close', cleanup);
  socket.on('end', cleanup);
  socket.on('error', cleanup);

  if (rxBuf.length > 0) {
    processBuffer();
  }

  return client;
}
