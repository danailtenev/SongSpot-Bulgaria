import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { damerauDistanceBounded, indexCatalog, searchSongs } from '../public/js/searchEngine.js';
import { AudioEngine } from '../public/js/audioEngine.js';
import { createPartyManager } from '../src/partyRooms.js';
import { createVisitorStats, isLocalOrTailscaleRequest } from '../src/visitorStats.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SONGS = JSON.parse(await fs.readFile(path.join(ROOT_DIR, 'data', 'songs.json'), 'utf8'));

test('searchEngine: Cyrillic, shlyokavitsa, and Damerau-Levenshtein typo fallback', () => {
  const indexed = indexCatalog(SONGS);
  assert.equal(indexed.length, SONGS.length);

  assert.equal(damerauDistanceBounded('azsi', 'azis', 1), 1);
  assert.equal(damerauDistanceBounded('krikso', 'krisko', 1), 1);
  assert.equal(damerauDistanceBounded('presalava', 'preslava', 1), 1);
  assert.equal(damerauDistanceBounded('gaena', 'galena', 1), 1);

  const cases = [
    { q: 'азси', expectSubstr: 'азис' },
    { q: 'криксо', expectSubstr: 'криско' },
    { q: 'пресалава', expectSubstr: 'преслава' },
    { q: 'azsi', expectSubstr: 'азис' },
    { q: 'krikso', expectSubstr: 'криско' },
    { q: 'presalava', expectSubstr: 'преслава' },
    { q: 'bqla rzoa', expectSubstr: 'бяла роза' }
  ];

  for (const tc of cases) {
    const hits = searchSongs(indexed, tc.q, { easySearch: true, limit: 8 });
    assert.ok(hits.length > 0, `Expected hits for "${tc.q}"`);
    const matched = hits.some((h) =>
      `${h.title} ${h.artist} ${h.titleLatin || ''} ${h.artistLatin || ''}`.toLowerCase().includes(tc.expectSubstr)
    );
    assert.ok(matched, `Expected "${tc.expectSubstr}" in top hits for "${tc.q}"`);
  }
});

test('audioEngine: deterministic mid-track onset spread and silent-dip skipping', () => {
  const engine = new AudioEngine();
  const sampleRate = 44100;
  const durSec = 30;
  const pcm = new Float32Array(sampleRate * durSec);
  for (let i = Math.floor(0.35 * sampleRate); i < pcm.length; i++) {
    const sec = i / sampleRate;
    if (sec >= 5.0 && sec <= 6.0) continue; // 1s silent dip
    pcm[i] = 0.25 * Math.sin(2 * Math.PI * 440 * sec);
  }
  const fakeBuffer = { sampleRate, duration: durSec, getChannelData: () => pcm };

  const a = engine.detectOnset(fakeBuffer, 1, 0.72);
  const b = engine.detectOnset(fakeBuffer, 1, 0.72);
  assert.equal(a, b, 'Identical clipSeed must yield identical onset offset');
  assert.ok(a > 8.0 && a <= durSec - 15.2, `Expected mid-track onset, got ${a}`);

  const offsets = [0.05, 0.2, 0.4, 0.6, 0.8, 0.95].map((s) => engine.detectOnset(fakeBuffer, 1, s));
  assert.ok(Math.max(...offsets) - Math.min(...offsets) > 10, 'Expected wide onset spread across preview');
  for (const off of offsets) {
    assert.ok(off >= 0.3 && off <= durSec - 15.2, `Offset ${off} must leave >= 15s for stage 5`);
  }

  const dipSeed = (5.2 - 0.35) / ((durSec - 15.25) - 0.35);
  const dipOffset = engine.detectOnset(fakeBuffer, 1, dipSeed);
  assert.ok(dipOffset >= 5.98, `Expected silent dip skip to >= 5.98s, got ${dipOffset}`);
});

