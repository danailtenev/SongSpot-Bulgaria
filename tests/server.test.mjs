import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { createAppServer, isAllowedWsOrigin } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ALL_SONGS = JSON.parse(await fs.readFile(path.join(ROOT_DIR, 'data', 'songs.json'), 'utf8'));
// Representative slice across genres/difficulties so test startup is instant
const SAMPLE_SONGS = ALL_SONGS.slice(0, 60);

function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function rawWsUpgrade(port, reqPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
        '',
        ''
      ];
      sock.write(lines.join('\r\n'));
    });

    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      sock.off('data', onData);
      const headerText = buf.subarray(0, idx).toString('utf8');
      const rest = buf.subarray(idx + 4);
      const statusMatch = headerText.match(/^HTTP\/1\.1 (\d{3})/);
      resolve({ status: Number(statusMatch?.[1] || 0), headerText, rest, socket: sock });
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
}

function readNextServerTextFrame(socket, initialBuf = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.from(initialBuf);
    const tryParse = () => {
      if (buf.length < 2) return false;
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return false;
        len = buf.readUInt16BE(2);
        off = 4;
      }
      if (buf.length < off + len) return false;
      const payload = buf.subarray(off, off + len);
      socket.off('data', onData);
      resolve({ opcode, text: payload.toString('utf8') });
      return true;
    };
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      tryParse();
    };
    if (!tryParse()) {
      socket.on('data', onData);
      socket.once('error', reject);
    }
  });
}

test('isAllowedWsOrigin validates same-origin hosts and rejects cross-site origins', () => {
  assert.equal(isAllowedWsOrigin({ headers: { host: 'localhost:3000' } }), true);
  assert.equal(isAllowedWsOrigin({ headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } }), true);
  assert.equal(
    isAllowedWsOrigin({ headers: { host: '127.0.0.1:3000', 'x-forwarded-host': 'songspot.example.com', origin: 'https://songspot.example.com' } }),
    true
  );
  assert.equal(isAllowedWsOrigin({ headers: { host: 'example.com:443', origin: 'https://example.com' } }), true);
  assert.equal(isAllowedWsOrigin({ headers: { host: 'localhost:3000', origin: 'https://evil.example' } }), false);
  assert.equal(isAllowedWsOrigin({ headers: { host: 'localhost:3000', origin: 'not-a-valid-url' } }), false);
});

