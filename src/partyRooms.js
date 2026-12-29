import crypto from 'node:crypto';
import { acceptWebSocket, rejectUpgrade } from './wsLite.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const STAGE_SECS = [0.1, 0.5, 2, 8, 15];
const STAGE_MAX_GUESSES = [2, 3, 3, 3, 3];
const STAGE_BASE_POINTS = [1000, 800, 600, 400, 200];
const ARTIST_POINTS_BY_STAGE = [200, 160, 120, 80, 50];
const YEAR_BONUS_POINTS = { exact: 200, off1: 120, off2: 60 };
const LOADING_BARRIER_MAX_MS = 4_000;
const PLAY_LEAD_IN_MS = 450;
const REVEAL_DURATION_MS = 9_000;
const FINISH_LOBBY_COOLDOWN_MS = 7_000;
const DISCONNECT_GRACE_MS = 4_000;
const HOST_DISCONNECT_TRANSFER_MS = 20_000;
const AFK_ROUNDS_THRESHOLD = 2;
const MAX_ROOMS = 150;
const MAX_PLAYERS_PER_ROOM = 16;
const MAX_SOCKETS_PER_PLAYER = 2;
const WS_MSG_RATE_MAX = 25;
const WS_MSG_RATE_WINDOW_MS = 10_000;
const ROOM_IDLE_TTL_MS = 30 * 60 * 1000;
const ROOM_STALE_OPEN_TTL_MS = 2 * 60 * 60 * 1000;
const ROOM_EVICT_IDLE_MS = 5 * 60 * 1000;

const VALID_GENRES = new Set(['all', 'pop', 'rap', 'trap', 'popfolk', 'rock', 'estrada', 'alt', 'folk']);
const EXCLUDABLE_GENRES = new Set(['pop', 'rap', 'trap', 'popfolk', 'rock', 'estrada', 'alt', 'folk']);
const VALID_ERAS = new Set(['any', 'classic', '2000s', '2010s', '2020s', 'custom']);
const VALID_STAGE_TIMERS = new Set([15, 25, 35]);
const VALID_CLASSIC_ROUNDS = new Set([5, 10, 15, 20]);
const VALID_GAUNTLET_SETS = new Set([1, 2]);

function getStageMaxGuesses(stageIdx) {
  const idx = Math.max(0, Math.min(STAGE_MAX_GUESSES.length - 1, Number(stageIdx) || 0));
  return STAGE_MAX_GUESSES[idx];
}

function getYearBonusDurationMs(room) {
  return (room?.settings?.stageDurationSec || 25) * 1000;
}

function isPlayerOutOfGuesses(p, stageIdx) {
  return p.stageGuessesStage === stageIdx && (p.stageGuessesUsed || 0) >= getStageMaxGuesses(stageIdx);
}

function parseOptionalYear(val, minYear, maxYear) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.min(maxYear, Math.max(minYear, Math.round(n)));
}

function eraPresetToYearRange(era, minYear, maxYear) {
  if (era === 'classic') return { yearFrom: minYear, yearTo: Math.min(1999, maxYear) };
  if (era === '2000s') return { yearFrom: Math.max(minYear, 2000), yearTo: Math.min(2009, maxYear) };
  if (era === '2010s') return { yearFrom: Math.max(minYear, 2010), yearTo: Math.min(2019, maxYear) };
  if (era === '2020s') return { yearFrom: Math.max(minYear, 2020), yearTo: maxYear };
  return { yearFrom: null, yearTo: null };
}

function deriveEraFromYearRange(yearFrom, yearTo, minYear, maxYear) {
  if (yearFrom === null || yearTo === null) return 'any';
  if (yearFrom <= minYear && yearTo >= maxYear) return 'any';
  if (yearFrom <= minYear && yearTo === 1999) return 'classic';
  if (yearFrom === 2000 && yearTo === 2009) return '2000s';
  if (yearFrom === 2010 && yearTo === 2019) return '2010s';
  if (yearFrom === 2020 && yearTo >= maxYear) return '2020s';
  return 'custom';
}

function generateCode(rooms) {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) {
      code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function sanitizeName(raw) {
  const clean = String(raw || '')
    .replace(/[\x00-\x1f\x7f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20);
  return clean || `Player ${Math.floor(100 + Math.random() * 900)}`;
}

function sanitizeSettings(raw = {}, prev = {}, minYear = 1955, maxYear = 2026) {
  const mode = raw.mode === 'gauntlet'
    ? 'gauntlet'
    : (raw.mode === 'classic' ? 'classic' : (prev.mode === 'gauntlet' ? 'gauntlet' : 'classic'));
  const genre = typeof raw.genre === 'string' && VALID_GENRES.has(raw.genre)
    ? raw.genre
    : (prev.genre || 'all');

  let yearFrom = null;
  let yearTo = null;
  const hasExplicitYears = Object.prototype.hasOwnProperty.call(raw, 'yearFrom') || Object.prototype.hasOwnProperty.call(raw, 'yearTo');
  if (hasExplicitYears) {
    if (raw.yearFrom === null && raw.yearTo === null) {
      yearFrom = null;
      yearTo = null;
    } else {
      let from = parseOptionalYear(raw.yearFrom, minYear, maxYear);
      let to = parseOptionalYear(raw.yearTo, minYear, maxYear);
      if (from !== null || to !== null) {
        if (from === null) from = minYear;
        if (to === null) to = maxYear;
        if (from > to) [from, to] = [to, from];
        if (from <= minYear && to >= maxYear) {
          yearFrom = null;
          yearTo = null;
        } else {
          yearFrom = from;
          yearTo = to;
        }
      }
    }
  } else if (typeof raw.era === 'string' && VALID_ERAS.has(raw.era) && raw.era !== 'custom') {
    const mapped = eraPresetToYearRange(raw.era, minYear, maxYear);
    yearFrom = mapped.yearFrom;
    yearTo = mapped.yearTo;
  } else if (prev.yearFrom != null || prev.yearTo != null) {
    let from = parseOptionalYear(prev.yearFrom, minYear, maxYear);
    let to = parseOptionalYear(prev.yearTo, minYear, maxYear);
    if (from !== null || to !== null) {
      if (from === null) from = minYear;
      if (to === null) to = maxYear;
      if (from > to) [from, to] = [to, from];
      if (!(from <= minYear && to >= maxYear)) {
        yearFrom = from;
        yearTo = to;
      }
    }
  } else if (prev.era && VALID_ERAS.has(prev.era) && prev.era !== 'custom') {
    const mapped = eraPresetToYearRange(prev.era, minYear, maxYear);
    yearFrom = mapped.yearFrom;
    yearTo = mapped.yearTo;
  }
  const era = deriveEraFromYearRange(yearFrom, yearTo, minYear, maxYear);

  const stageDurationSec = VALID_STAGE_TIMERS.has(Number(raw.stageDurationSec))
    ? Number(raw.stageDurationSec)
    : (VALID_STAGE_TIMERS.has(Number(prev.stageDurationSec)) ? Number(prev.stageDurationSec) : 25);
  const difficulty = raw.difficulty != null
    ? Math.min(5, Math.max(1, Math.round(Number(raw.difficulty) || 1)))
    : (prev.difficulty || 1);
  const gauntletSets = VALID_GAUNTLET_SETS.has(Number(raw.gauntletSets))
    ? Number(raw.gauntletSets)
    : (VALID_GAUNTLET_SETS.has(Number(prev.gauntletSets)) ? Number(prev.gauntletSets) : 1);
  const rawClassicRounds = Number(raw.classicRounds ?? (mode === 'classic' ? raw.totalRounds : undefined));
  const classicRounds = VALID_CLASSIC_ROUNDS.has(rawClassicRounds)
    ? rawClassicRounds
    : (VALID_CLASSIC_ROUNDS.has(Number(prev.classicRounds))
      ? Number(prev.classicRounds)
      : (VALID_CLASSIC_ROUNDS.has(Number(prev.totalRounds)) ? Number(prev.totalRounds) : 5));
  const totalRounds = mode === 'gauntlet' ? gauntletSets * 5 : classicRounds;
  const artists = Array.isArray(raw.artists)
    ? raw.artists.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim().slice(0, 60)).slice(0, 20)
    : (Array.isArray(prev.artists) ? prev.artists : []);
  const easySearch = typeof raw.easySearch === 'boolean'
    ? raw.easySearch
    : (typeof prev.easySearch === 'boolean' ? prev.easySearch : true);
  const bonusYear = typeof raw.bonusYear === 'boolean'
    ? raw.bonusYear
    : (typeof prev.bonusYear === 'boolean' ? prev.bonusYear : true);
  let excludeGenres = Array.isArray(raw.excludeGenres)
    ? [...new Set(raw.excludeGenres.filter((g) => typeof g === 'string' && EXCLUDABLE_GENRES.has(g)))]
    : (Array.isArray(prev.excludeGenres) ? prev.excludeGenres : []);
  if (excludeGenres.length >= EXCLUDABLE_GENRES.size) {
    excludeGenres = excludeGenres.slice(0, EXCLUDABLE_GENRES.size - 1);
  }
  return { mode, genre, era, yearFrom, yearTo, stageDurationSec, difficulty, totalRounds, classicRounds, gauntletSets, artists, easySearch, bonusYear, excludeGenres };
}

function getRoundDifficulty(room, roundIdx = room.roundIndex) {
  if (room?.settings?.mode === 'gauntlet') {
    return (Math.max(0, Number(roundIdx) || 0) % 5) + 1;
  }
  return room?.settings?.difficulty || 1;
}

function normalizeText(s = '') {
  return String(s)
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractArtistsSet(song) {
  const out = new Set();
  if (!song) return out;
  const splitRe = /[,&+/]|\s+(?:и|x|х|feat\.?|ft\.?|and|vs\.?|with)\s+/i;
  for (const field of [song.artist, song.artistLatin, song.apiArtist]) {
    if (!field) continue;
    for (const part of String(field).split(splitRe)) {
      const n = normalizeText(part);
      if (n.length >= 2) out.add(n);
    }
  }
  const featMatches = String(song.title || '').matchAll(/(?:feat\.?|ft\.?)\s+([^)\]]+)/gi);
  for (const m of featMatches) {
    for (const part of m[1].split(splitRe)) {
      const n = normalizeText(part);
      if (n.length >= 2) out.add(n);
    }
  }
  return out;
}