test('partyRooms: kick, transfer host, spectate, guess limits, seriesWins, and quick rematch', async () => {
  const sampleSongs = SONGS.slice(0, 30);
  const songById = new Map(sampleSongs.map((s) => [s.id, s]));
  let pickIdx = 0;

  const pm = createPartyManager({
    selectPlayableSong: async () => ({ song: sampleSongs[pickIdx++ % sampleSongs.length] }),
    fetchAudioBytes: async () => ({ buffer: Buffer.alloc(16), contentType: 'audio/mpeg' }),
    songById,
    serializeSongPublic: (s) => ({
      id: s.id,
      title: s.title,
      artist: s.artist,
      year: s.year,
      genre: s.genre,
      difficulty: s.difficulty
    })
  });

  const c = pm.createRoom({
    name: 'HostA',
    settings: { mode: 'classic', totalRounds: 5, classicRounds: 5, bonusYear: false }
  });
  const jB = pm.joinRoom(c.code, { name: 'PlayerB' });
  const jC = pm.joinRoom(c.code, { name: 'PlayerC' });

  try {
    // Host-only kick enforcement
    assert.equal(pm.kickPlayer(c.code, jB.playerId, jB.token, jC.playerId).status, 403);
    assert.equal(pm.kickPlayer(c.code, c.playerId, c.token, jC.playerId).ok, true);
    assert.equal(pm.getRoomState(c.code, jC.playerId, jC.token).status, 401);

    // Transfer host roundtrip
    assert.equal(pm.transferHost(c.code, c.playerId, c.token, jB.playerId).state.hostId, jB.playerId);
    assert.equal(pm.transferHost(c.code, jB.playerId, jB.token, c.playerId).state.hostId, c.playerId);

    // Cannot start when everyone is spectating
    pm.setSpectating(c.code, jB.playerId, jB.token, true);
    pm.setSpectating(c.code, c.playerId, c.token, true);
    assert.equal((await pm.startGame(c.code, c.playerId, c.token)).status, 400);

    // HostA active, PlayerB spectating
    pm.setSpectating(c.code, c.playerId, c.token, false);
    const started = await pm.startGame(c.code, c.playerId, c.token);
    assert.equal(started.ok, true);
    assert.equal(typeof started.state.clipSeed, 'number');

    // HostA ready starts playing immediately without waiting on spectator
    pm.markReady(c.code, c.playerId, c.token, 0);
    assert.equal(pm.getRoomState(c.code, c.playerId, c.token).state.status, 'playing');

    // Spectator cannot guess, and last active player cannot switch to spectator mid-match
    assert.equal(pm.submitGuess(c.code, jB.playerId, jB.token, sampleSongs[0].id).status, 403);
    assert.equal(pm.setSpectating(c.code, c.playerId, c.token, true).status, 400);

    // Solve round 0 -> enters reveal
    assert.equal(pm.submitGuess(c.code, c.playerId, c.token, sampleSongs[0].id).correct, true);
    assert.equal(pm.getRoomState(c.code, c.playerId, c.token).state.status, 'reveal');

    // Finish rounds 1..4
    for (let r = 1; r < 5; r++) {
      await pm.nextAction(c.code, c.playerId, c.token);
      pm.markReady(c.code, c.playerId, c.token, r);
      assert.equal(pm.submitGuess(c.code, c.playerId, c.token, sampleSongs[r].id).correct, true);
    }

    const fin = pm.getRoomState(c.code, c.playerId, c.token).state;
    assert.equal(fin.status, 'finished');
    assert.equal(fin.players.find((p) => p.id === c.playerId).seriesWins, 1);
    assert.equal(fin.seriesMatchesPlayed, 1);

    // Rematch enforces 7s cooldown
    const early = await pm.rematchGame(c.code, c.playerId, c.token);
    assert.equal(early.cooldown, true);

    await new Promise((r) => setTimeout(r, 7150));
    const rematch = await pm.rematchGame(c.code, c.playerId, c.token);
    assert.equal(rematch.ok, true);
    assert.equal(rematch.state.status, 'loading');
    assert.equal(rematch.state.players.find((p) => p.id === c.playerId).score, 0);
    assert.equal(rematch.state.players.find((p) => p.id === c.playerId).seriesWins, 1);
  } finally {
    pm.leaveRoom(c.code, jB.playerId, jB.token);
    pm.leaveRoom(c.code, c.playerId, c.token);
  }
});

test('visitorStats: zero-PII daily benchmarks, deduplication, date guard, and private /api/stats check', async () => {
  const tmpFile = path.join(os.tmpdir(), `songspot-stats-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  try {
    const vs = await createVisitorStats({ filePath: tmpFile });
    const todayKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Sofia',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());

    const b1 = vs.recordDailyBenchmark({ dateKey: todayKey, genre: 'all', difficulty: 3, won: true, stageIdx: 0, clientIp: '10.0.0.1' });
    assert.equal(b1.recorded, true);
    const dup = vs.recordDailyBenchmark({ dateKey: todayKey, genre: 'all', difficulty: 3, won: true, stageIdx: 0, clientIp: '10.0.0.1' });
    assert.equal(dup.recorded, false);
    assert.equal(dup.duplicate, true);

    vs.recordDailyBenchmark({ dateKey: todayKey, genre: 'all', difficulty: 3, won: true, stageIdx: 2, clientIp: '10.0.0.2' });
    vs.recordDailyBenchmark({ dateKey: todayKey, genre: 'all', difficulty: 3, won: false, stageIdx: 4, clientIp: '10.0.0.3' });
    vs.recordDailyBenchmark({ dateKey: todayKey, genre: 'all', difficulty: 3, won: false, stageIdx: 4, clientIp: '10.0.0.4' });
    const b5 = vs.recordDailyBenchmark({ dateKey: todayKey, genre: 'all', difficulty: 3, won: false, stageIdx: 4, clientIp: '10.0.0.5' });

    assert.equal(b5.benchmark.plays, 5);
    assert.equal(b5.benchmark.wins, 2);
    assert.equal(b5.benchmark.solvePct, 40);
    assert.equal(b5.benchmark.avgWinSec, 1.05);
    assert.deepEqual(b5.benchmark.stageWins, [1, 0, 1, 0, 0]);

    // Rejects stale dates
    assert.equal(
      vs.recordDailyBenchmark({ dateKey: '2025-01-01', genre: 'all', difficulty: 3, won: true, stageIdx: 0, clientIp: '10.0.0.9' }).recorded,
      false
    );

    await vs.flush();
    const diskRaw = await fs.readFile(tmpFile, 'utf8');
    assert.ok(!diskRaw.includes('10.0.0.'), 'No IP address must ever be persisted to disk');

    // Privacy gate for /api/stats
    assert.equal(isLocalOrTailscaleRequest({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), true);
    assert.equal(isLocalOrTailscaleRequest({ headers: {}, socket: { remoteAddress: '100.80.1.2' } }), true);
    assert.equal(isLocalOrTailscaleRequest({ headers: { 'cf-connecting-ip': '1.2.3.4' }, socket: { remoteAddress: '127.0.0.1' } }), false);
    assert.equal(isLocalOrTailscaleRequest({ headers: { 'x-forwarded-for': '1.2.3.4' }, socket: { remoteAddress: '127.0.0.1' } }), false);
    assert.equal(isLocalOrTailscaleRequest({ headers: {}, socket: { remoteAddress: '8.8.8.8' } }), false);
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
});