test('HTTP server: healthz, catalog compression/ETag, round/daily/report, security gates & WS origin', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'songspot-http-test-'));
  let mockFetchCount = 0;

  const mockFetch = async (url) => {
    mockFetchCount++;
    const u = String(url);
    if (u.includes('api.deezer.com/track/')) {
      return new Response(JSON.stringify({ preview: 'https://cdns-preview-a.dzcdn.net/stream/mock.mp3' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.includes('itunes.apple.com/lookup')) {
      return new Response(JSON.stringify({ results: [{ previewUrl: 'https://audio-ssl.itunes.apple.com/mock.m4a' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.includes('dzcdn.net') || u.includes('itunes.apple.com')) {
      return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x11, 0x22, 0x33, 0x44]), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg', 'content-length': '8' }
      });
    }
    throw new Error(`Unexpected upstream fetch in test: ${u}`);
  };

  const app = await createAppServer({
    songs: SAMPLE_SONGS,
    dataDir: tmpDir,
    fetchImpl: mockFetch
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();

  try {
    // 1. /healthz + security headers
    const health = await rawRequest(port, { path: '/healthz' });
    assert.equal(health.status, 200);
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.equal(health.headers['x-frame-options'], 'DENY');
    assert.ok(health.headers['content-security-policy']?.includes("default-src 'self'"));
    const healthJson = JSON.parse(health.body.toString('utf8'));
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.tracks, SAMPLE_SONGS.length);

    const healthHead = await rawRequest(port, { method: 'HEAD', path: '/healthz' });
    assert.equal(healthHead.status, 200);
    assert.equal(healthHead.body.length, 0);

    // 2. /api/catalog: plain, gzip, br, and ETag 304
    const catPlain = await rawRequest(port, { path: '/api/catalog', headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(catPlain.status, 200);
    assert.ok(catPlain.headers.etag);
    const catData = JSON.parse(catPlain.body.toString('utf8'));
    assert.equal(catData.total, SAMPLE_SONGS.length);

    const catGz = await rawRequest(port, { path: '/api/catalog', headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(catGz.headers['content-encoding'], 'gzip');
    assert.equal(JSON.parse(zlib.gunzipSync(catGz.body).toString('utf8')).total, SAMPLE_SONGS.length);

    const catBr = await rawRequest(port, { path: '/api/catalog', headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(catBr.headers['content-encoding'], 'br');
    assert.equal(JSON.parse(zlib.brotliDecompressSync(catBr.body).toString('utf8')).total, SAMPLE_SONGS.length);

    const cat304 = await rawRequest(port, { path: '/api/catalog', headers: { 'If-None-Match': catPlain.headers.etag } });
    assert.equal(cat304.status, 304);

    // 3. POST /api/round + /api/audio/:id proxy + LRU cache
    const roundRes = await rawRequest(port, {
      method: 'POST',
      path: '/api/round',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ difficulty: 1, clipSeed: 0.42 })
    });
    assert.equal(roundRes.status, 200);
    const roundData = JSON.parse(roundRes.body.toString('utf8'));
    assert.equal(roundData.clipSeed, 0.42);
    assert.ok(roundData.song?.id);

    const audio1 = await rawRequest(port, { path: roundData.audioUrl });
    assert.equal(audio1.status, 200);
    assert.equal(audio1.body.length, 8);
    const fetchCountAfterFirst = mockFetchCount;
    const audio2 = await rawRequest(port, { path: roundData.audioUrl });
    assert.equal(audio2.status, 200);
    assert.equal(mockFetchCount, fetchCountAfterFirst, 'Second /api/audio request must serve from RAM LRU cache');

    // 4. GET /api/daily + POST /api/daily/result + GET /api/daily/benchmarks
    const dailyRes = await rawRequest(port, { path: '/api/daily?genre=all' });
    assert.equal(dailyRes.status, 200);
    const dailyData = JSON.parse(dailyRes.body.toString('utf8'));
    assert.equal(dailyData.songs.length, 5);
    assert.equal(dailyData.isDaily, true);

    const benchPost = await rawRequest(port, {
      method: 'POST',
      path: '/api/daily/result',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateKey: dailyData.dateKey, genre: 'all', difficulty: 1, won: true, stageIdx: 1 })
    });
    assert.equal(benchPost.status, 200);
    const benchPostData = JSON.parse(benchPost.body.toString('utf8'));
    assert.equal(benchPostData.recorded, true);
    assert.equal(benchPostData.benchmark.wins, 1);

    const benchRead = await rawRequest(port, { path: `/api/daily/benchmarks?date=${dailyData.dateKey}&genre=all` });
    assert.equal(benchRead.status, 200);
    assert.equal(JSON.parse(benchRead.body.toString('utf8')).benchmarks['1'].plays, 1);

    // 5. POST /api/report validation + 413 Payload Too Large on both /api/report and /api/party/create
    const badReport = await rawRequest(port, {
      method: 'POST',
      path: '/api/report',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ songId: SAMPLE_SONGS[0].id, reason: 'not_a_reason' })
    });
    assert.equal(badReport.status, 400);

    const okReport = await rawRequest(port, {
      method: 'POST',
      path: '/api/report',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ songId: SAMPLE_SONGS[0].id, reason: 'wrong_date', note: 'Released earlier' })
    });
    assert.equal(okReport.status, 200);
    const reportDisk = await fs.readFile(path.join(tmpDir, 'reports.jsonl'), 'utf8');
    assert.ok(reportDisk.includes(SAMPLE_SONGS[0].id));

    const oversized = JSON.stringify({ pad: 'x'.repeat(70 * 1024) });
    const rep413 = await rawRequest(port, { method: 'POST', path: '/api/report', body: oversized });
    assert.equal(rep413.status, 413);
    const party413 = await rawRequest(port, { method: 'POST', path: '/api/party/create', body: oversized });
    assert.equal(party413.status, 413);

    // 6. Privacy & path hardening
    const statsLocal = await rawRequest(port, { path: '/api/stats' });
    assert.equal(statsLocal.status, 200);
    const statsProxied = await rawRequest(port, { path: '/api/stats', headers: { 'CF-Connecting-IP': '1.2.3.4' } });
    assert.equal(statsProxied.status, 404);

    const api404 = await rawRequest(port, { path: '/api/does-not-exist' });
    assert.equal(api404.status, 404);

    const dot403 = await rawRequest(port, { path: '/.env' });
    assert.equal(dot403.status, 403);

    const trav403 = await rawRequest(port, { path: '/..%2Fpackage.json' });
    assert.equal(trav403.status, 403);

    // Dynamic OG HTML injection
    const dailyHtml = await rawRequest(port, { path: '/?daily=all' });
    assert.equal(dailyHtml.status, 200);
    assert.ok(dailyHtml.body.toString('utf8').includes(`Daily #${dailyData.dayNumber}`));

    // 7. Party room WebSocket: blocks cross-origin (403) and streams state on same-origin (101)
    const createdRes = await rawRequest(port, {
      method: 'POST',
      path: '/api/party/create',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Tester' })
    });
    assert.equal(createdRes.status, 200);
    const created = JSON.parse(createdRes.body.toString('utf8'));
    const wsPath = `/api/party/${created.code}/ws?playerId=${encodeURIComponent(created.playerId)}&token=${encodeURIComponent(created.token)}`;

    const badWs = await rawWsUpgrade(port, wsPath, { Origin: 'https://evil.example' });
    assert.equal(badWs.status, 403);
    badWs.socket.destroy();

    const goodWs = await rawWsUpgrade(port, wsPath, { Origin: `http://127.0.0.1:${port}` });
    assert.equal(goodWs.status, 101);
    const firstFrame = await readNextServerTextFrame(goodWs.socket, goodWs.rest);
    assert.equal(firstFrame.opcode, 0x1);
    const payload = JSON.parse(firstFrame.text);
    assert.equal(payload.type, 'state');
    assert.equal(payload.state.code, created.code);
    goodWs.socket.destroy();
  } finally {
    await app.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
