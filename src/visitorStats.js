import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Pure anonymous aggregate visitor & gameplay statistics.
 *
 * Privacy guarantees:
 * - ZERO personal data stored anywhere (no IPs, no User-Agents, no cookies,
 *   no referrers, no device fingerprints, no cross-day identifiers).
 * - Daily unique visitor deduplication uses an ephemeral HMAC-SHA256 salt kept
 *   strictly in RAM and wiped automatically at midnight (Europe/Sofia) and on
 *   server restart. Only aggregate integer counters are ever written to disk.
 */

const BOT_UA_RE = /(?:bot|crawl|spider|slurp|curl|wget|python-urllib|python-requests|go-http|node-fetch|undici|axios|headless|phantom|lighthouse|pingdom|uptime|monitor|statuscake|facebookexternalhit|facebot|twitterbot|discordbot|telegrambot|whatsapp|viber|linkedinbot|slackbot|applebot|bingpreview|googleother|bytespider|ahrefs|semrush|mj12bot|dotbot|yandex|baiduspider|duckduckbot|petalbot|barkrowler|gptbot|claudebot|ccbot)/i;

const ACTIVE_WINDOW_MS = 5 * 60 * 1000; // 5-minute live online window
const FLUSH_DEBOUNCE_MS = 15_000;
const MAX_DAILY_TOKENS = 50_000;
const MAX_DAYS_RETAINED = 400;
const MAX_DAILY_BENCH_DAYS = 60;
const VALID_BENCH_GENRES = new Set(['all', 'pop', 'rap', 'trap', 'popfolk', 'rock', 'estrada', 'alt', 'folk']);
const DAILY_STAGE_SECS = [0.1, 0.5, 2, 8, 15];

function emptyDailyBenchBucket() {
  return {
    plays: 0,
    wins: 0,
    stageWins: [0, 0, 0, 0, 0]
  };
}

function summarizeDailyBenchBucket(b) {
  const plays = b?.plays || 0;
  const wins = b?.wins || 0;
  const stageWins = Array.isArray(b?.stageWins) && b.stageWins.length === 5
    ? b.stageWins.map((n) => Math.max(0, Math.floor(Number(n) || 0)))
    : [0, 0, 0, 0, 0];
  let weightedSum = 0;
  let countedWins = 0;
  for (let i = 0; i < 5; i++) {
    weightedSum += stageWins[i] * DAILY_STAGE_SECS[i];
    countedWins += stageWins[i];
  }
  const solvePct = plays > 0 ? Math.round((wins / plays) * 100) : 0;
  const avgWinSec = countedWins > 0 ? Number((weightedSum / countedWins).toFixed(2)) : null;
  return { plays, wins, stageWins, solvePct, avgWinSec };
}

function getSofiaNowParts() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Sofia',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const dateKey = `${map.year}-${map.month}-${map.day}`;
  const hour = Math.max(0, Math.min(23, Number(map.hour) || 0));
  return { dateKey, hour };
}

function emptyDayBucket() {
  return {
    uniqueVisitors: 0,
    pageViews: 0,
    roundsPlayed: 0,
    dailyPlays: 0,
    partyRoomsCreated: 0,
    partyJoins: 0,
    hourlyViews: new Array(24).fill(0)
  };
}

function emptyStore() {
  const nowIso = new Date().toISOString();
  return {
    version: 1,
    timezone: 'Europe/Sofia',
    startedAt: nowIso,
    updatedAt: nowIso,
    totals: {
      uniqueVisitorDays: 0,
      pageViews: 0,
      roundsPlayed: 0,
      dailyPlays: 0,
      partyRoomsCreated: 0,
      partyJoins: 0
    },
    days: {},
    dailyBenchmarks: {}
  };
}

