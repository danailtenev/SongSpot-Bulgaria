#!/usr/bin/env node
/**
 * Songspot BG — Catalog Invariant Validator & Online Dead-Preview Sweeper
 *
 * Offline checks (default, zero network):
 *   1. Schema & Uniqueness (id, 11-char youtubeId, title/artist, audio source, difficulty 1..5)
 *   2. Era <-> Year strict sync (<2000 classic, 2000-2009 2000s, 2010-2019 2010s, >=2020 2020s)
 *   3. Strict per-genre difficulty monotonicity (fixed cutoffs for rap/trap, zero overlap + quantile check for others)
 *   4. Metadata hygiene warnings (titleLatin/artistLatin, coverUrl, duplicate normalized title+artist)
 *
 * Online dead-preview sweeper (--check-previews):
 *   Verifies live Deezer / iTunes / direct preview availability with polite rate-limiting,
 *   automatic backoff on 429/quota errors, optional checkpoint resume, and iTunes fallback discovery.
 *
 * Usage:
 *   node scripts/validate_catalog.mjs
 *   node scripts/validate_catalog.mjs --strict
 *   node scripts/validate_catalog.mjs --check-previews --daily-next=14
 *   node scripts/validate_catalog.mjs --check-previews --genre=rap
 *   node scripts/validate_catalog.mjs --check-previews --resume --out=data/dead-previews.json
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CATALOG_PATH = path.join(ROOT_DIR, 'data', 'songs.json');
const DEFAULT_CHECKPOINT_PATH = path.join(ROOT_DIR, 'data', '.preview-sweep-checkpoint.json');

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const FIXED_CUTOFF_GENRES = new Set(['rap', 'trap']);
const QUANTILE_TARGETS = [25, 25, 22, 16, 12]; // D1..D5 %
const QUANTILE_TOLERANCE_PCT = 2.5;
const FETCH_TIMEOUT_MS = 9000;
const MAX_YEAR = new Date().getUTCFullYear() + 1;

function printHelp() {
  console.log(`
Songspot BG Catalog Validator & Dead-Preview Sweeper

Usage:
  node scripts/validate_catalog.mjs [options]

Options:
  --catalog=<path>         Path to songs.json (default: data/songs.json)
  --strict                 Treat warnings (metadata hygiene / quantile drift) as errors
  --max-print=<N>          Max items printed per issue category (default: 20)

Online Preview Sweeper:
  --check-previews         Verify playable audio previews via Deezer / iTunes APIs
  --genre=<genre>          Restrict preview sweep to one genre (e.g. rap, popfolk)
  --daily-next=<N>         Sweep upcoming N Sofia calendar days of deterministic Daily Packs
  --limit=<N>              Cap total tracks checked during preview sweep
  --concurrency=<N>        Parallel workers (default: 6, max: 12)
  --delay-ms=<N>           Minimum pacing delay per worker in ms (default: 160)
  --resume                 Resume an interrupted sweep from checkpoint file
  --checkpoint=<path>      Checkpoint file path (default: data/.preview-sweep-checkpoint.json)
  --no-itunes-probe        Do not search iTunes BG for fallback matches on dead Deezer tracks
  --out=<path>             Write structured JSON report to disk
  --help, -h               Show this help message
`.trim());
}

function parseArgs(argv) {
  const opts = {
    catalogPath: DEFAULT_CATALOG_PATH,
    checkpointPath: DEFAULT_CHECKPOINT_PATH,
    strict: false,
    maxPrint: 20,
    checkPreviews: false,
    genre: null,
    dailyNext: 0,
    limit: 0,
    concurrency: 6,
    delayMs: 160,
    resume: false,
    probeItunes: true,
    outPath: null,
    help: false
  };

  for (const raw of argv) {
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--strict') opts.strict = true;
    else if (raw === '--check-previews') opts.checkPreviews = true;
    else if (raw === '--resume') opts.resume = true;
    else if (raw === '--no-itunes-probe') opts.probeItunes = false;
    else if (raw.startsWith('--catalog=')) opts.catalogPath = path.resolve(raw.slice('--catalog='.length));
    else if (raw.startsWith('--checkpoint=')) opts.checkpointPath = path.resolve(raw.slice('--checkpoint='.length));
    else if (raw.startsWith('--genre=')) opts.genre = raw.slice('--genre='.length).trim().toLowerCase() || null;
    else if (raw.startsWith('--daily-next=')) opts.dailyNext = Math.max(0, Math.floor(Number(raw.slice('--daily-next='.length)) || 0));
    else if (raw.startsWith('--limit=')) opts.limit = Math.max(0, Math.floor(Number(raw.slice('--limit='.length)) || 0));
    else if (raw.startsWith('--concurrency=')) opts.concurrency = Math.min(12, Math.max(1, Math.floor(Number(raw.slice('--concurrency='.length)) || 6)));
    else if (raw.startsWith('--delay-ms=')) opts.delayMs = Math.max(0, Math.floor(Number(raw.slice('--delay-ms='.length)) || 160));
    else if (raw.startsWith('--max-print=')) opts.maxPrint = Math.max(1, Math.floor(Number(raw.slice('--max-print='.length)) || 20));
    else if (raw.startsWith('--out=')) opts.outPath = path.resolve(raw.slice('--out='.length));
    else {
      console.error(`Unknown option: ${raw}`);
      process.exit(2);
    }
  }
  return opts;
}

function isAllowedUpstreamAudioUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return (
      h.endsWith('.dzcdn.net') ||
      h === 'audio-ssl.itunes.apple.com' ||
      h.endsWith('.mzstatic.com') ||
      h.endsWith('.apple.com')
    );
  } catch {
    return false;
  }
}

function expectedEraForYear(year) {
  if (year < 2000) return 'classic';
  if (year <= 2009) return '2000s';
  if (year <= 2019) return '2010s';
  return '2020s';
}

function expectedFixedCutoffDifficulty(views) {
  if (views >= 3_500_000) return 1;
  if (views >= 1_000_000) return 2;
  if (views >= 250_000) return 3;
  if (views >= 45_000) return 4;
  return 5;
}

function normalizeTrackPart(raw = '') {
  return String(raw || '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fmtSong(s) {
  return `${s?.id || '<no-id>'} (${s?.artist || '?'} — ${s?.title || '?'})`;
}

/* ================= 1. OFFLINE VALIDATOR (2A: checks 1, 4, 5, 6) ================= */

