// Per-genre stats, recent rounds history, and Daily Challenge persistence store

const STATS_KEY = 'songspot_bg_stats_v1';
const DAILY_KEY = 'songspot_bg_daily_v1';
const MAX_HISTORY = 50;

function emptyGenreBucket() {
  return {
    played: 0,
    wins: 0,
    streak: 0,
    bestStreak: 0,
    totalWinSec: 0,
    stageWins: {} // { "0.1": 4, "0.5": 2, ... }
  };
}

function emptyYearBonusBucket() {
  return {
    played: 0,
    exact: 0,
    close: 0,
    totalDiff: 0
  };
}

function normalizeYearBonus(raw) {
  const base = emptyYearBonusBucket();
  if (!raw || typeof raw !== 'object') return base;
  for (const k of ['played', 'exact', 'close', 'totalDiff']) {
    const v = Number(raw[k]);
    if (Number.isFinite(v) && v >= 0) base[k] = Math.floor(v);
  }
  return base;
}

export function loadStatsStore() {
  try {
    const raw = localStorage.getItem(STATS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        byGenre: parsed.byGenre && typeof parsed.byGenre === 'object' ? parsed.byGenre : {},
        history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : [],
        yearBonus: normalizeYearBonus(parsed.yearBonus)
      };
    }
  } catch {}
  return { byGenre: {}, history: [], yearBonus: emptyYearBonusBucket() };
}

export function saveStatsStore(store) {
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify({
      byGenre: store.byGenre || {},
      history: (store.history || []).slice(0, MAX_HISTORY),
      yearBonus: normalizeYearBonus(store.yearBonus)
    }));
  } catch {}
}

export function recordYearBonusOutcome(store, { guessedYear, actualYear }) {
  const g = Math.round(Number(guessedYear));
  const a = Math.round(Number(actualYear));
  if (!Number.isFinite(g) || !Number.isFinite(a)) return store;
  const diff = Math.abs(g - a);
  const yb = normalizeYearBonus(store.yearBonus);
  yb.played += 1;
  if (diff === 0) yb.exact += 1;
  else if (diff <= 2) yb.close += 1;
  yb.totalDiff += diff;
  store.yearBonus = yb;
  saveStatsStore(store);
  return { diff, yearBonus: yb };
}

export function recordRoundOutcome(store, { song, won, usedSec, stageIdx, stagesCount, mode = 'free' }) {
  if (!song) return store;
  const g = song.genre || 'all';
  for (const key of ['all', g]) {
    if (!store.byGenre[key]) store.byGenre[key] = emptyGenreBucket();
    const b = store.byGenre[key];
    b.played += 1;
    if (won) {
      b.wins += 1;
      b.streak += 1;
      if (b.streak > b.bestStreak) b.bestStreak = b.streak;
      b.totalWinSec = Number(((b.totalWinSec || 0) + (Number(usedSec) || 0)).toFixed(2));
      const secKey = String(usedSec);
      b.stageWins = b.stageWins || {};
      b.stageWins[secKey] = (b.stageWins[secKey] || 0) + 1;
    } else {
      b.streak = 0;
    }
  }

  const item = {
    ts: Date.now(),
    id: song.id,
    title: song.title,
    titleLatin: song.titleLatin || song.title,
    artist: song.artist,
    artistLatin: song.artistLatin || song.artist,
    genre: song.genre,
    year: song.year || null,
    coverUrl: song.coverUrl || null,
    youtubeId: song.youtubeId || null,
    won: Boolean(won),
    usedSec: Number(usedSec) || 0,
    stageIdx: Number(stageIdx) || 0,
    stagesCount: Number(stagesCount) || 5,
    mode
  };
  store.history = [item, ...(store.history || [])].slice(0, MAX_HISTORY);
  saveStatsStore(store);
  return store;
}

export function clearStatsHistory(store) {
  store.history = [];
  saveStatsStore(store);
  return store;
}

/* ================= DAILY CHALLENGE PERSISTENCE ================= */

export function loadDailyStore() {
  try {
    const raw = localStorage.getItem(DAILY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        results: parsed.results && typeof parsed.results === 'object' ? parsed.results : {},
        streak: Number(parsed.streak) || 0,
        bestStreak: Number(parsed.bestStreak) || 0,
        lastWonDate: parsed.lastWonDate || null
      };
    }
  } catch {}
  return { results: {}, streak: 0, bestStreak: 0, lastWonDate: null };
}

