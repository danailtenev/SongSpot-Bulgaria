import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPartyManager } from './partyRooms.js';
import { rejectUpgrade } from './wsLite.js';
import { createVisitorStats, isLocalOrTailscaleRequest } from './visitorStats.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const VALID_REPORT_REASONS = new Set(['wrong_youtube', 'wrong_views', 'wrong_artist', 'wrong_genre', 'wrong_date']);
const VALID_GENRE_IDS = new Set(['pop', 'rap', 'trap', 'popfolk', 'rock', 'estrada', 'alt', 'folk']);
const MAX_REPORT_FILE_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
const MAX_POST_BYTES = 64 * 1024;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024; // 30s preview clips are ~400KB-1.2MB
const AUDIO_CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_PREVIEW_URL_CACHE = 2500;
const MAX_CONCURRENT_UPSTREAM = 16;
const MAX_UPSTREAM_QUEUE = 64;
const MAX_EXCLUDE_IDS = 200;
const MAX_RATE_BUCKETS = 25000;

const ARTIST_SPLIT_RE = /[,&+/]|\s+(?:и|x|х|feat\.?|ft\.?|and|vs\.?|with)\s+/i;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

// Security headers sent on every response
const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: https://cdn-images.dzcdn.net https://e-cdns-images.dzcdn.net https://*.mzstatic.com",
  "media-src 'self' https://*.dzcdn.net https://audio-ssl.itunes.apple.com https://*.mzstatic.com",
  "connect-src 'self' ws: wss: https://*.dzcdn.net https://audio-ssl.itunes.apple.com https://*.mzstatic.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': CSP_HEADER
};