function normalizeStore(raw) {
  const base = emptyStore();
  if (!raw || typeof raw !== 'object') return base;
  if (typeof raw.startedAt === 'string') base.startedAt = raw.startedAt;
  if (typeof raw.updatedAt === 'string') base.updatedAt = raw.updatedAt;
  if (raw.totals && typeof raw.totals === 'object') {
    for (const k of Object.keys(base.totals)) {
      const v = Number(raw.totals[k]);
      if (Number.isFinite(v) && v >= 0) base.totals[k] = Math.floor(v);
    }
  }
  if (raw.days && typeof raw.days === 'object') {
    for (const [dk, dv] of Object.entries(raw.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dk) || !dv || typeof dv !== 'object') continue;
      const b = emptyDayBucket();
      for (const k of ['uniqueVisitors', 'pageViews', 'roundsPlayed', 'dailyPlays', 'partyRoomsCreated', 'partyJoins']) {
        const v = Number(dv[k]);
        if (Number.isFinite(v) && v >= 0) b[k] = Math.floor(v);
      }
      if (Array.isArray(dv.hourlyViews) && dv.hourlyViews.length === 24) {
        b.hourlyViews = dv.hourlyViews.map((x) => {
          const n = Number(x);
          return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
        });
      }
      base.days[dk] = b;
    }
  }
  if (raw.dailyBenchmarks && typeof raw.dailyBenchmarks === 'object') {
    for (const [bk, bv] of Object.entries(raw.dailyBenchmarks)) {
      if (!/^\d{4}-\d{2}-\d{2}:[a-z]+:d[1-5]$/.test(bk) || !bv || typeof bv !== 'object') continue;
      const b = emptyDailyBenchBucket();
      const plays = Number(bv.plays);
      const wins = Number(bv.wins);
      if (Number.isFinite(plays) && plays >= 0) b.plays = Math.floor(plays);
      if (Number.isFinite(wins) && wins >= 0) b.wins = Math.min(b.plays, Math.floor(wins));
      if (Array.isArray(bv.stageWins) && bv.stageWins.length === 5) {
        b.stageWins = bv.stageWins.map((x) => {
          const n = Number(x);
          return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
        });
      }
      base.dailyBenchmarks[bk] = b;
    }
  }
  return base;
}

export function isLocalOrTailscaleRequest(req) {
  // Never allow through Cloudflare Tunnel or any reverse proxy forwarding headers
  if (req.headers['cf-connecting-ip'] || req.headers['cf-ray'] || req.headers['x-forwarded-for']) {
    return false;
  }
  const raw = String(req.socket?.remoteAddress || '').trim();
  if (!raw) return false;
  const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  // Tailscale IPv4 CGNAT range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  const m = ip.match(/^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const second = Number(m[1]);
    if (second >= 64 && second <= 127) return true;
  }
  // Tailscale IPv6 ULA prefix: fd7a:115c:a1e0::/48
  if (ip.toLowerCase().startsWith('fd7a:115c:a1e0:')) return true;
  return false;
}