function validateCatalogOffline(songs) {
  const errors = [];
  const warnings = [];

  if (!Array.isArray(songs) || songs.length === 0) {
    errors.push({ check: 'schema', msg: 'Catalog is empty or not a JSON array' });
    return { errors, warnings, genreSummary: {} };
  }

  const seenIds = new Map();
  const seenYoutubeIds = new Map();
  const seenTitleArtist = new Map();
  const byGenre = new Map();

  for (let i = 0; i < songs.length; i++) {
    const s = songs[i];
    if (!s || typeof s !== 'object') {
      errors.push({ check: 'schema', msg: `Row #${i} is not an object` });
      continue;
    }

    // 1. Schema & Uniqueness
    if (typeof s.id !== 'string' || !s.id.trim()) {
      errors.push({ check: 'schema', msg: `Row #${i} missing valid string id` });
    } else if (seenIds.has(s.id)) {
      errors.push({ check: 'uniqueness', msg: `Duplicate id "${s.id}" at rows #${seenIds.get(s.id)} and #${i}` });
    } else {
      seenIds.set(s.id, i);
    }

    if (typeof s.title !== 'string' || !s.title.trim()) {
      errors.push({ check: 'schema', msg: `${fmtSong(s)}: missing title` });
    }
    if (typeof s.artist !== 'string' || !s.artist.trim()) {
      errors.push({ check: 'schema', msg: `${fmtSong(s)}: missing artist` });
    }
    if (typeof s.genre !== 'string' || !s.genre.trim()) {
      errors.push({ check: 'schema', msg: `${fmtSong(s)}: missing genre` });
    }

    if (typeof s.youtubeId !== 'string' || !YOUTUBE_ID_RE.test(s.youtubeId)) {
      errors.push({ check: 'youtube', msg: `${fmtSong(s)}: missing or malformed youtubeId "${s.youtubeId}"` });
    } else if (seenYoutubeIds.has(s.youtubeId)) {
      errors.push({
        check: 'uniqueness',
        msg: `Duplicate youtubeId "${s.youtubeId}" on ${fmtSong(songs[seenYoutubeIds.get(s.youtubeId)])} and ${fmtSong(s)}`
      });
    } else {
      seenYoutubeIds.set(s.youtubeId, i);
    }

    const hasDeezer = Number.isInteger(s.deezerId) && s.deezerId > 0;
    const hasItunes = Number.isInteger(s.itunesId) && s.itunesId > 0;
    const hasPreviewUrl = isAllowedUpstreamAudioUrl(s.previewUrl);
    if (!hasDeezer && !hasItunes && !hasPreviewUrl) {
      errors.push({ check: 'audio_source', msg: `${fmtSong(s)}: has no playable deezerId, itunesId, or allowed previewUrl` });
    }

    const diff = s.difficulty;
    if (!Number.isInteger(diff) || diff < 1 || diff > 5) {
      errors.push({ check: 'schema', msg: `${fmtSong(s)}: invalid difficulty "${diff}" (must be integer 1..5)` });
    }

    const views = s.youtubeViews;
    if (typeof views !== 'number' || !Number.isFinite(views) || views < 0) {
      errors.push({ check: 'schema', msg: `${fmtSong(s)}: invalid youtubeViews "${views}"` });
    }

    // 4. Era <-> Year sync
    const year = s.year;
    if (!Number.isInteger(year) || year < 1900 || year > MAX_YEAR) {
      errors.push({ check: 'era_year', msg: `${fmtSong(s)}: invalid release year "${year}"` });
    } else {
      const expEra = expectedEraForYear(year);
      if (s.era !== expEra) {
        errors.push({
          check: 'era_year',
          msg: `${fmtSong(s)}: year ${year} requires era "${expEra}", found "${s.era}"`
        });
      }
    }

    // Group per genre for difficulty checks
    if (typeof s.genre === 'string' && s.genre.trim()) {
      if (!byGenre.has(s.genre)) byGenre.set(s.genre, []);
      byGenre.get(s.genre).push(s);
    }

    // 6. Metadata hygiene (warnings)
    if (typeof s.titleLatin !== 'string' || !s.titleLatin.trim()) {
      warnings.push({ check: 'hygiene', msg: `${fmtSong(s)}: missing titleLatin` });
    }
    if (typeof s.artistLatin !== 'string' || !s.artistLatin.trim()) {
      warnings.push({ check: 'hygiene', msg: `${fmtSong(s)}: missing artistLatin` });
    }
    if (typeof s.coverUrl !== 'string' || !s.coverUrl.startsWith('https://')) {
      warnings.push({ check: 'hygiene', msg: `${fmtSong(s)}: missing or non-https coverUrl` });
    }

    const normT = normalizeTrackPart(s.title);
    const normA = normalizeTrackPart(s.artist);
    if (normT && normA) {
      const pairKey = `${normA}::${normT}`;
      if (seenTitleArtist.has(pairKey)) {
        warnings.push({
          check: 'duplicate_pair',
          msg: `Possible duplicate title+artist: ${fmtSong(seenTitleArtist.get(pairKey))} <-> ${fmtSong(s)}`
        });
      } else {
        seenTitleArtist.set(pairKey, s);
      }
    }
  }

  // 5. Strict Per-Genre Difficulty Monotonicity
  const genreSummary = {};
  for (const [genre, list] of [...byGenre.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const tiers = { 1: [], 2: [], 3: [], 4: [], 5: [] };
    for (const s of list) {
      if (tiers[s.difficulty]) tiers[s.difficulty].push(s);
    }

    const counts = [1, 2, 3, 4, 5].map((d) => tiers[d].length);
    genreSummary[genre] = { total: list.length, tiers: counts };

    if (FIXED_CUTOFF_GENRES.has(genre)) {
      for (const s of list) {
        if (typeof s.youtubeViews !== 'number' || !Number.isFinite(s.youtubeViews)) continue;
        const expD = expectedFixedCutoffDifficulty(s.youtubeViews);
        if (s.difficulty !== expD) {
          errors.push({
            check: 'difficulty_monotonicity',
            msg: `[${genre}] ${fmtSong(s)}: ${s.youtubeViews.toLocaleString('en-US')} views expects D${expD}, found D${s.difficulty}`
          });
        }
      }
    } else {
      // Check strict monotonicity (zero overlap between adjacent difficulty buckets)
      for (let d = 1; d <= 4; d++) {
        const upper = tiers[d];
        const lower = tiers[d + 1];
        if (upper.length === 0 || lower.length === 0) continue;

        let minUpper = upper[0];
        for (const s of upper) {
          if ((s.youtubeViews || 0) < (minUpper.youtubeViews || 0)) minUpper = s;
        }
        let maxLower = lower[0];
        for (const s of lower) {
          if ((s.youtubeViews || 0) > (maxLower.youtubeViews || 0)) maxLower = s;
        }

        if ((minUpper.youtubeViews || 0) < (maxLower.youtubeViews || 0)) {
          errors.push({
            check: 'difficulty_monotonicity',
            msg: `[${genre}] D${d}/D${d + 1} overlap: min D${d} is ${minUpper.youtubeViews.toLocaleString('en-US')} (${fmtSong(minUpper)}) < max D${d + 1} ${maxLower.youtubeViews.toLocaleString('en-US')} (${fmtSong(maxLower)})`
          });
        }
      }

      // Check quantile distribution drift (warning only)
      if (list.length >= 25) {
        for (let d = 1; d <= 5; d++) {
          const actualPct = (tiers[d].length / list.length) * 100;
          const targetPct = QUANTILE_TARGETS[d - 1];
          if (Math.abs(actualPct - targetPct) > QUANTILE_TOLERANCE_PCT) {
            warnings.push({
              check: 'quantile_drift',
              msg: `[${genre}] D${d} share is ${actualPct.toFixed(1)}% (${tiers[d].length}/${list.length}), target is ${targetPct}%`
            });
          }
        }
      }
    }
  }

  return { errors, warnings, genreSummary };
}

/* ================= 2. ONLINE DEAD-PREVIEW SWEEPER (2B) ================= */

function getUpcomingSofiaDateKeys(daysCount) {
  const keys = [];
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Sofia',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const baseMs = Date.now();
  const seen = new Set();
  for (let offset = 0; keys.length < daysCount && offset < daysCount + 3; offset++) {
    const dk = fmt.format(new Date(baseMs + offset * 86_400_000));
    if (!seen.has(dk)) {
      seen.add(dk);
      keys.push(dk);
    }
  }
  return keys;
}

/**
 * Mirrors server.js getDailyPack() deterministic selection so --daily-next=N
 * verifies the exact primary tracks that upcoming Daily Challenges will serve.
 */
function selectUpcomingDailySongs(songs, daysCount, filterGenre = null) {
  const dateKeys = getUpcomingSofiaDateKeys(daysCount);
  const allGenres = ['all', ...new Set(songs.map((s) => s.genre).filter(Boolean))].sort();
  const targetGenres = filterGenre
    ? [filterGenre]
    : allGenres;

  const pickedMap = new Map(); // songId -> { song, dailyRefs: [] }

  for (const dateKey of dateKeys) {
    for (const safeGenre of targetGenres) {
      const genrePool = safeGenre === 'all' ? songs : songs.filter((s) => s.genre === safeGenre);
      if (genrePool.length === 0) continue;
      const usedIds = new Set();

      for (let diff = 1; diff <= 5; diff++) {
        let pool;
        if (safeGenre === 'all' && diff === 1) {
          pool = genrePool.filter((s) => s.difficulty === 1 && (s.youtubeViews || 0) >= 1_000_000 && !usedIds.has(s.id));
        }
        if (!pool || pool.length < 10) {
          pool = genrePool.filter((s) => s.difficulty === diff && !usedIds.has(s.id));
        }
        if (pool.length === 0) {
          pool = genrePool.filter((s) => Math.abs(s.difficulty - diff) <= 1 && !usedIds.has(s.id));
        }
        if (pool.length === 0) {
          pool = genrePool.filter((s) => !usedIds.has(s.id));
        }
        if (pool.length === 0) pool = songs;

        const digest = crypto.createHash('sha256').update(`songspot-bg-daily-v2:${dateKey}:${safeGenre}:d${diff}`).digest();
        const startIdx = digest.readUInt32BE(0) % pool.length;
        const primary = pool[startIdx];
        if (!primary) continue;
        usedIds.add(primary.id);

        let entry = pickedMap.get(primary.id);
        if (!entry) {
          entry = { song: primary, dailyRefs: [] };
          pickedMap.set(primary.id, entry);
        }
        entry.dailyRefs.push(`${dateKey}:${safeGenre}:D${diff}`);
      }
    }
  }

  return [...pickedMap.values()];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJsonWithBackoff(url, maxRetries = 4) {
  let attempt = 0;
  let lastErr = null;
  while (attempt <= maxRetries) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after')) || 0;
        const backoffMs = Math.max(retryAfter * 1000, 700 * Math.pow(2, attempt)) + Math.floor(Math.random() * 250);
        attempt += 1;
        if (attempt > maxRetries) return { ok: false, transient: true, reason: `HTTP ${res.status}` };
        await sleep(backoffMs);
        continue;
      }
      if (!res.ok) {
        return { ok: false, transient: false, reason: `HTTP ${res.status}` };
      }
      const data = await res.json();
      // Deezer quota error (code 4) is transient and should back off
      if (data?.error?.code === 4) {
        attempt += 1;
        if (attempt > maxRetries) return { ok: false, transient: true, reason: 'Deezer quota limit (code 4)' };
        await sleep(1200 * Math.pow(2, attempt) + Math.floor(Math.random() * 350));
        continue;
      }
      return { ok: true, data };
    } catch (err) {
      lastErr = err;
      attempt += 1;
      if (attempt > maxRetries) {
        return { ok: false, transient: true, reason: err?.name === 'TimeoutError' ? 'timeout' : (err?.message || 'network error') };
      }
      await sleep(600 * Math.pow(2, attempt));
    }
  }
  return { ok: false, transient: true, reason: lastErr?.message || 'failed' };
}