function parseDailyEpochMs(raw) {
  const m = String(raw || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return Date.UTC(2026, 11, 12); // 2026-12-12 = Songspot BG Daily #1
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? ms : Date.UTC(2026, 11, 12);
}

function headerAcceptsEncoding(acceptEncodingHeader, encoding) {
  const raw = String(acceptEncodingHeader || '').toLowerCase();
  if (!raw) return false;
  for (const part of raw.split(',')) {
    const [namePart, ...params] = part.split(';').map((s) => s.trim());
    if (namePart !== encoding) continue;
    const qParam = params.find((p) => p.startsWith('q='));
    if (qParam) {
      const qVal = Number(qParam.slice(2));
      if (!Number.isFinite(qVal) || qVal <= 0) return false;
    }
    return true;
  }
  return false;
}

function headerMatchesEtag(ifNoneMatchHeader, etag) {
  const raw = String(ifNoneMatchHeader || '').trim();
  if (!raw) return false;
  if (raw === '*') return true;
  return raw.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

function isAllowedUpstreamAudioUrl(rawUrl) {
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

export function isAllowedWsOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return true; // Non-browser clients (CLI, tests) omit Origin
  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!rawHost) return false;
  if (originHost === rawHost) return true;
  const stripDefaultPort = (h) => h.replace(/:(?:80|443)$/, '');
  return stripDefaultPort(originHost) === stripDefaultPort(rawHost);
}

function normalizeArtistKey(raw = '') {
  return String(raw || '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^\p{L}\p{N}\s:.'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function serializeSongPublic(s) {
  return {
    id: s.id,
    title: s.title,
    titleLatin: s.titleLatin,
    apiTitle: s.apiTitle || null,
    artist: s.artist,
    artistLatin: s.artistLatin,
    apiArtist: s.apiArtist || null,
    album: s.album,
    year: s.year,
    era: s.era,
    genre: s.genre,
    difficulty: s.difficulty,
    source: s.source,
    deezerId: s.deezerId,
    itunesId: s.itunesId,
    coverUrl: s.coverUrl,
    listenUrl: s.listenUrl,
    youtubeId: s.youtubeId || null,
    youtubeViews: s.youtubeViews || 0,
    spotifyId: s.spotifyId || null,
    spotifyPopularity: s.spotifyPopularity ?? null
  };
}

function sanitizeExcludeGenres(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const g of raw) {
    if (typeof g === 'string' && VALID_GENRE_IDS.has(g) && !out.includes(g)) {
      out.push(g);
    }
  }
  // Always keep at least 1 genre active
  if (out.length >= VALID_GENRE_IDS.size) return out.slice(0, VALID_GENRE_IDS.size - 1);
  return out;
}

function deterministicSeedFraction(key) {
  const digest = crypto.createHash('sha256').update(String(key)).digest();
  return digest.readUInt32BE(0) / 0x100000000;
}

function parseOptionalClipSeed(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0 && n < 1) return n;
  const s = String(raw).trim();
  if (/^[0-9a-f]{4,16}$/i.test(s)) {
    return deterministicSeedFraction(`songspot-bg-seed:${s.toLowerCase()}`);
  }
  return null;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_POST_BYTES) {
      const err = new Error('Request body too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function escapeMetaAttr(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export async function createAppServer(options = {}) {
  const PUBLIC_DIR = options.publicDir
    ? path.resolve(options.publicDir)
    : path.join(ROOT_DIR, 'public');
  const RUNTIME_DATA_DIR = options.dataDir
    ? path.resolve(options.dataDir)
    : (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT_DIR, 'data'));
  const SONGS_PATH = options.songsPath
    ? path.resolve(options.songsPath)
    : (process.env.SONGS_PATH ? path.resolve(process.env.SONGS_PATH) : path.join(ROOT_DIR, 'data', 'songs.json'));
  const REPORTS_PATH = options.reportsPath
    ? path.resolve(options.reportsPath)
    : (process.env.REPORTS_PATH ? path.resolve(process.env.REPORTS_PATH) : path.join(RUNTIME_DATA_DIR, 'reports.jsonl'));
  const STATS_PATH = options.statsPath
    ? path.resolve(options.statsPath)
    : (process.env.STATS_PATH ? path.resolve(process.env.STATS_PATH) : path.join(RUNTIME_DATA_DIR, 'stats.json'));
  const DAILY_EPOCH_UTC_MS = parseDailyEpochMs(options.dailyEpoch ?? process.env.DAILY_EPOCH);
  const TRUST_PROXY = options.trustProxy !== undefined
    ? Boolean(options.trustProxy)
    : ['1', 'true', 'yes'].includes(String(process.env.TRUST_PROXY || '').trim().toLowerCase());
  const parsedAudioCache = Number(options.maxAudioCache ?? process.env.MAX_AUDIO_CACHE);
  const MAX_AUDIO_CACHE = Number.isFinite(parsedAudioCache) && parsedAudioCache >= 10
    ? Math.min(5000, Math.floor(parsedAudioCache))
    : 1000; // ~500 MB RAM max at default 1000; lower on small VPS/containers (e.g. 200)
  const fetchFn = options.fetchImpl || globalThis.fetch;

  const SONGS = Array.isArray(options.songs)
    ? options.songs
    : JSON.parse(await fs.readFile(SONGS_PATH, 'utf8'));
  const SONG_BY_ID = new Map(SONGS.map((s) => [s.id, s]));
  const CATALOG_YEARS = SONGS.map((s) => Number(s.year)).filter((y) => Number.isInteger(y) && y >= 1900 && y <= 2100);
  const CATALOG_MIN_YEAR = CATALOG_YEARS.length > 0 ? Math.min(...CATALOG_YEARS) : 1955;
  const CATALOG_MAX_YEAR = CATALOG_YEARS.length > 0 ? Math.max(...CATALOG_YEARS) : 2026;
  const visitorStats = await createVisitorStats({ filePath: STATS_PATH });

  // Pre-serialize public catalog once at startup (eliminates repeated JSON.stringify CPU under load)
  const PUBLIC_CATALOG = SONGS.map((s) => ({
    id: s.id,
    title: s.title,
    titleLatin: s.titleLatin,
    apiTitle: s.apiTitle,
    artist: s.artist,
    artistLatin: s.artistLatin,
    apiArtist: s.apiArtist,
    searchAliases: s.searchAliases || '',
    album: s.album,
    year: s.year,
    era: s.era,
    genre: s.genre,
    difficulty: s.difficulty
  }));
  const CATALOG_JSON_BUF = Buffer.from(
    JSON.stringify({ total: PUBLIC_CATALOG.length, minYear: CATALOG_MIN_YEAR, maxYear: CATALOG_MAX_YEAR, songs: PUBLIC_CATALOG }),
    'utf8'
  );
  const CATALOG_GZ_BUF = zlib.gzipSync(CATALOG_JSON_BUF, { level: 9 });
  const CATALOG_BR_BUF = zlib.brotliCompressSync(CATALOG_JSON_BUF, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 }
  });
  const CATALOG_ETAG = `"${crypto.createHash('sha256').update(CATALOG_JSON_BUF).digest('hex').slice(0, 16)}"`;

  // Lightweight per-IP sliding-window rate limiter (aware of Cloudflare's CF-Connecting-IP)
  const rateBuckets = new Map(); // key -> { count, resetAt }

  function getClientIp(req) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim().slice(0, 64);
    if (TRUST_PROXY) {
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) {
        const first = xff.split(',')[0].trim();
        if (first) return first.slice(0, 64);
      }
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  function checkRateLimit(ip, bucket, maxPerWindow, windowMs = 60_000) {
    const now = Date.now();
    const key = `${bucket}:${ip}`;
    let entry = rateBuckets.get(key);
    if (!entry || entry.resetAt <= now) {
      if (rateBuckets.size >= MAX_RATE_BUCKETS) {
        for (const [k, v] of rateBuckets) {
          if (v.resetAt <= now) rateBuckets.delete(k);
          if (rateBuckets.size < MAX_RATE_BUCKETS * 0.8) break;
        }
        if (rateBuckets.size >= MAX_RATE_BUCKETS) {
          rateBuckets.delete(rateBuckets.keys().next().value);
        }
      }
      entry = { count: 1, resetAt: now + windowMs };
      rateBuckets.set(key, entry);
      return { allowed: true, retryAfterSec: 0 };
    }
    entry.count += 1;
    if (entry.count > maxPerWindow) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  // Bounded caches for preview URLs, audio bytes (true LRU), and in-flight promises
  const previewUrlCache = new Map(); // songId -> { url, expiresAt }
  const audioBufferCache = new Map(); // songId -> { buffer, contentType, cachedAt }
  const inFlightAudio = new Map(); // songId -> Promise<{ buffer, contentType, cachedAt }>

  // Concurrency semaphore protecting upstream Deezer/iTunes APIs during traffic spikes
  let activeUpstream = 0;
  const upstreamQueue = [];

  async function withUpstreamSlot(fn) {
    if (activeUpstream >= MAX_CONCURRENT_UPSTREAM) {
      if (upstreamQueue.length >= MAX_UPSTREAM_QUEUE) {
        const err = new Error('Audio server busy — please retry in a moment');
        err.statusCode = 503;
        throw err;
      }
      await new Promise((resolve) => upstreamQueue.push(resolve));
    }
    activeUpstream += 1;
    try {
      return await fn();
    } finally {
      activeUpstream -= 1;
      const next = upstreamQueue.shift();
      if (next) next();
    }
  }

  function cachePreviewUrl(songId, url, ttlMs) {
    if (previewUrlCache.size >= MAX_PREVIEW_URL_CACHE) {
      const oldestKey = previewUrlCache.keys().next().value;
      previewUrlCache.delete(oldestKey);
    }
    previewUrlCache.set(songId, { url, expiresAt: Date.now() + ttlMs });
  }

  async function resolvePreviewUrl(song) {
    const now = Date.now();
    const cached = previewUrlCache.get(song.id);
    if (cached && cached.expiresAt > now) {
      return cached.url;
    }

    if (song.source === 'deezer' && song.deezerId) {
      const data = await withUpstreamSlot(async () => {
        const res = await fetchFn(`https://api.deezer.com/track/${encodeURIComponent(song.deezerId)}`, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        if (!res.ok) throw new Error(`Deezer track lookup HTTP ${res.status}`);
        return res.json();
      });
      if (!data?.preview || !isAllowedUpstreamAudioUrl(data.preview)) {
        throw new Error('No valid preview URL returned from Deezer');
      }
      cachePreviewUrl(song.id, data.preview, 8 * 60 * 1000);
      return data.preview;
    }

    if (song.previewUrl && isAllowedUpstreamAudioUrl(song.previewUrl)) {
      cachePreviewUrl(song.id, song.previewUrl, 60 * 60 * 1000);
      return song.previewUrl;
    }

    if (song.itunesId) {
      const data = await withUpstreamSlot(async () => {
        const res = await fetchFn(`https://itunes.apple.com/lookup?id=${encodeURIComponent(song.itunesId)}&country=BG`, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        if (!res.ok) throw new Error(`iTunes track lookup HTTP ${res.status}`);
        return res.json();
      });
      const url = data?.results?.[0]?.previewUrl;
      if (!url || !isAllowedUpstreamAudioUrl(url)) {
        throw new Error('No valid preview URL returned from iTunes');
      }
      cachePreviewUrl(song.id, url, 60 * 60 * 1000);
      return url;
    }

    throw new Error('Song has no audio preview source');
  }

  async function fetchAudioBytes(song) {
    const now = Date.now();
    const cached = audioBufferCache.get(song.id);
    if (cached && now - cached.cachedAt < AUDIO_CACHE_TTL_MS) {
      audioBufferCache.delete(song.id);
      audioBufferCache.set(song.id, cached);
      return cached;
    }

    if (inFlightAudio.has(song.id)) {
      return inFlightAudio.get(song.id);
    }

    const promise = (async () => {
      let url = await resolvePreviewUrl(song);
      if (!isAllowedUpstreamAudioUrl(url)) {
        throw new Error('Blocked upstream audio host');
      }
      const download = (targetUrl) =>
        withUpstreamSlot(async () => {
          const res = await fetchFn(targetUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
          if (!res.ok) return { ok: false, status: res.status };
          const declaredLen = Number(res.headers.get('content-length') || 0);
          if (declaredLen > MAX_AUDIO_BYTES) {
            throw new Error('Upstream audio exceeds size limit');
          }
          const arrayBuffer = await res.arrayBuffer();
          if (arrayBuffer.byteLength > MAX_AUDIO_BYTES) {
            throw new Error('Upstream audio exceeds size limit');
          }
          return {
            ok: true,
            buffer: Buffer.from(arrayBuffer),
            rawCt: (res.headers.get('content-type') || '').toLowerCase()
          };
        });

      let dl = await download(url);

      // Retry once if a cached signed Deezer URL expired early
      if (!dl.ok) {
        previewUrlCache.delete(song.id);
        url = await resolvePreviewUrl(song);
        if (!isAllowedUpstreamAudioUrl(url)) {
          throw new Error('Blocked upstream audio host');
        }
        dl = await download(url);
      }

      if (!dl.ok) {
        throw new Error(`Audio upstream HTTP ${dl.status}`);
      }

      const { buffer, rawCt } = dl;
      const contentType = rawCt.startsWith('audio/')
        ? rawCt.split(';')[0]
        : (song.source === 'itunes' ? 'audio/mp4' : 'audio/mpeg');

      if (audioBufferCache.size >= MAX_AUDIO_CACHE) {
        const oldestKey = audioBufferCache.keys().next().value;
        audioBufferCache.delete(oldestKey);
      }
      const entry = { buffer, contentType, cachedAt: Date.now() };
      audioBufferCache.set(song.id, entry);
      return entry;
    })();

    inFlightAudio.set(song.id, promise);
    try {
      return await promise;
    } finally {
      inFlightAudio.delete(song.id);
    }
  }

  // Precompute normalized artist token sets per song once at startup for fast multi-artist filtering
  const SONG_ARTIST_KEYS = new Map();
  for (const s of SONGS) {
    const keys = new Set();
    for (const field of [s.artist, s.artistLatin, s.apiArtist]) {
      if (!field) continue;
      const fullNorm = normalizeArtistKey(field);
      if (fullNorm) keys.add(fullNorm);
      for (const part of String(field).split(ARTIST_SPLIT_RE)) {
        const k = normalizeArtistKey(part);
        if (k.length >= 2) keys.add(k);
      }
    }
    const featMatches = String(s.title || '').matchAll(/(?:feat\.?|ft\.?)\s+([^)\]]+)/gi);
    for (const m of featMatches) {
      for (const part of m[1].split(ARTIST_SPLIT_RE)) {
        const k = normalizeArtistKey(part);
        if (k.length >= 2) keys.add(k);
      }
    }
    SONG_ARTIST_KEYS.set(s.id, keys);
  }

  function songMatchesArtists(song, normalizedArtists) {
    if (!normalizedArtists || normalizedArtists.size === 0) return true;
    const keys = SONG_ARTIST_KEYS.get(song.id);
    if (!keys) return false;
    for (const want of normalizedArtists) {
      if (keys.has(want)) return true;
    }
    return false;
  }

  function parseOptionalYear(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n)) return null;
    return Math.min(CATALOG_MAX_YEAR, Math.max(CATALOG_MIN_YEAR, Math.round(n)));
  }

  function normalizeYearRange(rawFrom, rawTo) {
    let from = parseOptionalYear(rawFrom);
    let to = parseOptionalYear(rawTo);
    if (from === null && to === null) return { yearFrom: null, yearTo: null };
    if (from === null) from = CATALOG_MIN_YEAR;
    if (to === null) to = CATALOG_MAX_YEAR;
    if (from > to) [from, to] = [to, from];
    if (from <= CATALOG_MIN_YEAR && to >= CATALOG_MAX_YEAR) {
      return { yearFrom: null, yearTo: null };
    }
    return { yearFrom: from, yearTo: to };
  }

  function selectSong({ genre = 'all', era = 'any', yearFrom = null, yearTo = null, difficulty = 1, artists = [], excludeGenres = [], excludeIds = [], challengeId = null }) {
    if (typeof challengeId === 'string' && SONG_BY_ID.has(challengeId)) {
      return { song: SONG_BY_ID.get(challengeId), relaxed: false, poolSize: 1 };
    }

    const diffNum = Math.min(5, Math.max(1, Math.round(Number(difficulty) || 1)));
    const safeExclude = Array.isArray(excludeIds)
      ? excludeIds.filter((x) => typeof x === 'string').slice(-MAX_EXCLUDE_IDS)
      : [];
    const excluded = new Set(safeExclude);
    const excludedGenreSet = new Set(sanitizeExcludeGenres(excludeGenres));
    const { yearFrom: effYearFrom, yearTo: effYearTo } = normalizeYearRange(yearFrom, yearTo);
    const hasYearRange = effYearFrom !== null && effYearTo !== null;

    const normArtists = new Set(
      (Array.isArray(artists) ? artists : [])
        .filter((a) => typeof a === 'string' && a.trim())
        .slice(0, 20)
        .map((a) => normalizeArtistKey(a))
        .filter(Boolean)
    );

    const artistPool = normArtists.size > 0
      ? SONGS.filter((s) => songMatchesArtists(s, normArtists))
      : SONGS;

    const matchesGenreOnly = (s) => {
      if (normArtists.size > 0) return true;
      if (genre && genre !== 'all') return s.genre === genre;
      if (excludedGenreSet.size > 0 && excludedGenreSet.has(s.genre)) return false;
      return true;
    };

    const matchesGenreEra = artistPool.filter((s) => {
      if (!matchesGenreOnly(s)) return false;
      if (hasYearRange) {
        const y = Number(s.year);
        if (!Number.isFinite(y) || y < effYearFrom || y > effYearTo) return false;
      } else if (era && era !== 'any' && s.era !== era) {
        return false;
      }
      return true;
    });

    const basePool = matchesGenreEra.length > 0
      ? matchesGenreEra
      : (normArtists.size > 0
        ? artistPool
        : SONGS.filter(matchesGenreOnly));

    let candidates = basePool.filter((s) => s.difficulty === diffNum);
    let relaxed = matchesGenreEra.length === 0;

    if (candidates.length === 0) {
      candidates = basePool.filter((s) => Math.abs(s.difficulty - diffNum) <= 1);
      relaxed = true;
    }
    if (candidates.length === 0) {
      candidates = basePool.length > 0 ? basePool : SONGS;
      relaxed = true;
    }

    const fresh = candidates.filter((s) => !excluded.has(s.id));
    const finalPool = fresh.length > 0 ? fresh : candidates;
    const chosen = finalPool[Math.floor(Math.random() * finalPool.length)];
    return { song: chosen, relaxed, poolSize: candidates.length };
  }

  async function selectPlayableSong(opts) {
    const safeExcludes = Array.isArray(opts.excludeIds)
      ? opts.excludeIds.filter((x) => typeof x === 'string').slice(-MAX_EXCLUDE_IDS)
      : [];
    const tried = new Set(safeExcludes);
    const isValidChallenge = Boolean(typeof opts.challengeId === 'string' && SONG_BY_ID.has(opts.challengeId));
    const maxAttempts = isValidChallenge ? 2 : 4;
    let selected = null;
    let resolvedPreviewUrl = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const pick = selectSong({
        ...opts,
        excludeIds: [...tried],
        challengeId: isValidChallenge ? opts.challengeId : null
      });
      if (!pick.song) break;
      if (!isValidChallenge) tried.add(pick.song.id);
      try {
        resolvedPreviewUrl = await resolvePreviewUrl(pick.song);
        selected = { ...pick, resolvedPreviewUrl };
        break;
      } catch {
        if (!selected) selected = { ...pick, resolvedPreviewUrl: null };
      }
    }
    return selected;
  }

  // Deterministic Daily Songspot BG (Europe/Sofia calendar day, global & per-genre)
  const dailySongCache = new Map(); // "YYYY-MM-DD:genre" -> { slots, dayNumber, dateKey, genre }

  function getSofiaDateInfo() {
    const dateKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Sofia',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
    const [y, m, d] = dateKey.split('-').map(Number);
    const utcDayMs = Date.UTC(y, m - 1, d);
    const diffDays = Math.floor((utcDayMs - DAILY_EPOCH_UTC_MS) / 86_400_000);
    const dayNumber = Math.max(1, diffDays + 1);
    return { dateKey, dayNumber, month: m, day: d };
  }

  function isChristmasSeasonInSofia() {
    const { month, day } = getSofiaDateInfo();
    return month === 12 || (month === 1 && day <= 5);
  }

  async function getDailyPack(genre = 'all') {
    const validGenres = new Set(['all', ...VALID_GENRE_IDS]);
    const safeGenre = validGenres.has(genre) ? genre : 'all';
    const { dateKey, dayNumber } = getSofiaDateInfo();
    const cacheKey = `${dateKey}:${safeGenre}`;
    const cached = dailySongCache.get(cacheKey);
    if (cached) return cached;

    if (dailySongCache.size > 40) dailySongCache.clear();

    const genrePool = safeGenre === 'all' ? SONGS : SONGS.filter((s) => s.genre === safeGenre);
    const usedIds = new Set();

    const tierPlans = [1, 2, 3, 4, 5].map((diff) => {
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
      if (pool.length === 0) pool = SONGS;

      const digest = crypto.createHash('sha256').update(`songspot-bg-daily-v2:${dateKey}:${safeGenre}:d${diff}`).digest();
      const startIdx = digest.readUInt32BE(0) % pool.length;
      const stride = (digest.readUInt32BE(4) % Math.max(1, pool.length - 1)) || 1;
      const candidates = [];
      for (let i = 0; i < Math.min(6, pool.length); i++) {
        candidates.push(pool[(startIdx + i * stride) % pool.length]);
      }
      usedIds.add(candidates[0].id);
      return { difficulty: diff, candidates };
    });

    const resolvedSlots = await Promise.all(
      tierPlans.map(async ({ difficulty, candidates }) => {
        let chosen = candidates[0];
        let resolvedPreviewUrl = null;
        for (const cand of candidates) {
          try {
            resolvedPreviewUrl = await resolvePreviewUrl(cand);
            chosen = cand;
            break;
          } catch {
            // Try next deterministic candidate if preview temporarily fails
          }
        }
        const clipSeed = deterministicSeedFraction(`songspot-bg-daily-slice-v1:${dateKey}:${safeGenre}:d${difficulty}:${chosen.id}`);
        return { difficulty, song: chosen, resolvedPreviewUrl, clipSeed };
      })
    );

    const entry = { slots: resolvedSlots, dayNumber, dateKey, genre: safeGenre };
    dailySongCache.set(cacheKey, entry);
    return entry;
  }

  const partyManager = createPartyManager({
    selectPlayableSong,
    fetchAudioBytes,
    songById: SONG_BY_ID,
    serializeSongPublic,
    catalogMinYear: CATALOG_MIN_YEAR,
    catalogMaxYear: CATALOG_MAX_YEAR
  });

  function buildDynamicOgHtml(rawHtml, req, reqUrl) {
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const safeHost = /^[A-Za-z0-9.\-:\[\]]{1,120}$/.test(rawHost) ? rawHost : '';
    const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = xfProto === 'https' || req.headers['cf-visitor']?.includes('"https"') ? 'https' : 'http';
    const origin = safeHost ? `${proto}://${safeHost}` : '';
    const imageUrl = origin ? `${origin}/og-card.png` : '/og-card.png';

    let ogTitle = 'Songspot BG — Guess the Bulgarian song in 0.1 seconds';
    let ogDesc = `Test your ear across ${SONGS.length.toLocaleString('en-US')} Bulgarian hits — Solo, Daily 5-Song Challenge, Artist Mode, and Live Party Rooms!`;

    const partyCode = (reqUrl.searchParams.get('party') || '').trim().toUpperCase();
    const dailyParam = reqUrl.searchParams.get('daily');
    const challengeId = reqUrl.searchParams.get('c');

    if (/^[A-Za-z0-9]{6}$/.test(partyCode)) {
      const preview = partyManager.getPublicPreview(partyCode);
      ogTitle = `🎉 Join Songspot BG Party · Room ${partyCode}`;
      if (preview) {
        const modeTxt = preview.mode === 'gauntlet' ? 'Easy → Impossible' : `${preview.totalRounds} rounds`;
        const pWord = preview.playerCount === 1 ? 'player' : 'players';
        ogDesc = `${preview.playerCount} ${pWord} in lobby · ${modeTxt}. Race friends to guess Bulgarian hits from 0.1s clips!`;
      } else {
        ogDesc = 'You\'re invited to a live Bulgarian music quiz Party Room — race friends to guess songs from 0.1s clips!';
      }
    } else if (dailyParam !== null) {
      const { dayNumber } = getSofiaDateInfo();
      ogTitle = `📅 Songspot BG Daily #${dayNumber}`;
      ogDesc = 'Play today\'s 5 Bulgarian songs from Easy to Impossible and share your scorecard!';
    } else if (challengeId && SONG_BY_ID.has(challengeId)) {
      ogTitle = '🎯 Songspot BG — Friend Challenge!';
      ogDesc = 'Your friend challenged you to guess this Bulgarian hit from just 0.1 seconds. Can you beat their score?';
    }

    const eTitle = escapeMetaAttr(ogTitle);
    const eDesc = escapeMetaAttr(ogDesc);
    const eImg = escapeMetaAttr(imageUrl);

    const seasonalHtml = isChristmasSeasonInSofia()
      ? rawHtml.replace(/<body class="([^"]*)"/, (m, cls) => (cls.includes('theme-christmas') ? m : `<body class="${cls} theme-christmas"`))
      : rawHtml.replace(/<body class="([^"]*)"/, (_m, cls) => `<body class="${cls.replace(/\btheme-christmas\b/g, '').replace(/\s+/g, ' ').trim()}"`);

    return seasonalHtml
      .replace(/<meta property="og:title" content="[^"]*"\s*\/>/, `<meta property="og:title" content="${eTitle}" />`)
      .replace(/<meta property="og:description" content="[^"]*"\s*\/>/, `<meta property="og:description" content="${eDesc}" />`)
      .replace(/<meta property="og:image" content="[^"]*"\s*\/>/, `<meta property="og:image" content="${eImg}" />`)
      .replace(/<meta name="twitter:title" content="[^"]*"\s*\/>/, `<meta name="twitter:title" content="${eTitle}" />`)
      .replace(/<meta name="twitter:description" content="[^"]*"\s*\/>/, `<meta name="twitter:description" content="${eDesc}" />`)
      .replace(/<meta name="twitter:image" content="[^"]*"\s*\/>/, `<meta name="twitter:image" content="${eImg}" />`);
  }

  const server = http.createServer(async (req, res) => {
    try {
      let reqUrl;
      try {
        reqUrl = new URL(req.url || '/', 'http://localhost');
      } catch {
        return sendJson(res, 400, { error: 'Malformed request URL' });
      }

      let pathname;
      try {
        pathname = decodeURIComponent(reqUrl.pathname);
      } catch {
        return sendJson(res, 400, { error: 'Malformed URL path' });
      }

      if (pathname.includes('\0')) {
        return sendJson(res, 400, { error: 'Invalid path' });
      }

      // 0. Health check endpoint for Docker / reverse-proxy probes
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/healthz') {
        const body = Buffer.from(
          JSON.stringify({ ok: true, tracks: SONGS.length, uptimeSec: Math.floor(process.uptime()) }),
          'utf8'
        );
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store'
        });
        return req.method === 'HEAD' ? res.end() : res.end(body);
      }

      const clientIp = getClientIp(req);
      const generalLimit = checkRateLimit(clientIp, 'gen', 180);
      if (!generalLimit.allowed) {
        return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(generalLimit.retryAfterSec) });
      }

      // 1. Catalog endpoint (pre-serialized + Brotli/Gzip pre-compressed + ETag + rate-limited)
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/catalog') {
        const catLimit = checkRateLimit(clientIp, 'cat', 30);
        if (!catLimit.allowed) {
          return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(catLimit.retryAfterSec) });
        }
        const cacheBaseHeaders = {
          ...SECURITY_HEADERS,
          'ETag': CATALOG_ETAG,
          'Vary': 'Accept-Encoding',
          'Cache-Control': 'public, max-age=300'
        };
        if (headerMatchesEtag(req.headers['if-none-match'], CATALOG_ETAG)) {
          res.writeHead(304, cacheBaseHeaders);
          return res.end();
        }
        const ae = req.headers['accept-encoding'];
        let payloadBuf = CATALOG_JSON_BUF;
        const encodingHeaders = {};
        if (headerAcceptsEncoding(ae, 'br')) {
          payloadBuf = CATALOG_BR_BUF;
          encodingHeaders['Content-Encoding'] = 'br';
        } else if (headerAcceptsEncoding(ae, 'gzip')) {
          payloadBuf = CATALOG_GZ_BUF;
          encodingHeaders['Content-Encoding'] = 'gzip';
        }
        res.writeHead(200, {
          ...cacheBaseHeaders,
          ...encodingHeaders,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': payloadBuf.length
        });
        return req.method === 'HEAD' ? res.end() : res.end(payloadBuf);
      }

      // 2. Start round endpoint (supports genre, era, year range, difficulty, multi-artist mode, & challengeId)
      if ((req.method === 'POST' || req.method === 'GET') && pathname === '/api/round') {
        const apiLimit = checkRateLimit(clientIp, 'round', 60);
        if (!apiLimit.allowed) {
          return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(apiLimit.retryAfterSec) });
        }

        let params = {};
        if (req.method === 'POST') {
          try {
            params = await readJsonBody(req);
          } catch (err) {
            if (err?.statusCode === 413) {
              return sendJson(res, 413, { error: 'Request body too large' });
            }
            params = {};
          }
        } else {
          params = Object.fromEntries(reqUrl.searchParams.entries());
          if (typeof params.artists === 'string' && params.artists) {
            params.artists = params.artists.split('|').filter(Boolean);
          }
          if (typeof params.excludeGenres === 'string' && params.excludeGenres) {
            params.excludeGenres = params.excludeGenres.split(',').filter(Boolean);
          }
        }

        const selected = await selectPlayableSong({
          genre: typeof params.genre === 'string' ? params.genre : 'all',
          era: typeof params.era === 'string' ? params.era : 'any',
          yearFrom: params.yearFrom,
          yearTo: params.yearTo,
          difficulty: params.difficulty || 1,
          artists: Array.isArray(params.artists) ? params.artists : [],
          excludeGenres: Array.isArray(params.excludeGenres) ? params.excludeGenres : [],
          excludeIds: Array.isArray(params.excludeIds) ? params.excludeIds : [],
          challengeId: typeof params.challengeId === 'string' ? params.challengeId : null
        });

        if (!selected?.song) {
          return sendJson(res, 404, { error: 'No matching Bulgarian tracks found' });
        }

        const s = selected.song;
        const requestedSeed = parseOptionalClipSeed(params.clipSeed);
        const isChallenge = Boolean(typeof params.challengeId === 'string' && SONG_BY_ID.has(params.challengeId));
        const clipSeed = requestedSeed !== null
          ? requestedSeed
          : (isChallenge
            ? deterministicSeedFraction(`songspot-bg-challenge-v1:${s.id}`)
            : crypto.randomBytes(4).readUInt32BE(0) / 0x100000000);
        fetchAudioBytes(s).catch(() => {});
        visitorStats.recordEvent('round', clientIp);

        return sendJson(res, 200, {
          roundId: `${s.id}-${Date.now().toString(36)}`,
          relaxedFilter: selected.relaxed,
          poolSize: selected.poolSize,
          clipSeed,
          song: serializeSongPublic(s),
          audioUrl: `/api/audio/${encodeURIComponent(s.id)}`,
          directPreviewUrl: selected.resolvedPreviewUrl || s.previewUrl || null
        });
      }

      // 2b. Daily Songspot BG endpoint (5 deterministic tracks per Sofia day: Easy -> Impossible)
      if (req.method === 'GET' && pathname === '/api/daily') {
        const dailyLimit = checkRateLimit(clientIp, 'daily', 45);
        if (!dailyLimit.allowed) {
          return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(dailyLimit.retryAfterSec) });
        }
        const reqGenre = reqUrl.searchParams.get('genre') || 'all';
        const daily = await getDailyPack(reqGenre);
        const serializedSlots = daily.slots.map(({ difficulty, song, resolvedPreviewUrl, clipSeed }) => ({
          difficulty,
          roundId: `daily-${daily.dateKey}-${daily.genre}-d${difficulty}`,
          clipSeed,
          song: serializeSongPublic(song),
          audioUrl: `/api/audio/${encodeURIComponent(song.id)}`,
          directPreviewUrl: resolvedPreviewUrl || song.previewUrl || null
        }));
        if (daily.slots[0]?.song) fetchAudioBytes(daily.slots[0].song).catch(() => {});
        visitorStats.recordEvent('daily', clientIp);
        const benchmarks = visitorStats.getDailyPackBenchmarks({ dateKey: daily.dateKey, genre: daily.genre });
        return sendJson(res, 200, {
          roundId: serializedSlots[0].roundId,
          isDaily: true,
          dayNumber: daily.dayNumber,
          dateKey: daily.dateKey,
          dailyGenre: daily.genre,
          benchmarks,
          songs: serializedSlots,
          song: serializedSlots[0].song,
          clipSeed: serializedSlots[0].clipSeed,
          audioUrl: serializedSlots[0].audioUrl,
          directPreviewUrl: serializedSlots[0].directPreviewUrl
        });
      }

      // 2b-ii. Anonymous Daily Benchmark result submission & readback (strictly zero-PII aggregates)
      if (req.method === 'POST' && pathname === '/api/daily/result') {
        const benchLimit = checkRateLimit(clientIp, 'daily_result', 30);
        if (!benchLimit.allowed) {
          return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(benchLimit.retryAfterSec) });
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err?.statusCode === 413 ? 413 : 400, {
            error: err?.statusCode === 413 ? 'Request body too large' : 'Invalid request body'
          });
        }
        const { dateKey: todayKey } = getSofiaDateInfo();
        const dateKey = typeof body.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.dateKey)
          ? body.dateKey
          : todayKey;
        const genre = typeof body.genre === 'string' && (body.genre === 'all' || VALID_GENRE_IDS.has(body.genre))
          ? body.genre
          : 'all';
        const difficulty = Math.min(5, Math.max(1, Math.round(Number(body.difficulty) || 1)));
        const won = Boolean(body.won);
        const STAGE_SECS_LIST = [0.1, 0.5, 2, 8, 15];
        let stageIdx = Number.isInteger(Number(body.stageIdx)) ? Math.min(4, Math.max(0, Number(body.stageIdx))) : -1;
        if (stageIdx < 0) {
          const usedSec = Number(body.usedSec);
          const exactIdx = STAGE_SECS_LIST.findIndex((s) => Math.abs(s - usedSec) < 0.01);
          stageIdx = exactIdx >= 0 ? exactIdx : 4;
        }
        const out = visitorStats.recordDailyBenchmark({
          dateKey,
          genre,
          difficulty,
          won,
          stageIdx,
          clientIp
        });
        const packBenchmarks = visitorStats.getDailyPackBenchmarks({ dateKey, genre });
        return sendJson(res, 200, {
          ok: true,
          recorded: out.recorded,
          benchmark: out.benchmark,
          benchmarks: packBenchmarks
        });
      }

      if (req.method === 'GET' && pathname === '/api/daily/benchmarks') {
        const benchReadLimit = checkRateLimit(clientIp, 'daily_bench_read', 60);
        if (!benchReadLimit.allowed) {
          return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(benchReadLimit.retryAfterSec) });
        }
        const { dateKey: todayKey } = getSofiaDateInfo();
        const rawDate = reqUrl.searchParams.get('date') || todayKey;
        const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : todayKey;
        const rawGenre = reqUrl.searchParams.get('genre') || 'all';
        const genre = rawGenre === 'all' || VALID_GENRE_IDS.has(rawGenre) ? rawGenre : 'all';
        return sendJson(res, 200, {
          dateKey,
          genre,
          benchmarks: visitorStats.getDailyPackBenchmarks({ dateKey, genre })
        });
      }

      // 2c. In-game Report Track endpoint (appends validated JSON line to REPORTS_PATH)
      if (req.method === 'POST' && pathname === '/api/report') {
        const repLimit = checkRateLimit(clientIp, 'report', 15);
        if (!repLimit.allowed) {
          return sendJson(res, 429, { error: 'Too many reports — try again in a minute' }, { 'Retry-After': String(repLimit.retryAfterSec) });
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err?.statusCode === 413 ? 413 : 400, {
            error: err?.statusCode === 413 ? 'Request body too large' : 'Invalid request body'
          });
        }
        const songId = typeof body.songId === 'string' ? body.songId.trim() : '';
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (!songId || !SONG_BY_ID.has(songId)) {
          return sendJson(res, 400, { error: 'Invalid songId' });
        }
        if (!VALID_REPORT_REASONS.has(reason)) {
          return sendJson(res, 400, { error: 'Invalid report reason' });
        }
        const note = typeof body.note === 'string'
          ? body.note.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240)
          : '';

        const repStat = await fs.stat(REPORTS_PATH).catch(() => null);
        if (repStat && repStat.size >= MAX_REPORT_FILE_BYTES) {
          return sendJson(res, 503, { error: 'Report log full' });
        }
        const s = SONG_BY_ID.get(songId);
        const record = {
          ts: new Date().toISOString(),
          songId: s.id,
          artist: s.artist,
          title: s.title,
          genre: s.genre,
          year: s.year,
          youtubeId: s.youtubeId || null,
          youtubeViews: s.youtubeViews || 0,
          reason,
          note
        };
        await fs.mkdir(path.dirname(REPORTS_PATH), { recursive: true });
        await fs.appendFile(REPORTS_PATH, `${JSON.stringify(record)}\n`, 'utf8');
        return sendJson(res, 200, { ok: true });
      }

      // 2d. Live Multiplayer Party Rooms (WS + SSE + POST)
      if (pathname === '/api/party/create' && req.method === 'POST') {
        const pLimit = checkRateLimit(clientIp, 'party_create', 6);
        if (!pLimit.allowed) {
          return sendJson(res, 429, { error: 'Too many rooms created — wait a moment' }, { 'Retry-After': String(pLimit.retryAfterSec) });
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err?.statusCode === 413 ? 413 : 400, {
            error: err?.statusCode === 413 ? 'Request body too large' : 'Invalid JSON'
          });
        }
        const created = partyManager.createRoom({ name: body.name, settings: body.settings });
        if (created?.error) return sendJson(res, created.status || 503, { error: created.error });
        visitorStats.recordEvent('party_create', clientIp);
        return sendJson(res, 200, created);
      }

      const partyMatch = pathname.match(/^\/api\/party\/([A-Za-z0-9]{6})\/(join|events|state|audio|settings|start|rematch|ready|guess|year-guess|skip|next|kick|transfer-host|spectate|leave)$/);
      if (partyMatch) {
        const [, roomCode, action] = partyMatch;

        if (action === 'events' && req.method === 'GET') {
          const playerId = reqUrl.searchParams.get('playerId') || '';
          const token = reqUrl.searchParams.get('token') || '';
          const r = partyManager.attachSSE(roomCode, playerId, token, req, res);
          if (r?.error) return sendJson(res, r.status || 400, { error: r.error });
          return;
        }

        if (action === 'state' && req.method === 'GET') {
          const pStateLimit = checkRateLimit(clientIp, 'party_state', 120);
          if (!pStateLimit.allowed) {
            return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(pStateLimit.retryAfterSec) });
          }
          const playerId = reqUrl.searchParams.get('playerId') || '';
          const token = reqUrl.searchParams.get('token') || '';
          const r = partyManager.getRoomState(roomCode, playerId, token);
          if (r?.error) return sendJson(res, r.status || 400, { error: r.error });
          return sendJson(res, 200, r);
        }

        if (action === 'audio' && req.method === 'GET') {
          const pAudioLimit = checkRateLimit(clientIp, 'audio', 90);
          if (!pAudioLimit.allowed) {
            return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(pAudioLimit.retryAfterSec) });
          }
          const roundToken = reqUrl.searchParams.get('t') || '';
          const song = partyManager.getRoomAudioSong(roomCode, roundToken);
          if (!song) return sendJson(res, 404, { error: 'No active party track' });
          const { buffer, contentType } = await fetchAudioBytes(song);
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': contentType,
            'Content-Length': buffer.length,
            'Cache-Control': 'no-store'
          });
          return res.end(buffer);
        }

        if (req.method === 'POST') {
          const pActLimit = checkRateLimit(clientIp, 'party_act', 90);
          if (!pActLimit.allowed) {
            return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(pActLimit.retryAfterSec) });
          }
          let body = {};
          try {
            body = await readJsonBody(req);
          } catch (err) {
            return sendJson(res, err?.statusCode === 413 ? 413 : 400, {
              error: err?.statusCode === 413 ? 'Request body too large' : 'Invalid JSON'
            });
          }

          let result;
          if (action === 'join') result = partyManager.joinRoom(roomCode, { name: body.name });
          else if (action === 'settings') result = partyManager.updateSettings(roomCode, body.playerId, body.token, body.settings);
          else if (action === 'start') result = await partyManager.startGame(roomCode, body.playerId, body.token);
          else if (action === 'rematch') result = await partyManager.rematchGame(roomCode, body.playerId, body.token);
          else if (action === 'ready') result = partyManager.markReady(roomCode, body.playerId, body.token, body.roundIndex);
          else if (action === 'guess') result = partyManager.submitGuess(roomCode, body.playerId, body.token, body.songId);
          else if (action === 'year-guess') result = partyManager.submitYearGuess(roomCode, body.playerId, body.token, { year: body.year, skip: Boolean(body.skip) });
          else if (action === 'skip') result = partyManager.skipStage(roomCode, body.playerId, body.token);
          else if (action === 'next') result = await partyManager.nextAction(roomCode, body.playerId, body.token);
          else if (action === 'kick') result = partyManager.kickPlayer(roomCode, body.playerId, body.token, body.targetPlayerId);
          else if (action === 'transfer-host') result = partyManager.transferHost(roomCode, body.playerId, body.token, body.targetPlayerId);
          else if (action === 'spectate') result = partyManager.setSpectating(roomCode, body.playerId, body.token, Boolean(body.spectating));
          else if (action === 'leave') result = partyManager.leaveRoom(roomCode, body.playerId, body.token);

          if (result?.error) return sendJson(res, result.status || 400, { error: result.error });
          if (action === 'join') visitorStats.recordEvent('party_join', clientIp);
          return sendJson(res, 200, result || { ok: true });
        }
      }

      // 3. Same-origin audio proxy endpoint for Web Audio API decodeAudioData
      if (req.method === 'GET' && pathname.startsWith('/api/audio/')) {
        const audioLimit = checkRateLimit(clientIp, 'audio', 60);
        if (!audioLimit.allowed) {
          return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(audioLimit.retryAfterSec) });
        }
        const songId = pathname.slice('/api/audio/'.length);
        const song = SONG_BY_ID.get(songId);
        if (!song) {
          return sendJson(res, 404, { error: 'Track not found' });
        }
        const { buffer, contentType } = await fetchAudioBytes(song);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': contentType,
          'Content-Length': buffer.length,
          'Cache-Control': 'public, max-age=600'
        });
        return res.end(buffer);
      }

      // 3b. Private anonymous site stats (localhost / Tailscale ONLY — invisible to public proxy traffic)
      if (req.method === 'GET' && pathname === '/api/stats' && isLocalOrTailscaleRequest(req)) {
        const liveExtra = partyManager.getActiveCounts();
        if (reqUrl.searchParams.get('format') === 'text') {
          const text = visitorStats.formatTextReport(liveExtra);
          const buf = Buffer.from(text, 'utf8');
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Length': buf.length,
            'Cache-Control': 'no-store'
          });
          return res.end(buf);
        }
        return sendJson(res, 200, visitorStats.getSnapshot(liveExtra), { 'Cache-Control': 'no-store' });
      }

      // Reject unknown /api/* routes cleanly instead of falling back to index.html
      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'API route not found' });
      }

      // 4. Static files from public/ (GET & HEAD only, dotfiles blocked, SPA fallback to index.html)
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD' });
        return res.end('Method Not Allowed');
      }

      const segments = pathname.split('/').filter(Boolean);
      if (segments.some((seg) => seg.startsWith('.'))) {
        res.writeHead(403, SECURITY_HEADERS);
        return res.end('Forbidden');
      }

      let safeRelPath = pathname === '/' ? '/index.html' : pathname;
      let filePath = path.normalize(path.join(PUBLIC_DIR, safeRelPath));
      if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
        res.writeHead(403, SECURITY_HEADERS);
        return res.end('Forbidden');
      }

      let stat = await fs.stat(filePath).catch(() => null);
      if (!stat || stat.isDirectory()) {
        filePath = path.join(PUBLIC_DIR, 'index.html');
        stat = await fs.stat(filePath).catch(() => null);
      }

      if (!stat) {
        res.writeHead(404, SECURITY_HEADERS);
        return res.end('Not found');
      }

      const isIndexHtml = filePath === path.join(PUBLIC_DIR, 'index.html');
      if (req.method === 'GET' && isIndexHtml) {
        visitorStats.recordPageVisit(req, clientIp);
      }

      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_TYPES[ext] || 'application/octet-stream';
      let content = await fs.readFile(filePath);
      if (isIndexHtml) {
        content = Buffer.from(buildDynamicOgHtml(content.toString('utf8'), req, reqUrl), 'utf8');
      }
      const isAppCode = ext === '.html' || ext === '.js' || ext === '.mjs' || ext === '.css';
      const cacheHeaders = isAppCode
        ? {
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'CDN-Cache-Control': 'no-store',
            'Cloudflare-CDN-Cache-Control': 'no-store'
          }
        : { 'Cache-Control': 'public, max-age=3600' };
      const extraStatic = safeRelPath === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {};
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': mime,
        'Content-Length': content.length,
        ...cacheHeaders,
        ...extraStatic
      });
      return req.method === 'HEAD' ? res.end() : res.end(content);
    } catch (err) {
      console.error('[Songspot BG Server Error]', err);
      if (!res.headersSent) {
        const status = err?.statusCode === 503 ? 503 : 500;
        sendJson(res, status, { error: status === 503 ? 'Server busy — please retry in a moment' : 'Internal server error' });
      } else {
        res.end();
      }
    }
  });

  // Track upgraded WebSocket sockets so graceful shutdown / app.close() never hangs
  const upgradedSockets = new Set();

  // WebSocket upgrade handler for unbuffered real-time Party Rooms
  server.on('upgrade', (req, socket, head) => {
    try {
      if (!isAllowedWsOrigin(req)) {
        return rejectUpgrade(socket, 403, 'Forbidden');
      }
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const wsMatch = reqUrl.pathname.match(/^\/api\/party\/([A-Za-z0-9]{6})\/ws$/);
      if (!wsMatch) {
        return rejectUpgrade(socket, 404, 'Not Found');
      }
      const clientIp = getClientIp(req);
      const wsLimit = checkRateLimit(clientIp, 'party_ws', 60);
      if (!wsLimit.allowed) {
        return rejectUpgrade(socket, 429, 'Too Many Requests');
      }
      upgradedSockets.add(socket);
      socket.once('close', () => upgradedSockets.delete(socket));
      const roomCode = wsMatch[1];
      const playerId = reqUrl.searchParams.get('playerId') || '';
      const token = reqUrl.searchParams.get('token') || '';
      partyManager.attachWS(roomCode, playerId, token, req, socket, head);
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
    }
  });

  // Slowloris / stalled-connection hardening
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  async function close() {
    try {
      await visitorStats.flush();
    } catch {}
    for (const sock of upgradedSockets) {
      try { sock.destroy(); } catch {}
    }
    upgradedSockets.clear();
    await new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return { server, visitorStats, partyManager, songs: SONGS, close };
}

const isDirectRun = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  const PORT = Number(process.env.PORT) || 3000;
  const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  const app = await createAppServer();

  app.server.listen(PORT, HOST, () => {
    console.log(`🎵 Songspot BG running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT} (${app.songs.length} Bulgarian tracks loaded)`);
  });

  let shuttingDown = false;
  async function gracefulShutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    await app.close();
    process.exit(0);
  }
  process.on('SIGINT', gracefulShutdown);
  process.on('SIGTERM', gracefulShutdown);
}