function isPlayerConnected(p) {
  return p.wsClients.size > 0 || p.sseClients.size > 0;
}

function getActivePlayersPool(room) {
  const now = Date.now();
  const nonSpectators = [...room.players.values()].filter((p) => !p.spectating);
  if (nonSpectators.length === 0) return [];
  const connected = nonSpectators.filter(
    (p) => isPlayerConnected(p) || (p.lastDisconnectedAt > 0 && now - p.lastDisconnectedAt < DISCONNECT_GRACE_MS)
  );
  const pool = connected.length > 0 ? connected : nonSpectators;
  const nonAfk = pool.filter((p) => !p.isAfk);
  return nonAfk.length > 0 ? nonAfk : pool;
}

function markPlayerInteraction(player) {
  if (!player) return;
  player.interactedThisRound = true;
  player.afkRounds = 0;
  player.isAfk = false;
}

function emptyMatchStats() {
  return {
    instantGuesses: 0, // guessed at 0.1s
    fastGuesses: 0,    // guessed at <= 0.5s
    firstGuesses: 0,   // first player to solve the round
    bestStreak: 0,     // max consecutive rounds solved
    artistSaves: 0,    // rounds where artistPointsAwarded > 0
    hardPoints: 0,     // points earned on difficulty >= 4 (Expert / Impossible)
    totalSolved: 0,    // total rounds solved
    totalSolveSec: 0,  // sum of guessedAtSec for average speed tie-breaker
    yearExact: 0,      // exact release year guesses
    yearClose: 0,      // within ±2 year guesses (incl. exact)
    yearPoints: 0,     // total bonus year points earned
    yearGuessed: 0     // total bonus year guesses submitted
  };
}

function scoreYearGuess(guessedYear, actualYear) {
  const diff = Math.abs(guessedYear - actualYear);
  if (diff === 0) return { diff, points: YEAR_BONUS_POINTS.exact };
  if (diff === 1) return { diff, points: YEAR_BONUS_POINTS.off1 };
  if (diff === 2) return { diff, points: YEAR_BONUS_POINTS.off2 };
  return { diff, points: 0 };
}

function computeMatchAwards(room) {
  const players = [...room.players.values()];
  if (players.length === 0) return [];
  const totalRounds = room.matchHistory?.length || room.settings?.totalRounds || 0;
  if (totalRounds <= 0) return [];

  const isMulti = players.length >= 2;
  const canSpread = players.length >= 3;
  const sortedByScore = [...players].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const leaderId = sortedByScore[0]?.id || null;
  const hadHardRounds = (room.matchHistory || []).some((h) => (h.difficulty || 1) >= 4);

  const avgSec = (p) => {
    const ms = p.matchStats || emptyMatchStats();
    return ms.totalSolved > 0 ? ms.totalSolveSec / ms.totalSolved : Infinity;
  };

  const awards = [];
  const awardedIds = new Set();

  // 1. Fastest Ears (most 0.1s solves, then first solves, then <=0.5s solves, then fastest avg)
  const minFastSolves = totalRounds >= 3 ? 2 : 1;
  const fastCandidates = players.filter((p) => {
    const ms = p.matchStats || emptyMatchStats();
    if (ms.totalSolved < minFastSolves) return false;
    return isMulti
      ? (ms.instantGuesses > 0 || ms.firstGuesses > 0 || ms.fastGuesses > 0)
      : (ms.instantGuesses > 0 || ms.fastGuesses > 0);
  });
  if (fastCandidates.length > 0) {
    fastCandidates.sort((a, b) => {
      const ma = a.matchStats;
      const mb = b.matchStats;
      if (mb.instantGuesses !== ma.instantGuesses) return mb.instantGuesses - ma.instantGuesses;
      if (isMulti && mb.firstGuesses !== ma.firstGuesses) return mb.firstGuesses - ma.firstGuesses;
      if (mb.fastGuesses !== ma.fastGuesses) return mb.fastGuesses - ma.fastGuesses;
      const diffAvg = avgSec(a) - avgSec(b);
      if (Math.abs(diffAvg) > 0.001) return diffAvg;
      return b.score - a.score;
    });
    const winner = fastCandidates[0];
    const ms = winner.matchStats;
    let metric = 'avg';
    let value = Number(avgSec(winner).toFixed(2));
    if (ms.instantGuesses > 0) {
      metric = 'instant';
      value = ms.instantGuesses;
    } else if (isMulti && ms.firstGuesses > 0) {
      metric = 'first';
      value = ms.firstGuesses;
    }
    awards.push({ id: 'fastest_ears', playerId: winner.id, playerName: winner.name, metric, value });
    awardedIds.add(winner.id);
  }

  // 2. Hot Streak (longest consecutive solve streak)
  const minStreak = totalRounds >= 5 ? 3 : 2;
  const streakCandidates = players.filter((p) => (p.matchStats?.bestStreak || 0) >= minStreak);
  if (streakCandidates.length > 0) {
    streakCandidates.sort((a, b) => {
      const diff = (b.matchStats?.bestStreak || 0) - (a.matchStats?.bestStreak || 0);
      if (diff !== 0) return diff;
      if (canSpread) {
        const sa = awardedIds.has(a.id) ? 1 : 0;
        const sb = awardedIds.has(b.id) ? 1 : 0;
        if (sa !== sb) return sa - sb;
      }
      return b.score - a.score;
    });
    const winner = streakCandidates[0];
    awards.push({
      id: 'hot_streak',
      playerId: winner.id,
      playerName: winner.name,
      metric: 'streak',
      value: winner.matchStats.bestStreak
    });
    awardedIds.add(winner.id);
  }

  // 3. Artist Whisperer (most partial artist hits)
  const artistCandidates = players.filter((p) => (p.matchStats?.artistSaves || 0) >= 2);
  if (artistCandidates.length > 0) {
    artistCandidates.sort((a, b) => {
      const diff = (b.matchStats?.artistSaves || 0) - (a.matchStats?.artistSaves || 0);
      if (diff !== 0) return diff;
      if (canSpread) {
        const sa = awardedIds.has(a.id) ? 1 : 0;
        const sb = awardedIds.has(b.id) ? 1 : 0;
        if (sa !== sb) return sa - sb;
        const la = a.id === leaderId ? 1 : 0;
        const lb = b.id === leaderId ? 1 : 0;
        if (la !== lb) return la - lb;
      }
      return b.score - a.score;
    });
    const winner = artistCandidates[0];
    awards.push({
      id: 'artist_whisperer',
      playerId: winner.id,
      playerName: winner.name,
      metric: 'artist',
      value: winner.matchStats.artistSaves
    });
    awardedIds.add(winner.id);
  }

  // 4. Time Traveler (best release-year accuracy in Bonus Year)
  const yearCandidates = players.filter((p) => {
    const ms = p.matchStats || emptyMatchStats();
    return (ms.yearExact || 0) >= 1 || (ms.yearClose || 0) >= 2 || (ms.yearPoints || 0) >= YEAR_BONUS_POINTS.off1;
  });
  if (yearCandidates.length > 0) {
    yearCandidates.sort((a, b) => {
      const ma = a.matchStats || emptyMatchStats();
      const mb = b.matchStats || emptyMatchStats();
      if ((mb.yearExact || 0) !== (ma.yearExact || 0)) return (mb.yearExact || 0) - (ma.yearExact || 0);
      if ((mb.yearPoints || 0) !== (ma.yearPoints || 0)) return (mb.yearPoints || 0) - (ma.yearPoints || 0);
      if ((mb.yearClose || 0) !== (ma.yearClose || 0)) return (mb.yearClose || 0) - (ma.yearClose || 0);
      if (canSpread) {
        const sa = awardedIds.has(a.id) ? 1 : 0;
        const sb = awardedIds.has(b.id) ? 1 : 0;
        if (sa !== sb) return sa - sb;
      }
      return b.score - a.score;
    });
    const winner = yearCandidates[0];
    const ms = winner.matchStats;
    const useExact = (ms.yearExact || 0) > 0;
    awards.push({
      id: 'time_traveler',
      playerId: winner.id,
      playerName: winner.name,
      metric: useExact ? 'year_exact' : 'year_pts',
      value: useExact ? ms.yearExact : ms.yearPoints
    });
    awardedIds.add(winner.id);
  }

  // 5. Deep Cut MVP (most points earned on Expert / Impossible rounds)
  if (awards.length < 4 && hadHardRounds) {
    const hardCandidates = players.filter((p) => (p.matchStats?.hardPoints || 0) > 0);
    if (hardCandidates.length > 0) {
      hardCandidates.sort((a, b) => {
        const diff = (b.matchStats?.hardPoints || 0) - (a.matchStats?.hardPoints || 0);
        if (diff !== 0) return diff;
        if (canSpread) {
          const sa = awardedIds.has(a.id) ? 1 : 0;
          const sb = awardedIds.has(b.id) ? 1 : 0;
          if (sa !== sb) return sa - sb;
        }
        return b.score - a.score;
      });
      const winner = hardCandidates[0];
      awards.push({
        id: 'deep_cut_mvp',
        playerId: winner.id,
        playerName: winner.name,
        metric: 'hard_pts',
        value: winner.matchStats.hardPoints
      });
      awardedIds.add(winner.id);
    }
  }

  // 5. Sniper (optional fallback if < 4 awards: 100% accuracy over >= 5 rounds)
  if (awards.length < 4 && totalRounds >= 5) {
    const perfectCandidates = players.filter((p) => (p.matchStats?.totalSolved || 0) >= totalRounds);
    if (perfectCandidates.length > 0) {
      perfectCandidates.sort((a, b) => {
        if (canSpread) {
          const sa = awardedIds.has(a.id) ? 1 : 0;
          const sb = awardedIds.has(b.id) ? 1 : 0;
          if (sa !== sb) return sa - sb;
        }
        const diffAvg = avgSec(a) - avgSec(b);
        if (Math.abs(diffAvg) > 0.001) return diffAvg;
        return b.score - a.score;
      });
      const winner = perfectCandidates[0];
      awards.push({
        id: 'sniper',
        playerId: winner.id,
        playerName: winner.name,
        metric: 'perfect',
        value: totalRounds
      });
      awardedIds.add(winner.id);
    }
  }

  return awards.slice(0, 4);
}