async function checkDirectUrlHead(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.ok) return { playable: true, source: 'previewUrl' };
    return { playable: false, source: 'previewUrl', reason: `HEAD HTTP ${res.status}` };
  } catch (err) {
    return { playable: false, transient: true, source: 'previewUrl', reason: err?.message || 'HEAD failed' };
  }
}

async function probeItunesFallback(song) {
  // First test existing song.itunesId if present
  if (Number.isInteger(song.itunesId) && song.itunesId > 0) {
    const r = await fetchJsonWithBackoff(`https://itunes.apple.com/lookup?id=${encodeURIComponent(song.itunesId)}&country=BG`, 2);
    const previewUrl = r.ok ? r.data?.results?.[0]?.previewUrl : null;
    if (previewUrl && isAllowedUpstreamAudioUrl(previewUrl)) {
      return { available: true, itunesId: song.itunesId, existing: true };
    }
  }
  // Otherwise query iTunes BG search with artist + title
  const term = `${song.apiArtist || song.artist || ''} ${song.apiTitle || song.title || ''}`.trim();
  if (!term) return { available: false };
  const r = await fetchJsonWithBackoff(
    `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&country=BG&entity=song&limit=3`,
    2
  );
  if (!r.ok || !Array.isArray(r.data?.results)) return { available: false };
  const normTitle = normalizeTrackPart(song.title);
  const normTitleLat = normalizeTrackPart(song.titleLatin || '');
  for (const item of r.data.results) {
    if (!item?.previewUrl || !isAllowedUpstreamAudioUrl(item.previewUrl)) continue;
    const candTitle = normalizeTrackPart(item.trackName || '');
    if (
      candTitle &&
      (candTitle === normTitle || candTitle === normTitleLat || candTitle.includes(normTitle) || normTitle.includes(candTitle))
    ) {
      return {
        available: true,
        itunesId: item.trackId || null,
        matchedName: `${item.artistName} — ${item.trackName}`
      };
    }
  }
  return { available: false };
}

