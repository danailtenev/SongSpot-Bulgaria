import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

import { acceptWebSocket } from '../src/wsLite.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildClientFrame({ opcode = 0x1, fin = true, masked = true, payload = Buffer.alloc(0) }) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;

  const maskKey = masked ? crypto.randomBytes(4) : Buffer.alloc(0);
  const out = Buffer.allocUnsafe(headerLen + maskKey.length + len);
  out[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len < 65536) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = maskBit | 127;
    out.writeUInt32BE(0, 2);
    out.writeUInt32BE(len >>> 0, 6);
  }

  let offset = headerLen;
  if (masked) {
    maskKey.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      out[offset + i] = data[i] ^ maskKey[i & 3];
    }
  } else {
    data.copy(out, offset);
  }
  return out;
}

function getRawHeader(headerText, name) {
  const re = new RegExp(`^${name}:\\s*(.+)$`, 'im');
  return headerText.match(re)?.[1]?.trim() || null;
}

function connectRawWs(port, { version = '13' } = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      const headers = [
        'GET /ws HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        ...(version !== null ? [`Sec-WebSocket-Version: ${version}`] : []),
        '',
        ''
      ];
      sock.write(headers.join('\r\n'));
    });

    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      sock.off('data', onData);
      const headerText = buf.subarray(0, idx).toString('utf8');
      const rest = buf.subarray(idx + 4);
      const status = Number(headerText.match(/^HTTP\/1\.1 (\d{3})/)?.[1] || 0);
      resolve({ status, key, headerText, rest, socket: sock });
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
}

function createFrameReader(socket, initial = Buffer.alloc(0)) {
  let buf = Buffer.from(initial);
  const waiters = [];

  const pump = () => {
    while (waiters.length > 0 && buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = buf.readUInt32BE(6);
        off = 10;
      }
      if (buf.length < off + len) return;
      const payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      waiters.shift()({ opcode, payload });
    }
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    pump();
  });

  return {
    next() {
      return new Promise((resolve) => {
        waiters.push(resolve);
        pump();
      });
    }
  };
}

test('wsLite: RFC 6455 handshake, masked text, fragmentation, ping/pong, unmasked 1002 & oversized 1009', async () => {
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    acceptWebSocket(req, socket, head, {
      onMessage(text, client) {
        client.sendText(`echo:${text}`);
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. Invalid WebSocket version -> 426 Upgrade Required (plus direct unit check of wsLite header)
    const badVer = await connectRawWs(port, { version: '8' });
    assert.equal(badVer.status, 426);
    badVer.socket.destroy();

    let raw426 = '';
    const fakeSock = {
      write(chunk) { raw426 += String(chunk); },
      destroy() {}
    };
    const rejected = acceptWebSocket(
      { headers: { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '8' } },
      fakeSock,
      Buffer.alloc(0)
    );
    assert.equal(rejected, null);
    assert.ok(raw426.startsWith('HTTP/1.1 426 Upgrade Required\r\n'));
    assert.ok(raw426.includes('Sec-WebSocket-Version: 13\r\n'));

    // 2. Valid handshake + masked text + fragmented message + ping/pong
    const conn = await connectRawWs(port);
    assert.equal(conn.status, 101);
    const expectedAccept = crypto.createHash('sha1').update(conn.key + WS_GUID).digest('base64');
    assert.equal(getRawHeader(conn.headerText, 'sec-websocket-accept'), expectedAccept);

    const reader = createFrameReader(conn.socket, conn.rest);

    conn.socket.write(buildClientFrame({ opcode: 0x1, payload: 'здравей' }));
    const f1 = await reader.next();
    assert.equal(f1.opcode, 0x1);
    assert.equal(f1.payload.toString('utf8'), 'echo:здравей');

    // Fragmented message (FIN=0 opcode 0x1 -> FIN=1 opcode 0x0)
    conn.socket.write(buildClientFrame({ opcode: 0x1, fin: false, payload: 'part-1-' }));
    conn.socket.write(buildClientFrame({ opcode: 0x0, fin: true, payload: 'part-2' }));
    const f2 = await reader.next();
    assert.equal(f2.opcode, 0x1);
    assert.equal(f2.payload.toString('utf8'), 'echo:part-1-part-2');

    // Ping -> Pong echoing exact payload
    conn.socket.write(buildClientFrame({ opcode: 0x9, payload: 'hb' }));
    const pong = await reader.next();
    assert.equal(pong.opcode, 0xa);
    assert.equal(pong.payload.toString('utf8'), 'hb');
    conn.socket.destroy();

    // 3. Unmasked client frame -> closed with RFC 6455 protocol error 1002
    const unmaskedConn = await connectRawWs(port);
    const unmaskedReader = createFrameReader(unmaskedConn.socket, unmaskedConn.rest);
    unmaskedConn.socket.write(buildClientFrame({ opcode: 0x1, masked: false, payload: 'illegal' }));
    const close1002 = await unmaskedReader.next();
    assert.equal(close1002.opcode, 0x8);
    assert.equal(close1002.payload.readUInt16BE(0), 1002);
    unmaskedConn.socket.destroy();

    // 4. Oversized frame (>64KB) -> closed with 1009 Message Too Big
    const bigConn = await connectRawWs(port);
    const bigReader = createFrameReader(bigConn.socket, bigConn.rest);
    bigConn.socket.write(buildClientFrame({ opcode: 0x1, masked: true, payload: Buffer.alloc(65 * 1024, 0x61) }));
    const close1009 = await bigReader.next();
    assert.equal(close1009.opcode, 0x8);
    assert.equal(close1009.payload.readUInt16BE(0), 1009);
    bigConn.socket.destroy();
  } finally {
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
});