export async function createVisitorStats({ filePath }) {
  let store = emptyStore();
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    store = normalizeStore(JSON.parse(raw));
  } catch {
    // First run or missing file — start fresh and persist initial file
  }

  // Strictly RAM-only ephemeral state (never written to disk)
  let currentDateKey = getSofiaNowParts().dateKey;
  let dailySalt = crypto.randomBytes(32);
  let seenToday = new Set();
  let seenDailyBenchmarks = new Set();
  const activeRecent = new Map(); // ephemeral token -> lastSeenMs

  let dirty = false;
  let flushTimer = null;
  let flushing = null;

  function pruneOldDailyBenchmarks() {
    const keys = Object.keys(store.dailyBenchmarks || {});
    if (keys.length === 0) return;
    const dates = [...new Set(keys.map((k) => k.slice(0, 10)))].sort();
    if (dates.length <= MAX_DAILY_BENCH_DAYS) return;
    const cutoff = dates[dates.length - MAX_DAILY_BENCH_DAYS];
    for (const k of keys) {
      if (k.slice(0, 10) < cutoff) delete store.dailyBenchmarks[k];
    }
  }

  function ensureDayRollover() {
    const { dateKey, hour } = getSofiaNowParts();
    if (dateKey !== currentDateKey) {
      currentDateKey = dateKey;
      dailySalt = crypto.randomBytes(32);
      seenToday = new Set();
      seenDailyBenchmarks = new Set();
      activeRecent.clear();
      pruneOldDailyBenchmarks();
    }
    if (!store.days[dateKey]) {
      store.days[dateKey] = emptyDayBucket();
      const keys = Object.keys(store.days).sort();
      while (keys.length > MAX_DAYS_RETAINED) {
        const oldest = keys.shift();
        delete store.days[oldest];
      }
    }
    return { dateKey, hour, bucket: store.days[dateKey] };
  }

  function ephemeralToken(clientIp) {
    if (!clientIp || clientIp === 'unknown') return null;
    return crypto
      .createHmac('sha256', dailySalt)
      .update(String(clientIp))
      .digest('hex')
      .slice(0, 16);
  }

  function pruneActive(now = Date.now()) {
    const cutoff = now - ACTIVE_WINDOW_MS;
    for (const [tok, ts] of activeRecent) {
      if (ts < cutoff) activeRecent.delete(tok);
    }
  }

  function markDirty() {
    dirty = true;
    store.updatedAt = new Date().toISOString();
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flush().catch(() => {});
      }, FLUSH_DEBOUNCE_MS);
      flushTimer.unref?.();
    }
  }

  async function flush() {
    if (!dirty) return;
    if (flushing) {
      await flushing;
      if (!dirty) return;
    }
    dirty = false;
    const payload = JSON.stringify(store, null, 2) + '\n';
    const tmpPath = `${filePath}.tmp`;
    flushing = (async () => {
      try {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(tmpPath, payload, 'utf8');
        await fs.rename(tmpPath, filePath);
      } catch (err) {
        dirty = true;
        console.error('[VisitorStats Flush Error]', err.message);
      } finally {
        flushing = null;
      }
    })();
    await flushing;
  }

  function isLikelyHumanRequest(req) {
    const ua = String(req.headers['user-agent'] || '').trim();
    if (!ua || BOT_UA_RE.test(ua)) return false;
    const purpose = String(req.headers['sec-purpose'] || req.headers['purpose'] || '').toLowerCase();
    if (purpose.includes('prefetch') || purpose.includes('preview')) return false;
    return true;
  }

  function touchPresence(clientIp) {
    const tok = ephemeralToken(clientIp);
    if (!tok) return null;
    const now = Date.now();
    if (activeRecent.size > MAX_DAILY_TOKENS) pruneActive(now);
    activeRecent.set(tok, now);
    return tok;
  }

  function recordPageVisit(req, clientIp) {
    if (!isLikelyHumanRequest(req)) return;
    const { hour, bucket } = ensureDayRollover();
    bucket.pageViews += 1;
    bucket.hourlyViews[hour] += 1;
    store.totals.pageViews += 1;

    const tok = touchPresence(clientIp);
    if (tok && !seenToday.has(tok) && seenToday.size < MAX_DAILY_TOKENS) {
      seenToday.add(tok);
      bucket.uniqueVisitors += 1;
      store.totals.uniqueVisitorDays += 1;
    }
    markDirty();
  }

  function recordEvent(kind, clientIp) {
    const { bucket } = ensureDayRollover();
    const tok = touchPresence(clientIp);
    if (tok && !seenToday.has(tok) && seenToday.size < MAX_DAILY_TOKENS) {
      seenToday.add(tok);
      bucket.uniqueVisitors += 1;
      store.totals.uniqueVisitorDays += 1;
    }
    if (kind === 'round') {
      bucket.roundsPlayed += 1;
      store.totals.roundsPlayed += 1;
    } else if (kind === 'daily') {
      bucket.dailyPlays += 1;
      store.totals.dailyPlays += 1;
    } else if (kind === 'party_create') {
      bucket.partyRoomsCreated += 1;
      store.totals.partyRoomsCreated += 1;
    } else if (kind === 'party_join') {
      bucket.partyJoins += 1;
      store.totals.partyJoins += 1;
    } else {
      return;
    }
    markDirty();
  }

  function recordDailyBenchmark({ dateKey, genre = 'all', difficulty = 1, won = false, stageIdx = 0, clientIp = '' }) {
    const { dateKey: todayKey } = ensureDayRollover();
    const safeGenre = VALID_BENCH_GENRES.has(genre) ? genre : 'all';
    const safeDiff = Math.min(5, Math.max(1, Math.round(Number(difficulty) || 1)));
    const safeStage = Math.min(4, Math.max(0, Math.round(Number(stageIdx) || 0)));
    const safeDate = typeof dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateKey) ? dateKey : todayKey;
    const benchKey = `${safeDate}:${safeGenre}:d${safeDiff}`;

    // Only accept writes for today's Sofia date (prevents tampering with past/future benchmarks)
    if (safeDate !== todayKey) {
      return { recorded: false, benchmark: summarizeDailyBenchBucket(store.dailyBenchmarks[benchKey]) };
    }

    const tok = touchPresence(clientIp);
    const dedupKey = tok ? `${tok}:${benchKey}` : null;
    if (dedupKey && seenDailyBenchmarks.has(dedupKey)) {
      return { recorded: false, duplicate: true, benchmark: summarizeDailyBenchBucket(store.dailyBenchmarks[benchKey]) };
    }

    if (!store.dailyBenchmarks[benchKey]) {
      store.dailyBenchmarks[benchKey] = emptyDailyBenchBucket();
    }
    const b = store.dailyBenchmarks[benchKey];
    b.plays += 1;
    if (won) {
      b.wins += 1;
      b.stageWins[safeStage] = (b.stageWins[safeStage] || 0) + 1;
    }
    if (dedupKey && seenDailyBenchmarks.size < MAX_DAILY_TOKENS * 5) {
      seenDailyBenchmarks.add(dedupKey);
    }
    markDirty();
    return { recorded: true, benchmark: summarizeDailyBenchBucket(b) };
  }

  function getDailyBenchmark({ dateKey, genre = 'all', difficulty = 1 }) {
    const { dateKey: todayKey } = ensureDayRollover();
    const safeDate = typeof dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateKey) ? dateKey : todayKey;
    const safeGenre = VALID_BENCH_GENRES.has(genre) ? genre : 'all';
    const safeDiff = Math.min(5, Math.max(1, Math.round(Number(difficulty) || 1)));
    const benchKey = `${safeDate}:${safeGenre}:d${safeDiff}`;
    return summarizeDailyBenchBucket(store.dailyBenchmarks[benchKey]);
  }

  function getDailyPackBenchmarks({ dateKey, genre = 'all' }) {
    const out = {};
    for (let d = 1; d <= 5; d++) {
      out[d] = getDailyBenchmark({ dateKey, genre, difficulty: d });
    }
    return out;
  }

  function sumLastNDays(n) {
    const keys = Object.keys(store.days).sort().slice(-n);
    const out = {
      daysCounted: keys.length,
      uniqueVisitorDays: 0,
      pageViews: 0,
      roundsPlayed: 0,
      dailyPlays: 0,
      partyRoomsCreated: 0,
      partyJoins: 0
    };
    for (const k of keys) {
      const d = store.days[k];
      out.uniqueVisitorDays += d.uniqueVisitors;
      out.pageViews += d.pageViews;
      out.roundsPlayed += d.roundsPlayed;
      out.dailyPlays += d.dailyPlays;
      out.partyRoomsCreated += d.partyRoomsCreated;
      out.partyJoins += d.partyJoins;
    }
    return out;
  }

  function getSnapshot(liveExtra = {}) {
    const { dateKey, bucket } = ensureDayRollover();
    pruneActive();
    const recentKeys = Object.keys(store.days).sort().slice(-14).reverse();
    return {
      privacy: 'anonymous-aggregates-only',
      timezone: store.timezone,
      startedAt: store.startedAt,
      updatedAt: store.updatedAt,
      live: {
        activeNow: activeRecent.size,
        activeWindowMinutes: ACTIVE_WINDOW_MS / 60_000,
        ...liveExtra
      },
      today: {
        date: dateKey,
        ...bucket
      },
      last7Days: sumLastNDays(7),
      last30Days: sumLastNDays(30),
      totals: { ...store.totals },
      recentDays: recentKeys.map((date) => ({
        date,
        uniqueVisitors: store.days[date].uniqueVisitors,
        pageViews: store.days[date].pageViews,
        roundsPlayed: store.days[date].roundsPlayed,
        dailyPlays: store.days[date].dailyPlays,
        partyRoomsCreated: store.days[date].partyRoomsCreated,
        partyJoins: store.days[date].partyJoins
      }))
    };
  }

  function formatTextReport(liveExtra = {}) {
    const s = getSnapshot(liveExtra);
    const lines = [
      '=== Songspot BG — Anonymous Site Statistics ===',
      `Timezone: ${s.timezone} | Tracking since: ${s.startedAt.slice(0, 10)}`,
      '',
      `LIVE NOW (last ${s.live.activeWindowMinutes}m): ${s.live.activeNow} active visitor(s)` +
        (typeof s.live.activePartyRooms === 'number'
          ? ` | ${s.live.activePartyRooms} active party room(s) (${s.live.activePartyPlayers || 0} players)`
          : ''),
      '',
      `TODAY (${s.today.date}):`,
      `  Unique visitors : ${s.today.uniqueVisitors}`,
      `  Page views      : ${s.today.pageViews}`,
      `  Solo rounds     : ${s.today.roundsPlayed}`,
      `  Daily plays     : ${s.today.dailyPlays}`,
      `  Party rooms     : ${s.today.partyRoomsCreated} created / ${s.today.partyJoins} joins`,
      '',
      `LAST 7 DAYS (${s.last7Days.daysCounted}d): ${s.last7Days.uniqueVisitorDays} unique visitor-days | ${s.last7Days.pageViews} views | ${s.last7Days.roundsPlayed} rounds | ${s.last7Days.dailyPlays} daily | ${s.last7Days.partyRoomsCreated} party rooms`,
      `ALL-TIME TOTALS : ${s.totals.uniqueVisitorDays} unique visitor-days | ${s.totals.pageViews} views | ${s.totals.roundsPlayed} rounds | ${s.totals.dailyPlays} daily | ${s.totals.partyRoomsCreated} party rooms`,
      '',
      'RECENT DAYS:',
      '  Date        | Uniques | Views | Rounds | Daily | Party'
    ];
    for (const d of s.recentDays) {
      lines.push(
        `  ${d.date}  | ${String(d.uniqueVisitors).padStart(7)} | ${String(d.pageViews).padStart(5)} | ${String(d.roundsPlayed).padStart(6)} | ${String(d.dailyPlays).padStart(5)} | ${d.partyRoomsCreated}r/${d.partyJoins}j`
      );
    }
    return lines.join('\n') + '\n';
  }

  // Persist initial file on first boot so data/stats.json always exists
  try {
    await fs.access(filePath);
  } catch {
    dirty = true;
    await flush();
  }

  return {
    recordPageVisit,
    recordEvent,
    recordDailyBenchmark,
    getDailyBenchmark,
    getDailyPackBenchmarks,
    getSnapshot,
    formatTextReport,
    flush
  };
}