export function saveDailyStore(daily) {
  try {
    // Keep only most recent 300 daily tier records (~60 days x 5 tracks)
    const keys = Object.keys(daily.results || {}).sort().slice(-300);
    const trimmed = {};
    for (const k of keys) trimmed[k] = daily.results[k];
    localStorage.setItem(DAILY_KEY, JSON.stringify({
      results: trimmed,
      streak: daily.streak || 0,
      bestStreak: daily.bestStreak || 0,
      lastWonDate: daily.lastWonDate || null
    }));
  } catch {}
}

export function getDailyTierResult(dailyStore, dateKey, genre = 'all', difficulty = 1) {
  if (!dateKey) return null;
  return dailyStore?.results?.[`${dateKey}:${genre}:d${difficulty}`] || null;
}

export function getDailyPackProgress(dailyStore, dateKey, genre = 'all') {
  const results = [1, 2, 3, 4, 5].map((d) => getDailyTierResult(dailyStore, dateKey, genre, d));
  const completed = results.filter(Boolean).length;
  const wins = results.filter((r) => r?.won).length;
  return { results, completed, wins, isComplete: completed === 5 };
}

function isNextCalendarDay(prevDateKey, currDateKey) {
  if (!prevDateKey || !currDateKey) return false;
  const [py, pm, pd] = prevDateKey.split('-').map(Number);
  const [cy, cm, cd] = currDateKey.split('-').map(Number);
  const diff = Date.UTC(cy, cm - 1, cd) - Date.UTC(py, pm - 1, pd);
  return diff === 86_400_000;
}

export function saveDailyOutcome(dailyStore, { dateKey, dayNumber, genre = 'all', difficulty = 1, won, usedSec, attempts, song }) {
  const key = `${dateKey}:${genre}:d${difficulty}`;
  if (dailyStore.results[key]) return dailyStore.results[key];

  const record = {
    dateKey,
    dayNumber,
    genre,
    difficulty,
    won: Boolean(won),
    usedSec: Number(usedSec) || 0,
    attempts: Array.isArray(attempts) ? attempts : [],
    songId: song?.id || null,
    title: song?.title || '',
    titleLatin: song?.titleLatin || song?.title || '',
    artist: song?.artist || '',
    artistLatin: song?.artistLatin || song?.artist || '',
    album: song?.album || '',
    year: song?.year || null,
    coverUrl: song?.coverUrl || null,
    listenUrl: song?.listenUrl || null,
    youtubeId: song?.youtubeId || null,
    youtubeViews: song?.youtubeViews || 0
  };
  dailyStore.results[key] = record;

  // Daily streak advances once per calendar day on a Daily win
  if (won && dailyStore.lastWonDate !== dateKey) {
    if (isNextCalendarDay(dailyStore.lastWonDate, dateKey)) {
      dailyStore.streak = (dailyStore.streak || 0) + 1;
    } else {
      dailyStore.streak = 1;
    }
    if (dailyStore.streak > (dailyStore.bestStreak || 0)) {
      dailyStore.bestStreak = dailyStore.streak;
    }
    dailyStore.lastWonDate = dateKey;
  }

  saveDailyStore(dailyStore);
  return record;
}

const DIFF_EMOJI = { 1: '🟢', 2: '🟡', 3: '🟠', 4: '🔴', 5: '🟣' };

export function buildDailyPackShareText({ dayNumber, genre = 'all', genreLabel = null, results = [], diffLabels = {}, dailyStreak = 0, url = '' }) {
  const genrePart = genre && genre !== 'all' && genreLabel ? ` (${genreLabel})` : '';
  const wins = results.filter((r) => r?.won).length;
  const streakPart = dailyStreak > 0 ? ` · 🔥 ${dailyStreak}` : '';
  const lines = [`🎵 Songspot BG #${dayNumber}${genrePart} · ${wins}/5${streakPart}`];
  for (let d = 1; d <= 5; d++) {
    const rec = results[d - 1];
    const lbl = diffLabels[d] || `Tier ${d}`;
    const dot = DIFF_EMOJI[d] || '⚪';
    const outcome = !rec ? '⬜ —' : (rec.won ? `🟩 ${rec.usedSec}s` : '🟥 X');
    lines.push(`${dot} ${lbl}: ${outcome}`);
  }
  if (url) lines.push(url);
  return lines.join('\n');
}