async function checkSongPreview(song, { probeItunes = true } = {}) {
  // Mirror server.js resolvePreviewUrl() priority order
  if (song.source === 'deezer' && song.deezerId) {
    const res = await fetchJsonWithBackoff(`https://api.deezer.com/track/${encodeURIComponent(song.deezerId)}`);
    if (!res.ok) {
      return { playable: false, transient: Boolean(res.transient), source: 'deezer', reason: res.reason };
    }
    if (res.data?.error) {
      const reason = `Deezer error ${res.data.error.code || ''}: ${res.data.error.message || 'unavailable'}`.trim();
      const fallback = probeItunes ? await probeItunesFallback(song) : null;
      return { playable: false, transient: false, source: 'deezer', reason, itunesFallback: fallback };
    }
    if (res.data?.preview && isAllowedUpstreamAudioUrl(res.data.preview)) {
      return { playable: true, source: 'deezer' };
    }
    const fallback = probeItunes ? await probeItunesFallback(song) : null;
    return {
      playable: false,
      transient: false,
      source: 'deezer',
      reason: 'Deezer returned empty/invalid preview URL',
      itunesFallback: fallback
    };
  }

  if (song.previewUrl && isAllowedUpstreamAudioUrl(song.previewUrl)) {
    return checkDirectUrlHead(song.previewUrl);
  }

  if (song.itunesId) {
    const res = await fetchJsonWithBackoff(`https://itunes.apple.com/lookup?id=${encodeURIComponent(song.itunesId)}&country=BG`);
    if (!res.ok) {
      return { playable: false, transient: Boolean(res.transient), source: 'itunes', reason: res.reason };
    }
    const url = res.data?.results?.[0]?.previewUrl;
    if (url && isAllowedUpstreamAudioUrl(url)) {
      return { playable: true, source: 'itunes' };
    }
    return { playable: false, transient: false, source: 'itunes', reason: 'iTunes returned empty/invalid preview URL' };
  }

  return { playable: false, transient: false, source: 'none', reason: 'No audio preview source' };
}