export function createPartyManager({ selectPlayableSong, fetchAudioBytes, songById, serializeSongPublic, catalogMinYear = 1955, catalogMaxYear = 2026 }) {
  const rooms = new Map(); // code -> room

  function cleanupRoomTimers(room) {
    if (room.timer) {
      clearTimeout(room.timer);
      room.timer = null;
    }
  }

  function clearHostTransferTimer(room) {
    if (room.hostTransferTimer) {
      clearTimeout(room.hostTransferTimer);
      room.hostTransferTimer = null;
    }
  }

  function destroyRoom(room) {
    cleanupRoomTimers(room);
    clearHostTransferTimer(room);
    rooms.delete(room.code);
    for (const p of room.players.values()) {
      for (const ws of p.wsClients) {
        try { ws.close(1001); } catch {}
      }
      p.wsClients.clear();
      for (const res of p.sseClients) {
        try { res.end(); } catch {}
      }
      p.sseClients.clear();
    }
  }

  // Periodic garbage collection for abandoned or stale rooms
  const gcTimer = setInterval(() => {
    const now = Date.now();
    for (const room of [...rooms.values()]) {
      const hasConnected = [...room.players.values()].some((p) => isPlayerConnected(p));
      const idleMs = now - room.lastActivityAt;
      if ((!hasConnected && idleMs > ROOM_IDLE_TTL_MS) || idleMs > ROOM_STALE_OPEN_TTL_MS) {
        destroyRoom(room);
      }
    }
  }, 60_000);
  gcTimer.unref?.();

  function isBonusYearActiveForRound(room) {
    if (!room?.settings?.bonusYear) return false;
    const y = room.currentSong?.year;
    if (!Number.isInteger(y) || y < 1950) return false;
    if (
      room.settings.yearFrom != null &&
      room.settings.yearTo != null &&
      room.settings.yearFrom === room.settings.yearTo
    ) {
      return false;
    }
    return true;
  }

  function getYearBonusBounds(room) {
    const minSetting = room.settings?.yearFrom != null ? room.settings.yearFrom : catalogMinYear;
    const maxSetting = room.settings?.yearTo != null ? room.settings.yearTo : catalogMaxYear;
    const actual = room.currentSong?.year;
    // Never narrow bounds using actual year (prevents leaking target year); only widen to catalog bounds if relaxed filter picked outside range
    const min = Number.isInteger(actual) && actual < minSetting ? Math.min(catalogMinYear, actual) : minSetting;
    const max = Number.isInteger(actual) && actual > maxSetting ? Math.max(catalogMaxYear, actual) : maxSetting;
    return { min: Math.min(min, max), max: Math.max(min, max) };
  }

  function serializeRoom(room, forPlayerId = null) {
    const activePool = getActivePlayersPool(room);
    const activeIds = new Set(activePool.map((p) => p.id));
    let readyCount = 0;
    let skipCount = 0;
    let guessedCount = 0;
    let yearWinnersCount = 0;
    let yearResolvedCount = 0;

    const stageMaxGuesses = getStageMaxGuesses(room.stageIdx);
    const bonusYearActive = room.status !== 'lobby' && isBonusYearActiveForRound(room);
    const yearBonusBounds = bonusYearActive ? getYearBonusBounds(room) : null;
    const isFinalizedReveal = room.status === 'reveal' || room.status === 'finished';

    for (const p of activePool) {
      if (p.readyForRound === room.roundIndex) readyCount += 1;
      if (p.guessedCorrectly) {
        guessedCount += 1;
        if (bonusYearActive) {
          yearWinnersCount += 1;
          if (p.yearResolved) yearResolvedCount += 1;
        }
      }
      if (room.status === 'playing' && (p.guessedCorrectly || p.skippedStage === room.stageIdx || isPlayerOutOfGuesses(p, room.stageIdx))) {
        skipCount += 1;
      }
    }

    const forPlayer = forPlayerId ? room.players.get(forPlayerId) : null;

    const players = [...room.players.values()]
      .map((p) => {
        const usedInStage = room.status === 'playing' && p.stageGuessesStage === room.stageIdx
          ? (p.stageGuessesUsed || 0)
          : 0;
        const outOfGuesses = room.status === 'playing' && !p.guessedCorrectly && usedInStage >= stageMaxGuesses;
        const canExposeYearGuess = isFinalizedReveal || (p.id === forPlayerId && p.yearResolved);
        return {
          id: p.id,
          name: p.name,
          score: p.score,
          seriesWins: p.seriesWins || 0,
          roundPoints: p.roundPoints,
          songRoundPoints: p.songRoundPoints || 0,
          streak: p.streak || 0,
          streakBonus: p.streakBonus || 0,
          guessed: p.guessedCorrectly,
          guessedAtSec: p.guessedAtSec,
          rightArtist: p.rightArtist,
          artistPoints: p.artistPointsAwarded || 0,
          yearResolved: Boolean(p.yearResolved),
          yearSkipped: Boolean(p.yearSkipped),
          yearPoints: p.yearPoints || 0,
          yearGuess: canExposeYearGuess ? p.yearGuess : null,
          yearDiff: canExposeYearGuess ? p.yearDiff : null,
          ready: p.readyForRound === room.roundIndex,
          skippedStage: p.skippedStage === room.stageIdx && room.status === 'playing',
          stageGuessesUsed: usedInStage,
          stageGuessesMax: stageMaxGuesses,
          guessesRemaining: Math.max(0, stageMaxGuesses - usedInStage),
          outOfGuesses,
          spectating: Boolean(p.spectating),
          isAfk: Boolean(p.isAfk),
          afkRounds: p.afkRounds || 0,
          isHost: p.id === room.hostId,
          connected: isPlayerConnected(p),
          inActivePool: activeIds.has(p.id)
        };
      })
      .sort((a, b) => {
        const sa = a.spectating ? 1 : 0;
        const sb = b.spectating ? 1 : 0;
        if (sa !== sb) return sa - sb;
        if (b.score !== a.score) return b.score - a.score;
        if ((b.seriesWins || 0) !== (a.seriesWins || 0)) return (b.seriesWins || 0) - (a.seriesWins || 0);
        return a.name.localeCompare(b.name);
      });

    let revealSong = null;
    if (room.currentSong) {
      if (isFinalizedReveal) {
        revealSong = serializeSongPublic(room.currentSong);
      } else if (room.status === 'year_bonus') {
        // Mask release year & era on the wire until reveal so players cannot inspect DevTools to cheat
        revealSong = { ...serializeSongPublic(room.currentSong), year: null, era: null };
      }
    }

    return {
      code: room.code,
      version: room.version,
      status: room.status, // 'lobby' | 'loading' | 'playing' | 'year_bonus' | 'reveal' | 'finished'
      hostId: room.hostId,
      youId: forPlayerId,
      settings: room.settings,
      catalogMinYear,
      catalogMaxYear,
      roundIndex: room.roundIndex,
      roundDifficulty: getRoundDifficulty(room, room.roundIndex),
      totalRounds: room.settings.totalRounds,
      stageIdx: room.stageIdx,
      stageSec: STAGE_SECS[Math.min(room.stageIdx, STAGE_SECS.length - 1)],
      stageSecs: STAGE_SECS,
      stageMaxGuesses,
      stageMaxGuessesByStage: STAGE_MAX_GUESSES,
      bonusYearActive,
      yearBonusBounds,
      yearBonusEndsAt: room.yearBonusEndsAt || 0,
      yearBonusDurationMs: getYearBonusDurationMs(room),
      yearBonusPoints: YEAR_BONUS_POINTS,
      yearWinnersCount,
      yearResolvedCount,
      myYearActual: bonusYearActive && forPlayer?.yearResolved && room.currentSong ? room.currentSong.year : null,
      loadDeadlineAt: room.loadDeadlineAt,
      stagePlayAt: room.stagePlayAt,
      stageStartedAt: room.stageStartedAt,
      stageEndsAt: room.stageEndsAt,
      revealEndsAt: room.revealEndsAt,
      lobbyUnlockAt: room.lobbyUnlockAt || 0,
      lobbyCooldownMs: FINISH_LOBBY_COOLDOWN_MS,
      readyCount,
      skipCount,
      guessedCount,
      activeCount: activePool.length,
      serverNow: Date.now(),
      clipSeed: typeof room.clipSeed === 'number' ? room.clipSeed : 0,
      matchNumber: room.matchNumber || 0,
      seriesMatchesPlayed: room.seriesMatchesPlayed || 0,
      audioUrl: room.currentSong && room.status !== 'lobby'
        ? `/api/party/${encodeURIComponent(room.code)}/audio?r=${room.roundIndex}&t=${encodeURIComponent(room.roundToken)}`
        : null,
      revealSong,
      matchHistory: room.status === 'finished' ? (room.matchHistory || []) : [],
      matchAwards: room.status === 'finished' ? (room.matchAwards || []) : [],
      players
    };
  }

  function broadcast(room, eventName = 'state') {
    room.version += 1;
    room.lastActivityAt = Date.now();
    for (const player of room.players.values()) {
      const state = serializeRoom(room, player.id);

      // Push instantaneously over WebSockets (unbuffered over Cloudflare Tunnel)
      if (player.wsClients.size > 0) {
        const wsPayload = JSON.stringify({ type: eventName, state });
        for (const ws of player.wsClients) {
          if (!ws.sendText(wsPayload)) {
            player.wsClients.delete(ws);
          }
        }
      }

      // Legacy SSE clients (kept for fallback compatibility)
      if (player.sseClients.size > 0) {
        const ssePayload = `event: ${eventName}\ndata: ${JSON.stringify(state)}\n\n`;
        for (const res of player.sseClients) {
          try {
            res.write(ssePayload);
          } catch {
            player.sseClients.delete(res);
          }
        }
      }
    }
  }

  function pickNextHost(room, excludeId = null) {
    const candidates = [...room.players.values()].filter((p) => p.id !== excludeId);
    const connectedActive = candidates.find((p) => isPlayerConnected(p) && !p.spectating);
    const connectedAny = candidates.find((p) => isPlayerConnected(p));
    const fallback = candidates[0];
    room.hostId = (connectedActive || connectedAny || fallback)?.id || null;
  }

  function scheduleHostDisconnectTransfer(room, disconnectedHostId) {
    if (!room || room.hostId !== disconnectedHostId) return;
    clearHostTransferTimer(room);
    room.hostTransferTimer = setTimeout(() => {
      room.hostTransferTimer = null;
      if (!rooms.has(room.code) || room.hostId !== disconnectedHostId) return;
      const hostPlayer = room.players.get(disconnectedHostId);
      if (hostPlayer && isPlayerConnected(hostPlayer)) return;
      const hasOtherConnected = [...room.players.values()].some(
        (p) => p.id !== disconnectedHostId && isPlayerConnected(p)
      );
      if (!hasOtherConnected) return;
      pickNextHost(room, disconnectedHostId);
      broadcast(room);
    }, HOST_DISCONNECT_TRANSFER_MS);
  }

  function makePlayer(name) {
    return {
      id: crypto.randomBytes(8).toString('hex'),
      token: crypto.randomBytes(16).toString('hex'),
      name: sanitizeName(name),
      score: 0,
      seriesWins: 0,
      roundPoints: 0,
      songRoundPoints: 0,
      streak: 0,
      streakBonus: 0,
      guessedCorrectly: false,
      guessedAtSec: null,
      rightArtist: false,
      artistPointsAwarded: 0,
      yearGuess: null,
      yearDiff: null,
      yearPoints: 0,
      yearResolved: false,
      yearSkipped: false,
      readyForRound: -1,
      skippedStage: -1,
      stageGuessesUsed: 0,
      stageGuessesStage: -1,
      spectating: false,
      afkRounds: 0,
      isAfk: false,
      interactedThisRound: false,
      wrongIds: new Set(),
      matchStats: emptyMatchStats(),
      lastDisconnectedAt: 0,
      wsClients: new Set(),
      sseClients: new Set()
    };
  }

  function createRoom({ name, settings }) {
    if (rooms.size >= MAX_ROOMS) {
      const now = Date.now();
      let candidate = null;
      // 1. Prefer evicting the oldest room with zero connected players
      for (const r of rooms.values()) {
        const hasConnected = [...r.players.values()].some((p) => isPlayerConnected(p));
        if (!hasConnected && (!candidate || r.lastActivityAt < candidate.lastActivityAt)) {
          candidate = r;
        }
      }
      // 2. Otherwise allow evicting an idle lobby/finished room (>5 min inactive), never an active match!
      if (!candidate) {
        for (const r of rooms.values()) {
          const isIdleNonMatch = (r.status === 'lobby' || r.status === 'finished') && (now - r.lastActivityAt > ROOM_EVICT_IDLE_MS);
          if (isIdleNonMatch && (!candidate || r.lastActivityAt < candidate.lastActivityAt)) {
            candidate = r;
          }
        }
      }
      if (!candidate) {
        return { error: 'Server is busy — too many active Party rooms right now. Try again shortly.', status: 503 };
      }
      destroyRoom(candidate);
    }

    const code = generateCode(rooms);
    const player = makePlayer(name);

    const room = {
      code,
      version: 1,
      status: 'lobby',
      hostId: player.id,
      settings: sanitizeSettings(settings, {}, catalogMinYear, catalogMaxYear),
      roundIndex: 0,
      stageIdx: 0,
      loadDeadlineAt: 0,
      stagePlayAt: 0,
      stageStartedAt: 0,
      stageEndsAt: 0,
      yearBonusEndsAt: 0,
      revealEndsAt: 0,
      lobbyUnlockAt: 0,
      currentSong: null,
      roundToken: '',
      clipSeed: 0,
      matchNumber: 0,
      lastSeriesAwardedMatch: 0,
      seriesMatchesPlayed: 0,
      playedIds: [],
      matchHistory: [],
      matchAwards: [],
      lastRecordedRound: -1,
      firstCorrectPlayerId: null,
      timer: null,
      hostTransferTimer: null,
      lastActivityAt: Date.now(),
      players: new Map([[player.id, player]])
    };

    rooms.set(code, room);
    return { code, playerId: player.id, token: player.token, state: serializeRoom(room, player.id) };
  }

  function joinRoom(rawCode, { name }) {
    const code = String(rawCode || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return { error: 'Room not found', status: 404 };
    if (room.players.size >= MAX_PLAYERS_PER_ROOM) {
      return { error: 'Room is full (max 16 players)', status: 409 };
    }

    const player = makePlayer(name);
    room.players.set(player.id, player);
    if (!room.hostId) room.hostId = player.id;
    broadcast(room);
    return { code, playerId: player.id, token: player.token, state: serializeRoom(room, player.id) };
  }

  function authenticate(rawCode, playerId, token) {
    const code = String(rawCode || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return { error: 'Room not found', status: 404 };
    const player = room.players.get(String(playerId || ''));
    if (!player || player.token !== token) return { error: 'Invalid player session', status: 401 };
    room.lastActivityAt = Date.now();
    return { room, player };
  }

  function handlePlayerReady(room, player, roundIndex) {
    if (room.status !== 'loading') return;
    if (Number(roundIndex) !== room.roundIndex) return;
    if (player.readyForRound === room.roundIndex) return;
    player.readyForRound = room.roundIndex;

    const pool = getActivePlayersPool(room);
    const allReady = pool.length > 0 && pool.every((p) => p.readyForRound === room.roundIndex);
    if (allReady) {
      scheduleStage(room, 0, PLAY_LEAD_IN_MS);
    } else {
      broadcast(room);
    }
  }

  function attachWS(rawCode, playerId, token, req, socket, head) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) {
      rejectUpgrade(socket, auth.status || 401, auth.error);
      return false;
    }
    const { room, player } = auth;

    let wsMsgWindowStart = Date.now();
    let wsMsgCount = 0;

    const client = acceptWebSocket(req, socket, head, {
      onMessage(rawText, ws) {
        const now = Date.now();
        if (now - wsMsgWindowStart >= WS_MSG_RATE_WINDOW_MS) {
          wsMsgWindowStart = now;
          wsMsgCount = 0;
        }
        wsMsgCount += 1;
        if (wsMsgCount > WS_MSG_RATE_MAX) {
          ws.close(1008);
          return;
        }

        let msg;
        try {
          msg = JSON.parse(rawText);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        room.lastActivityAt = now;

        if (msg.type === 'ping') {
          ws.sendJson({ type: 'pong', cNow: Number(msg.cNow) || 0, sNow: Date.now() });
          return;
        }
        if (msg.type === 'ready') {
          handlePlayerReady(room, player, msg.roundIndex);
        }
      },
      onClose(ws) {
        player.wsClients.delete(ws);
        if (!isPlayerConnected(player)) {
          player.lastDisconnectedAt = Date.now();
          if (room.hostId === player.id) {
            scheduleHostDisconnectTransfer(room, player.id);
          }
        }
        if (rooms.has(room.code)) {
          broadcast(room);
          // Re-check loading barrier / stage skip after disconnect grace period
          setTimeout(() => {
            if (!rooms.has(room.code)) return;
            if (room.status === 'loading') {
              const pool = getActivePlayersPool(room);
              if (pool.length > 0 && pool.every((p) => p.readyForRound === room.roundIndex)) {
                scheduleStage(room, 0, PLAY_LEAD_IN_MS);
              }
            } else if (room.status === 'playing') {
              maybeAdvanceEarly(room);
            } else if (room.status === 'year_bonus') {
              maybeAdvanceYearBonus(room);
            }
          }, DISCONNECT_GRACE_MS + 100);
        }
      }
    });

    if (!client) return false;
    while (player.wsClients.size >= MAX_SOCKETS_PER_PLAYER) {
      const oldestWs = player.wsClients.values().next().value;
      player.wsClients.delete(oldestWs);
      try { oldestWs.close(1000); } catch {}
    }
    player.wsClients.add(client);
    player.lastDisconnectedAt = 0;
    if (room.hostId === player.id) clearHostTransferTimer(room);

    // Immediately send authoritative snapshot + broadcast connection presence
    client.sendJson({ type: 'state', state: serializeRoom(room, player.id) });
    broadcast(room);
    return true;
  }

  function attachSSE(rawCode, playerId, token, req, res) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;

    req.setTimeout?.(0);
    res.setTimeout?.(0);
    req.socket?.setTimeout?.(0);
    req.socket?.setKeepAlive?.(true, 15_000);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff'
    });
    res.flushHeaders?.();

    while (player.sseClients.size >= MAX_SOCKETS_PER_PLAYER) {
      const oldestRes = player.sseClients.values().next().value;
      player.sseClients.delete(oldestRes);
      try { oldestRes.end(); } catch {}
    }
    player.sseClients.add(res);
    player.lastDisconnectedAt = 0;
    if (room.hostId === player.id) clearHostTransferTimer(room);
    res.write(`: connected\n\nevent: state\ndata: ${JSON.stringify(serializeRoom(room, player.id))}\n\n`);
    broadcast(room);

    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(ping);
      }
    }, 15_000);
    ping.unref?.();

    const onClose = () => {
      clearInterval(ping);
      player.sseClients.delete(res);
      if (!isPlayerConnected(player)) {
        player.lastDisconnectedAt = Date.now();
        if (room.hostId === player.id) {
          scheduleHostDisconnectTransfer(room, player.id);
        }
      }
      if (rooms.has(room.code)) {
        broadcast(room);
      }
    };
    req.on('close', onClose);
    res.on('close', onClose);
    return { ok: true };
  }

  function markReady(rawCode, playerId, token, roundIndex) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    handlePlayerReady(room, player, roundIndex);
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  function getRoomState(rawCode, playerId, token) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  function updateSettings(rawCode, playerId, token, nextSettings) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    if (room.hostId !== player.id) return { error: 'Only the host can change settings', status: 403 };
    if (room.status !== 'lobby' && room.status !== 'finished') {
      return { error: 'Settings can only be changed in lobby', status: 409 };
    }
    room.settings = sanitizeSettings(nextSettings, room.settings, catalogMinYear, catalogMaxYear);
    broadcast(room);
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  async function beginRound(room, roundIdx) {
    cleanupRoomTimers(room);
    const roundDiff = getRoundDifficulty(room, roundIdx);
    const pick = await selectPlayableSong({
      genre: room.settings.genre,
      era: room.settings.era || 'any',
      yearFrom: room.settings.yearFrom ?? null,
      yearTo: room.settings.yearTo ?? null,
      difficulty: roundDiff,
      artists: room.settings.artists,
      excludeGenres: room.settings.excludeGenres || [],
      excludeIds: room.playedIds
    });
    if (!pick?.song) {
      room.status = 'lobby';
      broadcast(room);
      return { error: 'No matching tracks found for room settings', status: 404 };
    }

    // Preload audio into server RAM (capped at 2.5s so match start always feels snappy)
    try {
      await Promise.race([
        fetchAudioBytes(pick.song),
        new Promise((resolve) => setTimeout(resolve, 2500))
      ]);
    } catch {
      // Allow /api/party/:code/audio to finish fetching via shared inFlightAudio
    }

    const now = Date.now();
    room.status = 'loading';
    room.roundIndex = roundIdx;
    room.stageIdx = 0;
    room.currentSong = pick.song;
    room.roundToken = crypto.randomBytes(6).toString('hex');
    room.clipSeed = crypto.randomBytes(4).readUInt32BE(0) / 0x100000000;
    room.playedIds.push(pick.song.id);
    if (room.playedIds.length > 120) room.playedIds.shift();
    room.firstCorrectPlayerId = null;
    room.loadDeadlineAt = now + LOADING_BARRIER_MAX_MS;
    room.stagePlayAt = 0;
    room.stageStartedAt = 0;
    room.stageEndsAt = 0;
    room.yearBonusEndsAt = 0;
    room.revealEndsAt = 0;
    room.lobbyUnlockAt = 0;

    for (const p of room.players.values()) {
      p.roundPoints = 0;
      p.songRoundPoints = 0;
      p.streakBonus = 0;
      p.guessedCorrectly = false;
      p.guessedAtSec = null;
      p.rightArtist = false;
      p.artistPointsAwarded = 0;
      p.yearGuess = null;
      p.yearDiff = null;
      p.yearPoints = 0;
      p.yearResolved = false;
      p.yearSkipped = false;
      p.readyForRound = -1;
      p.skippedStage = -1;
      p.stageGuessesUsed = 0;
      p.stageGuessesStage = 0;
      p.interactedThisRound = false;
      p.wrongIds.clear();
    }

    broadcast(room);

    // Safety cap: start round even if a slow/offline client hasn't reported ready
    room.timer = setTimeout(() => {
      if (!rooms.has(room.code) || room.status !== 'loading' || room.roundIndex !== roundIdx) return;
      scheduleStage(room, 0, PLAY_LEAD_IN_MS);
    }, LOADING_BARRIER_MAX_MS);

    return { ok: true };
  }

  function scheduleStage(room, stageIdx, leadInMs = 300) {
    cleanupRoomTimers(room);
    room.status = 'playing';
    room.stageIdx = stageIdx;
    for (const p of room.players.values()) {
      p.stageGuessesUsed = 0;
      p.stageGuessesStage = stageIdx;
    }
    const now = Date.now();
    const playAt = now + Math.max(0, leadInMs);
    const dur = (room.settings?.stageDurationSec || 25) * 1000;
    room.loadDeadlineAt = 0;
    room.stagePlayAt = playAt;
    room.stageStartedAt = playAt;
    room.stageEndsAt = playAt + dur;
    room.yearBonusEndsAt = 0;
    room.revealEndsAt = 0;
    broadcast(room);

    room.timer = setTimeout(() => {
      if (!rooms.has(room.code) || room.status !== 'playing') return;
      if (room.stageIdx < STAGE_SECS.length - 1) {
        scheduleStage(room, room.stageIdx + 1, 300);
      } else {
        finishPlayingPhase(room);
      }
    }, leadInMs + dur);
  }

  function finishPlayingPhase(room) {
    if (isBonusYearActiveForRound(room)) {
      const pool = getActivePlayersPool(room);
      const hasPendingWinner = pool.some((p) => p.guessedCorrectly && !p.yearResolved);
      if (hasPendingWinner) {
        enterYearBonus(room);
        return;
      }
    }
    enterReveal(room);
  }

  function enterYearBonus(room) {
    cleanupRoomTimers(room);
    const dur = getYearBonusDurationMs(room);
    room.status = 'year_bonus';
    room.stagePlayAt = 0;
    room.stageEndsAt = 0;
    room.revealEndsAt = 0;
    room.yearBonusEndsAt = Date.now() + dur;
    broadcast(room);

    room.timer = setTimeout(() => {
      if (!rooms.has(room.code) || room.status !== 'year_bonus') return;
      enterReveal(room);
    }, dur);
  }

  function maybeAdvanceYearBonus(room) {
    if (room.status !== 'year_bonus') return;
    const pool = getActivePlayersPool(room);
    const winners = pool.filter((p) => p.guessedCorrectly);
    if (winners.length === 0 || winners.every((p) => p.yearResolved)) {
      enterReveal(room);
    }
  }

  function enterReveal(room) {
    cleanupRoomTimers(room);
    // Reset streaks for players who missed this round & record track recap once per round
    if (room.lastRecordedRound !== room.roundIndex && room.currentSong) {
      room.lastRecordedRound = room.roundIndex;
      let fastest = null;
      let guessedCount = 0;
      for (const p of room.players.values()) {
        if (p.spectating) continue;
        if (p.interactedThisRound) {
          p.afkRounds = 0;
          p.isAfk = false;
        } else {
          p.afkRounds = (p.afkRounds || 0) + 1;
          if (p.afkRounds >= AFK_ROUNDS_THRESHOLD) {
            p.isAfk = true;
          }
        }
        if (p.guessedCorrectly) {
          guessedCount += 1;
          const songPts = p.songRoundPoints || p.roundPoints;
          if (
            !fastest ||
            p.guessedAtSec < fastest.sec ||
            (p.guessedAtSec === fastest.sec && songPts > fastest.points)
          ) {
            fastest = { name: p.name, sec: p.guessedAtSec, points: songPts };
          }
        } else {
          p.streak = 0;
        }
      }
      if (!Array.isArray(room.matchHistory)) room.matchHistory = [];
      const activePlayersCount = [...room.players.values()].filter((p) => !p.spectating).length;
      room.matchHistory.push({
        round: room.roundIndex + 1,
        difficulty: getRoundDifficulty(room, room.roundIndex),
        song: serializeSongPublic(room.currentSong),
        fastest,
        guessedCount,
        totalPlayers: activePlayersCount || room.players.size
      });
    }

    const isLast = room.roundIndex >= room.settings.totalRounds - 1;
    if (isLast) {
      room.matchAwards = computeMatchAwards(room);
      if (room.lastSeriesAwardedMatch !== room.matchNumber) {
        room.lastSeriesAwardedMatch = room.matchNumber;
        room.seriesMatchesPlayed = (room.seriesMatchesPlayed || 0) + 1;
        const competitors = [...room.players.values()].filter((p) => !p.spectating);
        const topScore = competitors.reduce((m, p) => Math.max(m, p.score || 0), 0);
        if (topScore > 0) {
          for (const p of competitors) {
            if ((p.score || 0) === topScore) {
              p.seriesWins = (p.seriesWins || 0) + 1;
            }
          }
        }
      }
    }
    room.status = isLast ? 'finished' : 'reveal';
    room.stagePlayAt = 0;
    room.stageEndsAt = 0;
    room.yearBonusEndsAt = 0;
    room.revealEndsAt = isLast ? 0 : Date.now() + REVEAL_DURATION_MS;
    room.lobbyUnlockAt = isLast ? Date.now() + FINISH_LOBBY_COOLDOWN_MS : 0;
    broadcast(room);

    if (!isLast) {
      room.timer = setTimeout(() => {
        if (!rooms.has(room.code) || room.status !== 'reveal') return;
        beginRound(room, room.roundIndex + 1).catch(() => {});
      }, REVEAL_DURATION_MS);
    }
  }

  function maybeAdvanceEarly(room) {
    if (room.status !== 'playing') return;
    const pool = getActivePlayersPool(room);
    if (pool.length === 0) return;

    const allGuessed = pool.every((p) => p.guessedCorrectly);
    if (allGuessed) {
      finishPlayingPhase(room);
      return;
    }

    const allDoneWithStage = pool.every(
      (p) => p.guessedCorrectly || p.skippedStage === room.stageIdx || isPlayerOutOfGuesses(p, room.stageIdx)
    );
    if (allDoneWithStage) {
      if (room.stageIdx < STAGE_SECS.length - 1) {
        scheduleStage(room, room.stageIdx + 1, 300);
      } else {
        finishPlayingPhase(room);
      }
    }
  }

  function resetMatchFieldsForNewGame(room) {
    room.matchNumber = (room.matchNumber || 0) + 1;
    for (const p of room.players.values()) {
      p.score = 0;
      p.roundPoints = 0;
      p.songRoundPoints = 0;
      p.streak = 0;
      p.streakBonus = 0;
      p.afkRounds = 0;
      p.isAfk = false;
      p.interactedThisRound = false;
      p.matchStats = emptyMatchStats();
    }
    room.matchHistory = [];
    room.matchAwards = [];
    room.lastRecordedRound = -1;
  }

  async function startGame(rawCode, playerId, token) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    if (room.hostId !== player.id) return { error: 'Only the host can start the game', status: 403 };
    if (room.status === 'playing' || room.status === 'loading' || room.status === 'year_bonus') {
      return { ok: true, state: serializeRoom(room, player.id) };
    }
    const nonSpectators = [...room.players.values()].filter((p) => !p.spectating);
    if (nonSpectators.length === 0) {
      return { error: 'At least 1 active player is required to start', status: 400 };
    }

    markPlayerInteraction(player);
    resetMatchFieldsForNewGame(room);
    const res = await beginRound(room, 0);
    if (res.error) return res;
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  async function rematchGame(rawCode, playerId, token) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    if (room.hostId !== player.id) return { error: 'Only the host can start a rematch', status: 403 };
    if (room.status !== 'finished') {
      return { ok: true, state: serializeRoom(room, player.id) };
    }
    if (room.lobbyUnlockAt && Date.now() < room.lobbyUnlockAt) {
      const waitSec = Math.max(1, Math.ceil((room.lobbyUnlockAt - Date.now()) / 1000));
      return { ok: true, cooldown: true, waitSec, state: serializeRoom(room, player.id) };
    }
    const nonSpectators = [...room.players.values()].filter((p) => !p.spectating);
    if (nonSpectators.length === 0) {
      return { error: 'At least 1 active player is required to start', status: 400 };
    }

    markPlayerInteraction(player);
    resetMatchFieldsForNewGame(room);
    const res = await beginRound(room, 0);
    if (res.error) return res;
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  function submitGuess(rawCode, playerId, token, songId) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    if (room.status !== 'playing' || !room.currentSong) {
      return { error: 'Round is not active', status: 409 };
    }
    if (player.spectating) {
      return { error: 'Spectators cannot submit guesses', status: 403 };
    }
    markPlayerInteraction(player);
    if (player.guessedCorrectly) {
      return { ok: true, correct: true, alreadyGuessed: true, points: player.roundPoints, state: serializeRoom(room, player.id) };
    }

    if (player.stageGuessesStage !== room.stageIdx) {
      player.stageGuessesStage = room.stageIdx;
      player.stageGuessesUsed = 0;
    }
    const stageMax = getStageMaxGuesses(room.stageIdx);
    if (player.stageGuessesUsed >= stageMax) {
      return {
        ok: true,
        correct: false,
        limitReached: true,
        stageGuessesUsed: player.stageGuessesUsed,
        stageGuessesMax: stageMax,
        guessesRemaining: 0,
        outOfGuesses: true,
        state: serializeRoom(room, player.id)
      };
    }

    const guessedSong = songById.get(String(songId || ''));
    if (!guessedSong) return { error: 'Unknown song', status: 400 };

    if (player.wrongIds.has(guessedSong.id)) {
      return {
        ok: true,
        correct: false,
        alreadyTried: true,
        stageGuessesUsed: player.stageGuessesUsed,
        stageGuessesMax: stageMax,
        guessesRemaining: Math.max(0, stageMax - player.stageGuessesUsed),
        outOfGuesses: false,
        state: serializeRoom(room, player.id)
      };
    }

    player.stageGuessesUsed += 1;
    const guessesRemaining = Math.max(0, stageMax - player.stageGuessesUsed);

    const target = room.currentSong;
    const isMatch = guessedSong.id === target.id || (
      normalizeText(guessedSong.title) === normalizeText(target.title) &&
      normalizeText(guessedSong.artist) === normalizeText(target.artist)
    );

    if (isMatch) {
      const stageIdx = Math.min(room.stageIdx, STAGE_BASE_POINTS.length - 1);
      const basePts = STAGE_BASE_POINTS[stageIdx];
      const stageDur = (room.settings?.stageDurationSec || 25) * 1000;
      const elapsed = Math.max(0, Date.now() - room.stageStartedAt);
      const speedRatio = Math.max(0, Math.min(1, 1 - elapsed / stageDur));
      const speedBonus = Math.round(speedRatio * 200);
      const firstBonus = !room.firstCorrectPlayerId ? 50 : 0;
      if (!room.firstCorrectPlayerId) room.firstCorrectPlayerId = player.id;

      player.streak = (player.streak || 0) + 1;
      const streakBonus = player.streak >= 2 ? Math.min(150, (player.streak - 1) * 50) : 0;
      player.streakBonus = streakBonus;

      const totalSongPts = Math.max(basePts + speedBonus + firstBonus + streakBonus, player.artistPointsAwarded || 0);
      const deltaPts = Math.max(0, totalSongPts - (player.artistPointsAwarded || 0));
      const stageSec = STAGE_SECS[stageIdx];
      player.guessedCorrectly = true;
      player.guessedAtSec = stageSec;
      player.songRoundPoints = totalSongPts;
      player.roundPoints = totalSongPts;
      player.score += deltaPts;

      if (!player.matchStats) player.matchStats = emptyMatchStats();
      player.matchStats.totalSolved += 1;
      player.matchStats.totalSolveSec = Number((player.matchStats.totalSolveSec + stageSec).toFixed(2));
      if (stageSec <= 0.1) player.matchStats.instantGuesses += 1;
      if (stageSec <= 0.5) player.matchStats.fastGuesses += 1;
      if (firstBonus > 0) player.matchStats.firstGuesses += 1;
      if (player.streak > player.matchStats.bestStreak) player.matchStats.bestStreak = player.streak;
      if (getRoundDifficulty(room, room.roundIndex) >= 4) {
        player.matchStats.hardPoints += deltaPts;
      }

      broadcast(room);
      maybeAdvanceEarly(room);
      return {
        ok: true,
        correct: true,
        points: totalSongPts,
        firstBonus: firstBonus > 0,
        streak: player.streak,
        streakBonus,
        stageGuessesUsed: player.stageGuessesUsed,
        stageGuessesMax: stageMax,
        guessesRemaining,
        state: serializeRoom(room, player.id)
      };
    }

    player.wrongIds.add(guessedSong.id);
    const targetArtists = extractArtistsSet(target);
    const guessArtists = extractArtistsSet(guessedSong);
    let sameArtist = false;
    for (const a of guessArtists) {
      if (targetArtists.has(a)) {
        sameArtist = true;
        break;
      }
    }
    let artistPoints = 0;
    if (sameArtist) {
      player.rightArtist = true;
      // Award artist points once per round (scaled by stage, never stack-farmable)
      if (!player.artistPointsAwarded) {
        const stageIdx = Math.min(room.stageIdx, ARTIST_POINTS_BY_STAGE.length - 1);
        artistPoints = ARTIST_POINTS_BY_STAGE[stageIdx] || 100;
        player.artistPointsAwarded = artistPoints;
        player.roundPoints += artistPoints;
        player.score += artistPoints;
        if (!player.matchStats) player.matchStats = emptyMatchStats();
        player.matchStats.artistSaves += 1;
        if (getRoundDifficulty(room, room.roundIndex) >= 4) {
          player.matchStats.hardPoints += artistPoints;
        }
      }
    }
    const prevStageIdx = room.stageIdx;
    const prevStatus = room.status;
    const outOfGuesses = guessesRemaining <= 0;
    broadcast(room);
    if (outOfGuesses) {
      maybeAdvanceEarly(room);
    }
    const advancedStage = room.status === 'playing' && room.stageIdx !== prevStageIdx;
    const enteredReveal = room.status !== prevStatus && (room.status === 'year_bonus' || room.status === 'reveal' || room.status === 'finished');
    return {
      ok: true,
      correct: false,
      sameArtist,
      artistPoints,
      stageGuessesUsed: player.stageGuessesUsed,
      stageGuessesMax: stageMax,
      guessesRemaining,
      outOfGuesses,
      advancedStage,
      enteredReveal,
      nextStageSec: advancedStage ? STAGE_SECS[Math.min(room.stageIdx, STAGE_SECS.length - 1)] : null,
      state: serializeRoom(room, player.id)
    };
  }

  function submitYearGuess(rawCode, playerId, token, { year = null, skip = false } = {}) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    if (room.status !== 'playing' && room.status !== 'year_bonus') {
      return { ok: true, expired: true, state: serializeRoom(room, player.id) };
    }
    if (!room.currentSong || !isBonusYearActiveForRound(room)) {
      return { error: 'Bonus year is not active for this round', status: 409 };
    }
    if (!player.guessedCorrectly) {
      return { error: 'Only players who guessed the song can guess the release year', status: 403 };
    }
    markPlayerInteraction(player);
    const actualYear = room.currentSong.year;
    if (player.yearResolved) {
      return {
        ok: true,
        alreadyResolved: true,
        skipped: Boolean(player.yearSkipped),
        yearGuess: player.yearGuess,
        actualYear,
        diff: player.yearDiff,
        points: player.yearPoints || 0,
        state: serializeRoom(room, player.id)
      };
    }

    if (skip) {
      player.yearResolved = true;
      player.yearSkipped = true;
      player.yearGuess = null;
      player.yearDiff = null;
      player.yearPoints = 0;
      if (room.status === 'year_bonus') {
        const pool = getActivePlayersPool(room);
        const winners = pool.filter((p) => p.guessedCorrectly);
        if (winners.length === 0 || winners.every((p) => p.yearResolved)) {
          enterReveal(room);
        } else {
          broadcast(room);
        }
      } else {
        broadcast(room);
      }
      return {
        ok: true,
        skipped: true,
        yearGuess: null,
        actualYear,
        diff: null,
        points: 0,
        state: serializeRoom(room, player.id)
      };
    }

    const numYear = Number(year);
    if (!Number.isFinite(numYear)) {
      return { error: 'Invalid year', status: 400 };
    }
    const bounds = getYearBonusBounds(room);
    const clampedYear = Math.min(bounds.max, Math.max(bounds.min, Math.round(numYear)));
    const { diff, points } = scoreYearGuess(clampedYear, actualYear);

    player.yearResolved = true;
    player.yearSkipped = false;
    player.yearGuess = clampedYear;
    player.yearDiff = diff;
    player.yearPoints = points;
    player.roundPoints += points;
    player.score += points;

    if (!player.matchStats) player.matchStats = emptyMatchStats();
    player.matchStats.yearGuessed += 1;
    if (diff === 0) player.matchStats.yearExact += 1;
    if (diff <= 2) player.matchStats.yearClose += 1;
    player.matchStats.yearPoints += points;
    if (points > 0 && getRoundDifficulty(room, room.roundIndex) >= 4) {
      player.matchStats.hardPoints += points;
    }

    if (room.status === 'year_bonus') {
      const pool = getActivePlayersPool(room);
      const winners = pool.filter((p) => p.guessedCorrectly);
      if (winners.length === 0 || winners.every((p) => p.yearResolved)) {
        enterReveal(room);
      } else {
        broadcast(room);
      }
    } else {
      broadcast(room);
    }
    return {
      ok: true,
      skipped: false,
      yearGuess: clampedYear,
      actualYear,
      diff,
      points,
      state: serializeRoom(room, player.id)
    };
  }

  function skipStage(rawCode, playerId, token) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    if (room.status !== 'playing' || player.spectating) return { ok: true, state: serializeRoom(room, player.id) };
    markPlayerInteraction(player);
    player.skippedStage = room.stageIdx;
    broadcast(room);
    maybeAdvanceEarly(room);
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  function kickPlayer(rawCode, playerId, token, targetPlayerId) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    if (room.hostId !== player.id) return { error: 'Only the host can kick players', status: 403 };
    const tid = String(targetPlayerId || '');
    if (!tid || tid === player.id) return { error: 'Cannot kick yourself', status: 400 };
    const target = room.players.get(tid);
    if (!target) return { error: 'Player not found', status: 404 };

    markPlayerInteraction(player);
    for (const ws of target.wsClients) {
      try {
        ws.sendJson({ type: 'kicked', code: room.code });
        ws.close(4003);
      } catch {}
    }
    target.wsClients.clear();
    for (const res of target.sseClients) {
      try {
        res.write(`event: kicked\ndata: ${JSON.stringify({ code: room.code })}\n\n`);
        res.end();
      } catch {}
    }
    target.sseClients.clear();
    room.players.delete(target.id);

    broadcast(room);
    if (room.status === 'loading') {
      const pool = getActivePlayersPool(room);
      if (pool.length > 0 && pool.every((p) => p.readyForRound === room.roundIndex)) {
        scheduleStage(room, 0, PLAY_LEAD_IN_MS);
      }
    } else if (room.status === 'year_bonus') {
      maybeAdvanceYearBonus(room);
    } else if (room.status === 'playing') {
      maybeAdvanceEarly(room);
    }
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  function transferHost(rawCode, playerId, token, targetPlayerId) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    if (room.hostId !== player.id) return { error: 'Only the host can transfer host', status: 403 };
    const tid = String(targetPlayerId || '');
    if (!tid || tid === player.id) return { error: 'Choose another player', status: 400 };
    const target = room.players.get(tid);
    if (!target) return { error: 'Player not found', status: 404 };

    clearHostTransferTimer(room);
    room.hostId = target.id;
    markPlayerInteraction(player);
    broadcast(room);
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  function setSpectating(rawCode, playerId, token, spectating) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    const nextSpec = Boolean(spectating);
    if (player.spectating === nextSpec) {
      return { ok: true, state: serializeRoom(room, player.id) };
    }
    if (nextSpec && room.status !== 'lobby' && room.status !== 'finished') {
      const otherActive = [...room.players.values()].some((p) => p.id !== player.id && !p.spectating);
      if (!otherActive) {
        return { error: 'At least 1 active player is required during a match', status: 400 };
      }
    }
    player.spectating = nextSpec;
    if (nextSpec) {
      player.isAfk = false;
      player.afkRounds = 0;
    } else {
      markPlayerInteraction(player);
      if (room.status === 'playing' && player.stageGuessesStage !== room.stageIdx) {
        player.stageGuessesStage = room.stageIdx;
        player.stageGuessesUsed = 0;
      }
    }
    broadcast(room);
    if (nextSpec) {
      if (room.status === 'loading') {
        const pool = getActivePlayersPool(room);
        if (pool.length > 0 && pool.every((p) => p.readyForRound === room.roundIndex)) {
          scheduleStage(room, 0, PLAY_LEAD_IN_MS);
        }
      } else if (room.status === 'year_bonus') {
        maybeAdvanceYearBonus(room);
      } else if (room.status === 'playing') {
        maybeAdvanceEarly(room);
      }
    }
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  async function nextAction(rawCode, playerId, token) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    if (room.hostId !== player.id) return { error: 'Only the host can advance rounds', status: 403 };
    markPlayerInteraction(player);
    if (room.status === 'reveal') {
      const res = await beginRound(room, room.roundIndex + 1);
      if (res.error) return res;
      return { ok: true, state: serializeRoom(room, player.id) };
    }
    if (room.status === 'finished') {
      if (room.lobbyUnlockAt && Date.now() < room.lobbyUnlockAt) {
        const waitSec = Math.max(1, Math.ceil((room.lobbyUnlockAt - Date.now()) / 1000));
        return { ok: true, cooldown: true, waitSec, state: serializeRoom(room, player.id) };
      }
      cleanupRoomTimers(room);
      room.status = 'lobby';
      room.currentSong = null;
      room.roundIndex = 0;
      room.stageIdx = 0;
      room.yearBonusEndsAt = 0;
      room.lobbyUnlockAt = 0;
      room.matchHistory = [];
      room.matchAwards = [];
      room.lastRecordedRound = -1;
      for (const p of room.players.values()) {
        p.score = 0;
        p.roundPoints = 0;
        p.songRoundPoints = 0;
        p.streak = 0;
        p.streakBonus = 0;
        p.guessedCorrectly = false;
        p.guessedAtSec = null;
        p.rightArtist = false;
        p.artistPointsAwarded = 0;
        p.yearGuess = null;
        p.yearDiff = null;
        p.yearPoints = 0;
        p.yearResolved = false;
        p.yearSkipped = false;
        p.readyForRound = -1;
        p.skippedStage = -1;
        p.stageGuessesUsed = 0;
        p.stageGuessesStage = -1;
        p.afkRounds = 0;
        p.isAfk = false;
        p.interactedThisRound = false;
        p.matchStats = emptyMatchStats();
      }
      broadcast(room);
      return { ok: true, state: serializeRoom(room, player.id) };
    }
    return { ok: true, state: serializeRoom(room, player.id) };
  }

  function leaveRoom(rawCode, playerId, token) {
    const auth = authenticate(rawCode, playerId, token);
    if (auth.error) return auth;
    const { room, player } = auth;
    for (const ws of player.wsClients) {
      try { ws.close(1000); } catch {}
    }
    for (const res of player.sseClients) {
      try { res.end(); } catch {}
    }
    room.players.delete(player.id);
    if (room.players.size === 0) {
      cleanupRoomTimers(room);
      rooms.delete(room.code);
      return { ok: true };
    }
    if (room.hostId === player.id) {
      clearHostTransferTimer(room);
      pickNextHost(room);
    }
    broadcast(room);
    if (room.status === 'loading') {
      const pool = getActivePlayersPool(room);
      if (pool.length > 0 && pool.every((p) => p.readyForRound === room.roundIndex)) {
        scheduleStage(room, 0, PLAY_LEAD_IN_MS);
      }
    } else if (room.status === 'year_bonus') {
      maybeAdvanceYearBonus(room);
    } else {
      maybeAdvanceEarly(room);
    }
    return { ok: true };
  }

  function getRoomAudioSong(rawCode, roundToken) {
    const code = String(rawCode || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room || !room.currentSong || !room.roundToken) return null;
    if (!roundToken || roundToken !== room.roundToken) return null;
    return room.currentSong;
  }

  function getActiveCounts() {
    let activePlayers = 0;
    for (const room of rooms.values()) {
      for (const p of room.players.values()) {
        if (isPlayerConnected(p)) activePlayers += 1;
      }
    }
    return { activePartyRooms: rooms.size, activePartyPlayers: activePlayers };
  }

  function getPublicPreview(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return null;
    return {
      code: room.code,
      status: room.status,
      playerCount: room.players.size,
      mode: room.settings.mode,
      genre: room.settings.genre,
      totalRounds: room.settings.totalRounds
    };
  }

  return {
    createRoom,
    joinRoom,
    attachWS,
    attachSSE,
    markReady,
    getRoomState,
    updateSettings,
    startGame,
    rematchGame,
    submitGuess,
    submitYearGuess,
    skipStage,
    nextAction,
    kickPlayer,
    transferHost,
    setSpectating,
    leaveRoom,
    getRoomAudioSong,
    getActiveCounts,
    getPublicPreview
  };
}
