import { GENRES, DIFFICULTIES, getLabel } from './i18n.js?v=21';
import { icon } from './icons.js?v=2';
import { getDailyTierResult, getDailyPackProgress } from './statsStore.js?v=8';
import { ALL_STAGES, escapeHtml } from './utils.js?v=1';

export function createDailyController({
  state,
  el,
  audio,
  getDict,
  getParty,
  resetScrubVisuals,
  clearSearchInput,
  applyThemeAndPrefsUI,
  renderTimeline,
  renderActionBtn,
  renderPlayButtonIcon,
  showCompletedDailyRecord,
  clearDailyModeState,
  startNewRound
}) {
  function getNextUnplayedDiff(afterDiff = 0) {
    if (!state.dailyMeta) return null;
    const { dateKey, genre } = state.dailyMeta;
    for (let d = afterDiff + 1; d <= 5; d++) {
      if (!getDailyTierResult(state.dailyStore, dateKey, genre, d)) return d;
    }
    for (let d = 1; d <= Math.min(5, afterDiff); d++) {
      if (!getDailyTierResult(state.dailyStore, dateKey, genre, d)) return d;
    }
    return null;
  }

  function prefetchNextTierAudio(currentDiff) {
    if (!state.dailyPack) return;
    const nextD = getNextUnplayedDiff(currentDiff);
    if (!nextD) return;
    const slot = state.dailyPack.songs.find((s) => s.difficulty === nextD);
    if (!slot) return;
    audio.prefetchAudio({
      songId: slot.song.id,
      audioUrl: slot.audioUrl,
      directPreviewUrl: slot.directPreviewUrl,
      difficulty: slot.difficulty,
      clipSeed: typeof slot.clipSeed === 'number' ? slot.clipSeed : null
    }).catch(() => {});
  }

  async function loadTier(diff) {
    if (!state.dailyPack || !state.dailyMeta) return;
    const safeDiff = Math.min(5, Math.max(1, Number(diff) || 1));
    const slot = state.dailyPack.songs.find((s) => s.difficulty === safeDiff) || state.dailyPack.songs[0];
    if (!slot) return;

    const loadSeq = ++state.roundLoadSeq;
    resetScrubVisuals();
    audio.stop();

    state.dailyDiff = slot.difficulty;
    state.roundOver = false;
    state.audioReady = false;
    state.stageIdx = 0;
    state.roundGuessedIds = new Set();
    state.roundAttempts = [];
    state.currentRound = {
      roundId: slot.roundId,
      song: slot.song,
      clipSeed: typeof slot.clipSeed === 'number' ? slot.clipSeed : null,
      audioUrl: slot.audioUrl,
      directPreviewUrl: slot.directPreviewUrl
    };

    clearSearchInput();
    applyThemeAndPrefsUI();

    const existing = getDailyTierResult(state.dailyStore, state.dailyMeta.dateKey, state.dailyMeta.genre, slot.difficulty);
    if (existing) {
      showCompletedDailyRecord(existing, slot.song);
      audio.loadRoundAudio({
        songId: slot.song.id,
        audioUrl: slot.audioUrl,
        directPreviewUrl: slot.directPreviewUrl,
        difficulty: slot.difficulty,
        clipSeed: typeof slot.clipSeed === 'number' ? slot.clipSeed : null
      }).then((ok) => {
        if (loadSeq === state.roundLoadSeq) state.audioReady = ok;
      }).catch(() => {});
      prefetchNextTierAudio(slot.difficulty);
      return;
    }

    el.resultPanel.hidden = true;
    el.gameControls.hidden = false;
    el.feedbackHint.classList.remove('is-miss', 'is-close');
    el.feedbackHint.textContent = '';

    renderTimeline();
    renderActionBtn();
    renderPlayButtonIcon(false, true);

    try {
      const ok = await audio.loadRoundAudio({
        songId: slot.song.id,
        audioUrl: slot.audioUrl,
        directPreviewUrl: slot.directPreviewUrl,
        difficulty: slot.difficulty,
        clipSeed: typeof slot.clipSeed === 'number' ? slot.clipSeed : null
      });
      if (loadSeq !== state.roundLoadSeq) return;
      state.audioReady = ok;
      renderPlayButtonIcon(false, false);
    } catch (err) {
      if (loadSeq !== state.roundLoadSeq) return;
      console.error('[Daily Tier Audio Error]', err);
      renderPlayButtonIcon(false, false);
      el.feedbackHint.textContent = 'Could not load Daily track — try again.';
    }
  }

  async function startDailyRound(genre = 'all', preferredDiff = null) {
    const party = getParty();
    if (party?.isOpen()) await party.close({ silent: true });
    const safeGenre = GENRES.some((g) => g.id === genre) ? genre : 'all';
    const loadSeq = ++state.roundLoadSeq;
    resetScrubVisuals();
    audio.stop();
    state.prefetchSeq += 1;
    state.prefetchedRound = null;

    state.isDailyMode = true;
    state.dailyGenre = safeGenre;
    state.dailyDiff = preferredDiff || 1;
    state.dailyPack = null;
    state.isChallengeRound = false;
    state.roundOver = false;
    state.audioReady = false;
    state.stageIdx = 0;
    state.roundGuessedIds = new Set();
    state.roundAttempts = [];

    clearSearchInput();
    applyThemeAndPrefsUI();

    el.resultPanel.hidden = true;
    el.gameControls.hidden = false;
    el.feedbackHint.classList.remove('is-miss', 'is-close');
    el.feedbackHint.textContent = '';

    renderPlayButtonIcon(false, true);

    try {
      const res = await fetch(`/api/daily?genre=${encodeURIComponent(safeGenre)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (loadSeq !== state.roundLoadSeq) return;

      const slots = Array.isArray(data.songs) && data.songs.length > 0
        ? data.songs
        : [{ difficulty: 1, roundId: data.roundId, clipSeed: data.clipSeed, song: data.song, audioUrl: data.audioUrl, directPreviewUrl: data.directPreviewUrl }];

      state.dailyMeta = {
        dayNumber: data.dayNumber,
        dateKey: data.dateKey,
        genre: data.dailyGenre || safeGenre
      };
      state.dailyBenchmarks = data.benchmarks && typeof data.benchmarks === 'object' ? data.benchmarks : {};
      state.dailyPack = {
        dayNumber: data.dayNumber,
        dateKey: data.dateKey,
        genre: state.dailyMeta.genre,
        songs: slots
      };

      const startDiff = preferredDiff || getNextUnplayedDiff(0) || 1;
      await loadTier(startDiff);
    } catch (err) {
      if (loadSeq !== state.roundLoadSeq) return;
      console.error('[Daily Load Error]', err);
      renderPlayButtonIcon(false, false);
      el.feedbackHint.textContent = 'Could not load Daily track — try again.';
    }
  }

  function exitDailyMode() {
    clearDailyModeState();
    applyThemeAndPrefsUI();
    startNewRound();
  }

  function stageSecToBenchIndex(usedSec) {
    const num = Number(usedSec);
    const idx = ALL_STAGES.findIndex((s) => Math.abs(s.sec - num) < 0.01);
    return idx >= 0 ? idx : ALL_STAGES.length - 1;
  }

  function renderBenchmarkCard(overrideRecord = null) {
    if (!el.dailyBenchmarkCard) return;
    if (!state.isDailyMode || !state.dailyMeta || getParty()?.isInMatch()) {
      el.dailyBenchmarkCard.hidden = true;
      el.dailyBenchmarkCard.innerHTML = '';
      return;
    }
    const bench = state.dailyBenchmarks?.[state.dailyDiff];
    if (!bench || !bench.plays) {
      el.dailyBenchmarkCard.hidden = true;
      el.dailyBenchmarkCard.innerHTML = '';
      return;
    }

    const dict = getDict();
    const diffMeta = DIFFICULTIES.find((d) => d.id === state.dailyDiff);
    const tierName = diffMeta ? getLabel(diffMeta, state.uiLang) : `Tier ${state.dailyDiff}`;
    const dayNum = state.dailyMeta.dayNumber || 1;
    const rec = overrideRecord || getDailyTierResult(state.dailyStore, state.dailyMeta.dateKey, state.dailyMeta.genre, state.dailyDiff);

    if (bench.plays <= 1) {
      el.dailyBenchmarkCard.innerHTML = `${icon('barChart', 13)}<span>${escapeHtml(dict.dailyBenchFirst(dayNum, tierName))}</span>`;
      el.dailyBenchmarkCard.hidden = false;
      return;
    }

    const parts = [dict.dailyBenchSolved(bench.solvePct)];
    if (bench.avgWinSec !== null && bench.avgWinSec !== undefined && bench.wins > 0) {
      const avgTxt = Number(bench.avgWinSec).toFixed(1).replace(/\.0$/, '');
      parts.push(dict.dailyBenchAvg(avgTxt));
    }

    if (rec?.won && Array.isArray(bench.stageWins) && bench.stageWins.length === 5) {
      const myIdx = stageSecToBenchIndex(rec.usedSec);
      let slowerWins = 0;
      for (let i = myIdx + 1; i < 5; i++) slowerWins += (bench.stageWins[i] || 0);
      const losses = Math.max(0, bench.plays - bench.wins);
      const worseCount = Math.min(bench.plays - 1, losses + slowerWins);
      const fasterPct = Math.round((worseCount / Math.max(1, bench.plays - 1)) * 100);
      parts.push(dict.dailyBenchFaster(fasterPct));
    } else {
      parts.push(dict.dailyBenchPlayers(bench.plays));
    }

    const prefix = dict.dailyBenchPrefix(dayNum, tierName);
    el.dailyBenchmarkCard.innerHTML = `${icon('barChart', 13)}<span><strong>${escapeHtml(prefix)}:</strong> ${escapeHtml(parts.join(' · '))}</span>`;
    el.dailyBenchmarkCard.hidden = false;
  }

  async function submitBenchmarkOutcome({ dateKey, genre, difficulty, won, stageIdx, usedSec }) {
    try {
      const res = await fetch('/api/daily/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dateKey, genre, difficulty, won, stageIdx, usedSec })
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.benchmarks && typeof data.benchmarks === 'object') {
        state.dailyBenchmarks = data.benchmarks;
      } else if (data?.benchmark) {
        state.dailyBenchmarks = { ...(state.dailyBenchmarks || {}), [difficulty]: data.benchmark };
      }
      if (state.isDailyMode && state.dailyMeta?.dateKey === dateKey && state.dailyDiff === difficulty && state.roundOver) {
        renderBenchmarkCard();
      }
    } catch {}
  }

  function renderGenreBar() {
    if (!el.dailyGenreBar) return;
    if (!state.isDailyMode || !state.dailyMeta) {
      el.dailyGenreBar.hidden = true;
      el.dailyGenreBar.innerHTML = '';
      return;
    }
    const dict = getDict();
    const dateKey = state.dailyMeta.dateKey;
    const activeGenre = state.dailyMeta.genre;
    const prog = getDailyPackProgress(state.dailyStore, dateKey, activeGenre);

    const tierPillsHtml = DIFFICULTIES.map((df) => {
      const rec = prog.results[df.id - 1];
      const isActive = df.id === state.dailyDiff;
      const statusCls = rec ? (rec.won ? 'is-win' : 'is-loss') : '';
      const suffix = rec ? (rec.won ? ` ✓ ${rec.usedSec}s` : ' ✕') : '';
      return `<button type="button" class="daily-tier-pill ${statusCls} ${isActive ? 'is-active' : ''}" data-daily-diff="${df.id}">${escapeHtml(getLabel(df, state.uiLang))}${suffix}</button>`;
    }).join('');

    el.dailyGenreBar.innerHTML = `
      <div class="daily-genre-bar-label">${escapeHtml(prog.isComplete ? dict.dailyAllDone : dict.dailyProgressLbl)}</div>
      <div class="daily-tiers-row" style="margin-bottom:0">${tierPillsHtml}</div>
    `;
    el.dailyGenreBar.hidden = false;
  }

  return {
    getNextUnplayedDiff,
    loadTier,
    prefetchNextTierAudio,
    startDailyRound,
    exitDailyMode,
    stageSecToBenchIndex,
    renderBenchmarkCard,
    submitBenchmarkOutcome,
    renderGenreBar
  };
}