async function loadCheckpoint(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.checked === 'object') return parsed;
  } catch {}
  return { updatedAt: null, checked: {} };
}

async function saveCheckpoint(filePath, data) {
  const payload = JSON.stringify({ updatedAt: new Date().toISOString(), checked: data.checked }, null, 2);
  const tmp = `${filePath}.tmp`;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(tmp, payload, 'utf8');
  await fs.rename(tmp, filePath);
}

async function runPreviewSweep(songs, opts) {
  let queueItems;
  let scopeLabel;

  if (opts.dailyNext > 0) {
    queueItems = selectUpcomingDailySongs(songs, opts.dailyNext, opts.genre);
    scopeLabel = `next ${opts.dailyNext} Daily day(s)${opts.genre ? ` [${opts.genre}]` : ' [all genres]'}`;
  } else {
    const filtered = opts.genre ? songs.filter((s) => s.genre === opts.genre) : songs;
    queueItems = filtered.map((song) => ({ song, dailyRefs: [] }));
    scopeLabel = opts.genre ? `genre=${opts.genre}` : 'full catalog';
  }

  if (opts.limit > 0) {
    queueItems = queueItems.slice(0, opts.limit);
    scopeLabel += ` (limit ${opts.limit})`;
  }

  const checkpoint = opts.resume ? await loadCheckpoint(opts.checkpointPath) : { checked: {} };
  const pending = [];
  const dead = [];
  const transient = [];
  let playableCount = 0;
  let skippedFromCheckpoint = 0;

  for (const item of queueItems) {
    const prev = checkpoint.checked[item.song.id];
    if (opts.resume && prev && !prev.transient) {
      skippedFromCheckpoint += 1;
      if (prev.playable) playableCount += 1;
      else dead.push({ ...prev, dailyRefs: item.dailyRefs });
    } else {
      pending.push(item);
    }
  }

  console.log(`\nOnline Preview Sweep — ${scopeLabel}`);
  console.log(`  Targets: ${queueItems.length} tracks (${pending.length} to check, ${skippedFromCheckpoint} resumed from checkpoint)`);
  console.log(`  Workers: ${opts.concurrency} · pacing ${opts.delayMs}ms · iTunes fallback probe: ${opts.probeItunes ? 'on' : 'off'}`);

  let cursor = 0;
  let completed = 0;
  let sinceLastSave = 0;
  const startedAt = Date.now();
  let interrupted = false;

  const onSigInt = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    console.log('\nInterrupted — finishing in-flight checks and saving checkpoint...');
  };
  process.on('SIGINT', onSigInt);

  async function worker() {
    while (!interrupted) {
      const idx = cursor++;
      if (idx >= pending.length) break;
      const { song, dailyRefs } = pending[idx];
      const result = await checkSongPreview(song, { probeItunes: opts.probeItunes });

      const record = {
        id: song.id,
        artist: song.artist,
        title: song.title,
        genre: song.genre,
        difficulty: song.difficulty,
        source: result.source,
        deezerId: song.deezerId || null,
        itunesId: song.itunesId || null,
        playable: Boolean(result.playable),
        transient: Boolean(result.transient),
        reason: result.reason || null,
        itunesFallback: result.itunesFallback || null
      };

      checkpoint.checked[song.id] = record;
      if (record.playable) {
        playableCount += 1;
      } else if (record.transient) {
        transient.push({ ...record, dailyRefs });
      } else {
        dead.push({ ...record, dailyRefs });
      }

      completed += 1;
      sinceLastSave += 1;

      if (completed % 25 === 0 || completed === pending.length) {
        const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
        const rate = (completed / elapsedSec).toFixed(1);
        const pct = ((completed / Math.max(1, pending.length)) * 100).toFixed(1);
        process.stdout.write(
          `\r  Progress: ${completed}/${pending.length} (${pct}%) · ok=${playableCount} · dead=${dead.length} · retryable=${transient.length} · ${rate}/s   `
        );
      }

      if (sinceLastSave >= 50) {
        sinceLastSave = 0;
        await saveCheckpoint(opts.checkpointPath, checkpoint).catch(() => {});
      }

      if (opts.delayMs > 0 && !interrupted) {
        await sleep(opts.delayMs);
      }
    }
  }

  try {
    const workers = Array.from({ length: Math.min(opts.concurrency, Math.max(1, pending.length)) }, () => worker());
    await Promise.all(workers);
    if (pending.length > 0) process.stdout.write('\n');
    if (opts.resume || interrupted || pending.length >= 50) {
      await saveCheckpoint(opts.checkpointPath, checkpoint).catch(() => {});
    }
  } finally {
    process.off('SIGINT', onSigInt);
  }

  return {
    scope: scopeLabel,
    totalTargets: queueItems.length,
    checkedNow: completed,
    resumed: skippedFromCheckpoint,
    playableCount,
    dead,
    transient,
    interrupted
  };
}

/* ================= MAIN ================= */

function printIssueGroup(label, list, maxPrint) {
  if (list.length === 0) return;
  console.log(`\n${label} (${list.length}):`);
  for (const item of list.slice(0, maxPrint)) {
    console.log(`  - [${item.check}] ${item.msg}`);
  }
  if (list.length > maxPrint) {
    console.log(`  ... and ${list.length - maxPrint} more`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const raw = await fs.readFile(opts.catalogPath, 'utf8');
  const songs = JSON.parse(raw);

  console.log(`Loaded ${Array.isArray(songs) ? songs.length : 0} tracks from ${path.relative(ROOT_DIR, opts.catalogPath)}`);

  const offline = validateCatalogOffline(songs);

  console.log('\nPer-genre difficulty distribution (D1 / D2 / D3 / D4 / D5):');
  for (const [genre, info] of Object.entries(offline.genreSummary)) {
    const mode = FIXED_CUTOFF_GENRES.has(genre) ? 'cutoffs' : 'quantiles';
    console.log(`  ${genre.padEnd(9)} ${String(info.total).padStart(4)} tracks  [${info.tiers.map((n) => String(n).padStart(3)).join(' / ')}]  (${mode})`);
  }

  printIssueGroup('ERRORS', offline.errors, opts.maxPrint);
  printIssueGroup('WARNINGS', offline.warnings, opts.maxPrint);

  console.log(`\nOffline validation summary: ${offline.errors.length} error(s), ${offline.warnings.length} warning(s).`);

  let sweepReport = null;
  if (opts.checkPreviews) {
    sweepReport = await runPreviewSweep(songs, opts);
    console.log(
      `\nPreview sweep summary: ${sweepReport.playableCount}/${sweepReport.totalTargets} playable · ${sweepReport.dead.length} dead · ${sweepReport.transient.length} transient error(s)`
    );
    if (sweepReport.dead.length > 0) {
      console.log(`\nDead previews (${sweepReport.dead.length}):`);
      for (const d of sweepReport.dead.slice(0, opts.maxPrint)) {
        const fb = d.itunesFallback?.available
          ? ` | iTunes fallback: id=${d.itunesFallback.itunesId}${d.itunesFallback.existing ? ' (already on track)' : ` (${d.itunesFallback.matchedName || 'found'})`}`
          : '';
        const daily = d.dailyRefs?.length ? ` | DAILY: ${d.dailyRefs.slice(0, 3).join(', ')}` : '';
        console.log(`  - ${d.id} [${d.genre} D${d.difficulty}] ${d.artist} — ${d.title}: ${d.reason}${fb}${daily}`);
      }
      if (sweepReport.dead.length > opts.maxPrint) {
        console.log(`  ... and ${sweepReport.dead.length - opts.maxPrint} more`);
      }
    }
    if (sweepReport.transient.length > 0) {
      console.log(`\nTransient / retryable failures (${sweepReport.transient.length}):`);
      for (const tr of sweepReport.transient.slice(0, opts.maxPrint)) {
        console.log(`  - ${tr.id} (${tr.artist} — ${tr.title}): ${tr.reason}`);
      }
    }
  }

  if (opts.outPath) {
    const outPayload = {
      generatedAt: new Date().toISOString(),
      catalogPath: opts.catalogPath,
      totalTracks: Array.isArray(songs) ? songs.length : 0,
      offline: {
        errorCount: offline.errors.length,
        warningCount: offline.warnings.length,
        genreSummary: offline.genreSummary,
        errors: offline.errors,
        warnings: offline.warnings
      },
      previewSweep: sweepReport
    };
    await fs.mkdir(path.dirname(opts.outPath), { recursive: true });
    await fs.writeFile(opts.outPath, JSON.stringify(outPayload, null, 2) + '\n', 'utf8');
    console.log(`\nWrote JSON report to ${path.relative(ROOT_DIR, opts.outPath)}`);
  }

  const failedOffline = offline.errors.length > 0 || (opts.strict && offline.warnings.length > 0);
  const failedSweep = Boolean(sweepReport && sweepReport.dead.length > 0);
  if (failedOffline || failedSweep) {
    process.exitCode = 1;
  }
}

export {
  validateCatalogOffline,
  runPreviewSweep,
  expectedEraForYear,
  expectedFixedCutoffDifficulty,
  printIssueGroup
};

const isDirectRun = Boolean(
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
);

if (isDirectRun) {
  main().catch((err) => {
    console.error('[validate_catalog error]', err);
    process.exit(1);
  });
}
