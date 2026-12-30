import { AudioEngine } from './audioEngine.js?v=4';
import {
  indexCatalog,
  searchSongs,
  buildArtistDirectory,
  normalizeArtistKey,
  songMatchesSelectedArtists
} from './searchEngine.js?v=9';
import {
  GENRES,
  ERAS,
  DIFFICULTIES,
  DEFAULT_LANG,
  DEFAULT_SCRIPT_MODE,
  isValidLang,
  isValidScriptMode,
  getDict,
  getLabel
} from './i18n.js?v=21';
import { createLangSwitcherController } from './langSwitcher.js?v=2';
import { fireConfetti } from './confetti.js?v=2';
import { createSnowEffect, renderChristmasLights } from './snow.js?v=3';
import { icon } from './icons.js?v=2';
import {
  loadStatsStore,
  recordRoundOutcome,
  recordYearBonusOutcome,
  loadDailyStore,
  getDailyTierResult,
  getDailyPackProgress,
  saveDailyOutcome,
  buildDailyPackShareText
} from './statsStore.js?v=8';
import { createPartyController } from './partyClient.js?v=31';
import {
  ALL_STAGES,
  DIFF_ACCENT_HEX,
  isChristmasSeasonInSofia,
  escapeHtml,
  copyTextToClipboard,
  formatSongTitle as formatTitleWithScript,
  formatSongArtist as formatArtistWithScript,
  formatSongAlbum as formatAlbumWithScript,
  formatCompactViews,
  buildSpotifyUrl,
  isMatchingArtist,
  isMatchingTrack
} from './utils.js?v=1';
import { createBonusYearController } from './bonusYear.js?v=1';
import { createYearSliderController } from './yearSlider.js?v=2';
import { createTimelineController } from './timeline.js?v=1';
import { createDailyController } from './dailyMode.js?v=3';
import { createArtistModalController } from './artistModal.js?v=3';
import { createStatsModalController } from './statsModal.js?v=3';

const STORAGE_KEY = 'songspot_bg_prefs_v1';
const DAILY_TIP_HIDE_KEY = 'songspot_bg_hide_daily_genre_tip';

function isDailyTipPermanentlyHidden() {
  try {
    return localStorage.getItem(DAILY_TIP_HIDE_KEY) === '1';
  } catch {
    return false;
  }
}

const state = {
  catalog: [],
  indexedCatalog: [],
  artistDirectory: [],
  genreCounts: {},
  eraCounts: {},
  catalogMinYear: 1955,
  catalogMaxYear: 2026,
  poolMinYear: 1955,
  poolMaxYear: 2026,
  poolYearCounts: new Map(),
  genre: 'all',
  excludedGenres: [],
  excludeTrayOpen: false,
  era: 'any',
  yearFrom: null,
  yearTo: null,
  selectedArtists: [],
  artistDraft: new Set(),
  artistModalOnApply: null,
  difficulty: 1,
  enabledStages: [0.1, 0.5, 2, 8, 15],
  stageIdx: 0,
  uiLang: DEFAULT_LANG,
  scriptMode: DEFAULT_SCRIPT_MODE,
  autoCycleDifficulty: true,
  bonusYearEnabled: true,
  easySearch: true,
  volume: 45,
  spotlight: 'real',
  layout: 'wide',
  style: 'simple',
  christmasThemeOverride: null, // 'on' | 'off' | null (auto-seasonal Dec 1 - Jan 5 Sofia)
  christmasTheme: isChristmasSeasonInSofia(),
  streak: 0,
  bestStreak: 0,
  totalWins: 0,
  playedIds: [],
  currentRound: null, // { roundId, song, audioUrl, directPreviewUrl, clipSeed }
  audioReady: false,
  roundOver: false,
  roundEndedAt: 0,
  lastRoundWon: false,
  lastUsedSec: 0.1,
  roundLoadSeq: 0,
  challengeCopyTimer: null,
  roundGuessedIds: new Set(),
  roundAttempts: [],
  selectedSuggestion: null,
  suggestions: [],
  highlightedIdx: -1,
  isChallengeRound: false,
  isDailyMode: false,
  dailyGenre: 'all',
  dailyDiff: 1,
  dailyPack: null,
  dailyMeta: null,
  dailyBenchmarks: {},
  dailyTipDismissed: isDailyTipPermanentlyHidden(),
  statsStore: loadStatsStore(),
  dailyStore: loadDailyStore(),
  reportReason: 'wrong_youtube',
  reportedSongIds: new Set(),
  bonusYear: null, // { songId, actualYear, minYear, maxYear, guessYear, resolved, skipped, diff }
  partyYearDraft: null, // { key, minYear, maxYear, guessYear, submitting }
  prefetchedRound: null, // { key, promise }
  prefetchSeq: 0,
  isScrubbing: false,
  scrubSec: 0
};

let party = null;

const audio = new AudioEngine();

// DOM Elements
const el = {
  html: document.documentElement,
  body: document.body,
  snow: document.getElementById('snowCanvas'),
  xmasLights: document.getElementById('xmasLights'),
  confetti: document.getElementById('confettiCanvas'),
  menuBtn: document.getElementById('menuBtn'),
  drawerCloseBtn: document.getElementById('drawerCloseBtn'),
  drawerBackdrop: document.getElementById('drawerBackdrop'),
  menuDrawer: document.getElementById('menuDrawer'),
  langBtn: document.getElementById('langBtn'),
  langBadgeDot: document.getElementById('langBadgeDot'),
  langPopover: document.getElementById('langPopover'),

  statStreak: document.getElementById('statStreak'),
  statBest: document.getElementById('statBest'),
  statWins: document.getElementById('statWins'),
  drawerDailyBtn: document.getElementById('drawerDailyBtn'),
  drawerPartyBtn: document.getElementById('drawerPartyBtn'),
  drawerStatsBtn: document.getElementById('drawerStatsBtn'),
  drawerGenreSelect: document.getElementById('drawerGenreSelect'),
  drawerExcludeField: document.getElementById('drawerExcludeField'),
  drawerExcludeChips: document.getElementById('drawerExcludeChips'),
  drawerEraCard: document.getElementById('drawerEraCard'),
  drawerYearResetBtn: document.getElementById('drawerYearResetBtn'),
  drawerYearFromInput: document.getElementById('drawerYearFromInput'),
  drawerYearToInput: document.getElementById('drawerYearToInput'),
  drawerYearSliderWrap: document.getElementById('drawerYearSliderWrap'),
  drawerYearFromSlider: document.getElementById('drawerYearFromSlider'),
  drawerYearToSlider: document.getElementById('drawerYearToSlider'),
  drawerArtistsBtn: document.getElementById('drawerArtistsBtn'),
  drawerArtistsLabel: document.getElementById('drawerArtistsLabel'),
  stagePillsRow: document.getElementById('stagePillsRow'),
  autoCycleDiffSwitch: document.getElementById('autoCycleDiffSwitch'),
  bonusYearSwitch: document.getElementById('bonusYearSwitch'),
  easySearchSwitch: document.getElementById('easySearchSwitch'),
  volumeSlider: document.getElementById('volumeSlider'),
  volumeValueLbl: document.getElementById('volumeValueLbl'),
  rerollBtn: document.getElementById('rerollBtn'),
  drawerXmasField: document.getElementById('drawerXmasField'),
  railXmasRow: document.getElementById('railXmasRow'),

  railGenreSelect: document.getElementById('railGenreSelect'),
  railGenreLabel: document.getElementById('railGenreLabel'),
  railExcludeWrap: document.getElementById('railExcludeWrap'),
  railExcludeBtn: document.getElementById('railExcludeBtn'),
  railExcludeLabel: document.getElementById('railExcludeLabel'),
  railExcludeTray: document.getElementById('railExcludeTray'),
  railEraCard: document.getElementById('railEraCard'),
  railYearResetBtn: document.getElementById('railYearResetBtn'),
  railYearFromInput: document.getElementById('railYearFromInput'),
  railYearToInput: document.getElementById('railYearToInput'),
  railYearSliderWrap: document.getElementById('railYearSliderWrap'),
  railYearFromSlider: document.getElementById('railYearFromSlider'),
  railYearToSlider: document.getElementById('railYearToSlider'),
  railArtistsBtn: document.getElementById('railArtistsBtn'),
  railArtistsLabel: document.getElementById('railArtistsLabel'),
  railDifficultyList: document.getElementById('railDifficultyList'),
  railDailyBtn: document.getElementById('railDailyBtn'),
  railPartyBtn: document.getElementById('railPartyBtn'),
  railRerollBtn: document.getElementById('railRerollBtn'),
  railStatsRow: document.getElementById('railStatsRow'),
  railStatStreak: document.getElementById('railStatStreak'),
  railStatBest: document.getElementById('railStatBest'),
  railStatWins: document.getElementById('railStatWins'),

  railLangBtn: document.getElementById('railLangBtn'),
  railLangLabel: document.getElementById('railLangLabel'),
  railEasySearchRow: document.getElementById('railEasySearchRow'),
  railAutoCycleRow: document.getElementById('railAutoCycleRow'),
  railBonusYearRow: document.getElementById('railBonusYearRow'),
  railStagePillsRow: document.getElementById('railStagePillsRow'),
  railVolumeLbl: document.getElementById('railVolumeLbl'),
  railVolumeSlider: document.getElementById('railVolumeSlider'),

  modeBanner: document.getElementById('modeBanner'),
  gameControls: document.getElementById('gameControls'),
  reelPrevBtn: document.getElementById('reelPrevBtn'),
  reelActiveBtn: document.getElementById('reelActiveBtn'),
  reelNextBtn: document.getElementById('reelNextBtn'),
  streakBadge: document.getElementById('streakBadge'),
  streakCountTxt: document.getElementById('streakCountTxt'),
  difficultyTabs: document.getElementById('difficultyTabs'),

  progressTrack: document.getElementById('progressTrack'),
  progressHoverLine: document.getElementById('progressHoverLine'),
  progressScrubTooltip: document.getElementById('progressScrubTooltip'),
  progressPlayhead: document.getElementById('progressPlayhead'),
  progressMarker: document.getElementById('progressMarker'),
  progressMarkerLabel: document.getElementById('progressMarkerLabel'),

  playBtn: document.getElementById('playBtn'),
  playIconWrap: document.getElementById('playIconWrap'),
  playDurationReadout: document.getElementById('playDurationReadout'),

  searchField: document.getElementById('searchField'),
  searchBarRow: document.getElementById('searchBarRow'),
  partyGuessesBar: document.getElementById('partyGuessesBar'),
  partyGuessedBanner: document.getElementById('partyGuessedBanner'),
  partyBonusYearBox: document.getElementById('partyBonusYearBox'),
  trackInput: document.getElementById('trackInput'),
  searchClearBtn: document.getElementById('searchClearBtn'),
  suggestionsBox: document.getElementById('suggestionsBox'),
  actionBtn: document.getElementById('actionBtn'),
  actionBtnContent: document.getElementById('actionBtnContent'),
  feedbackHint: document.getElementById('feedbackHint'),

  resultPanel: document.getElementById('resultPanel'),
  resultEyebrow: document.getElementById('resultEyebrow'),
  resultCoverImg: document.getElementById('resultCoverImg'),
  coverPreviewBtn: document.getElementById('coverPreviewBtn'),
  coverPreviewIcon: document.getElementById('coverPreviewIcon'),
  resultTitle: document.getElementById('resultTitle'),
  resultMeta: document.getElementById('resultMeta'),
  resultListenLink: document.getElementById('resultListenLink'),
  resultListenText: document.getElementById('resultListenText'),
  resultYoutubeLink: document.getElementById('resultYoutubeLink'),
  resultYoutubeText: document.getElementById('resultYoutubeText'),
  reportTrackBtn: document.getElementById('reportTrackBtn'),
  reportTrackBtnTxt: document.getElementById('reportTrackBtnTxt'),
  reportBox: document.getElementById('reportBox'),
  reportReasonRow: document.getElementById('reportReasonRow'),
  reportNoteInput: document.getElementById('reportNoteInput'),
  reportSubmitBtn: document.getElementById('reportSubmitBtn'),
  reportStatusMsg: document.getElementById('reportStatusMsg'),
  dailyBenchmarkCard: document.getElementById('dailyBenchmarkCard'),
  dailyGenreBar: document.getElementById('dailyGenreBar'),
  resultStamp: document.getElementById('resultStamp'),
  resultStreakPill: document.getElementById('resultStreakPill'),
  resultStreakTxt: document.getElementById('resultStreakTxt'),
  bonusYearBox: document.getElementById('bonusYearBox'),
  challengeBtn: document.getElementById('challengeBtn'),
  challengeBtnTxt: document.getElementById('challengeBtnTxt'),
  partyRematchBtn: document.getElementById('partyRematchBtn'),
  partyRematchBtnTxt: document.getElementById('partyRematchBtnTxt'),
  nextRoundBtn: document.getElementById('nextRoundBtn'),
  nextRoundBtnTxt: document.getElementById('nextRoundBtnTxt'),

  discoverCards: document.getElementById('discoverCards'),
  bottomGenreChips: document.getElementById('bottomGenreChips'),
  bottomEraChips: document.getElementById('bottomEraChips'),

  artistBackdrop: document.getElementById('artistBackdrop'),
  artistModal: document.getElementById('artistModal'),
  artistCloseBtn: document.getElementById('artistCloseBtn'),
  artistSelectedChips: document.getElementById('artistSelectedChips'),
  artistSearchInput: document.getElementById('artistSearchInput'),
  artistPickerList: document.getElementById('artistPickerList'),
  artistClearBtn: document.getElementById('artistClearBtn'),
  artistApplyBtn: document.getElementById('artistApplyBtn'),

  statsBackdrop: document.getElementById('statsBackdrop'),
  statsModal: document.getElementById('statsModal'),
  statsCloseBtn: document.getElementById('statsCloseBtn'),
  statsModalBody: document.getElementById('statsModalBody')
};

const snow = createSnowEffect(el.snow);

function t() {
  return getDict(state.uiLang);
}

function formatSongTitle(song) {
  return formatTitleWithScript(song, state.scriptMode);
}

function formatSongArtist(song) {
  return formatArtistWithScript(song, state.scriptMode);
}

function formatSongAlbum(song) {
  return formatAlbumWithScript(song, state.scriptMode);
}

const yearSlider = createYearSliderController({
  state,
  el,
  getDict: t,
  getParty: () => party,
  getSelectedArtistKeySet,
  savePrefs,
  applyThemeAndPrefsUI,
  startNewRound
});

const timeline = createTimelineController({
  state,
  el,
  audio,
  getParty: () => party,
  getActiveStages,
  getCurrentStageSec,
  renderPlayButtonIcon,
  renderCoverPreviewIcon
});

const bonusYear = createBonusYearController({
  state,
  el,
  getDict: t,
  getParty: () => party,
  formatSongArtist,
  formatSongAlbum,
  recordYearBonusOutcome,
  fireConfetti
});

const daily = createDailyController({
  state,
  el,
  audio,
  getDict: t,
  getParty: () => party,
  resetScrubVisuals: () => timeline.resetScrubVisuals(),
  clearSearchInput,
  applyThemeAndPrefsUI,
  renderTimeline: () => timeline.renderTimeline(),
  renderActionBtn,
  renderPlayButtonIcon,
  showCompletedDailyRecord,
  clearDailyModeState,
  startNewRound
});

const artistModal = createArtistModalController({
  state,
  el,
  getDict: t,
  openDrawer,
  formatArtistDisplayName,
  recomputeEraCounts: () => yearSlider.recomputeEraCounts(),
  savePrefs,
  applyThemeAndPrefsUI,
  startNewRound
});

const statsModal = createStatsModalController({
  state,
  el,
  getDict: t,
  openDrawer
});

const langSwitcher = createLangSwitcherController({
  state,
  el,
  onLangChange: handleLanguageChange,
  onScriptChange: handleScriptModeChange
});

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved.genre === 'hiphop') saved.genre = 'rap';
    if (saved.genre && GENRES.some((g) => g.id === saved.genre)) state.genre = saved.genre;
    if (Array.isArray(saved.excludedGenres)) {
      const validIds = new Set(GENRES.filter((g) => g.id !== 'all').map((g) => g.id));
      const cleanEx = [...new Set(saved.excludedGenres.filter((g) => validIds.has(g)))];
      state.excludedGenres = cleanEx.slice(0, validIds.size - 1);
    }
    const hasSavedYears = Object.prototype.hasOwnProperty.call(saved, 'yearFrom') || Object.prototype.hasOwnProperty.call(saved, 'yearTo');
    if (hasSavedYears) {
      if (saved.yearFrom === null && saved.yearTo === null) {
        state.yearFrom = null;
        state.yearTo = null;
      } else if (Number.isFinite(Number(saved.yearFrom)) && Number.isFinite(Number(saved.yearTo))) {
        let f = Math.round(Number(saved.yearFrom));
        let tt = Math.round(Number(saved.yearTo));
        if (f > tt) [f, tt] = [tt, f];
        f = Math.min(state.catalogMaxYear, Math.max(state.catalogMinYear, f));
        tt = Math.min(state.catalogMaxYear, Math.max(state.catalogMinYear, tt));
        if (f <= state.catalogMinYear && tt >= state.catalogMaxYear) {
          state.yearFrom = null;
          state.yearTo = null;
        } else {
          state.yearFrom = f;
          state.yearTo = tt;
        }
      }
      state.era = yearSlider.getMatchedEraPresetId();
    } else if (saved.era && ERAS.some((e) => e.id === saved.era)) {
      const mapped = yearSlider.eraPresetToYearRange(saved.era, state.catalogMinYear, state.catalogMaxYear);
      state.yearFrom = mapped.yearFrom;
      state.yearTo = mapped.yearTo;
      state.era = saved.era;
    }
    if (Array.isArray(saved.selectedArtists)) {
      state.selectedArtists = saved.selectedArtists
        .filter((a) => typeof a === 'string' && a.trim())
        .slice(0, 20);
    }
    if (saved.difficulty) state.difficulty = Math.min(5, Math.max(1, Math.round(Number(saved.difficulty) || 1)));
    if (Array.isArray(saved.enabledStages) && saved.enabledStages.length > 0) {
      state.enabledStages = saved.enabledStages;
    }
    if (isValidLang(saved.uiLang)) state.uiLang = saved.uiLang;
    if (isValidScriptMode(saved.scriptMode)) state.scriptMode = saved.scriptMode;
    if (typeof saved.autoCycleDifficulty === 'boolean') state.autoCycleDifficulty = saved.autoCycleDifficulty;
    if (typeof saved.bonusYearEnabled === 'boolean') state.bonusYearEnabled = saved.bonusYearEnabled;
    if (typeof saved.easySearch === 'boolean') state.easySearch = saved.easySearch;
    if (typeof saved.volume === 'number') state.volume = saved.volume;
    if (saved.spotlight) state.spotlight = saved.spotlight;
    if (saved.layout) state.layout = saved.layout;
    if (saved.style) state.style = saved.style;
    const inXmasSeason = isChristmasSeasonInSofia();
    if (saved.christmasThemeOverride === 'on' || saved.christmasThemeOverride === 'off') {
      state.christmasThemeOverride = saved.christmasThemeOverride;
      state.christmasTheme = inXmasSeason ? saved.christmasThemeOverride === 'on' : false;
    } else if (saved.christmasTheme === false) {
      // Preserve explicit opt-out from before auto-seasonal calendar was introduced
      state.christmasThemeOverride = 'off';
      state.christmasTheme = false;
    } else {
      state.christmasThemeOverride = null;
      state.christmasTheme = inXmasSeason;
    }
    if (typeof saved.streak === 'number') state.streak = saved.streak;
    if (typeof saved.bestStreak === 'number') state.bestStreak = saved.bestStreak;
    if (typeof saved.totalWins === 'number') state.totalWins = saved.totalWins;
    if (Array.isArray(saved.playedIds)) state.playedIds = saved.playedIds.slice(-90);
  } catch {}
}

function savePrefs() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        genre: state.genre,
        excludedGenres: state.excludedGenres,
        era: yearSlider.getMatchedEraPresetId(),
        yearFrom: state.yearFrom,
        yearTo: state.yearTo,
        selectedArtists: state.selectedArtists,
        difficulty: state.difficulty,
        enabledStages: state.enabledStages,
        uiLang: state.uiLang,
        scriptMode: state.scriptMode,
        autoCycleDifficulty: state.autoCycleDifficulty,
        bonusYearEnabled: state.bonusYearEnabled,
        easySearch: state.easySearch,
        volume: state.volume,
        spotlight: state.spotlight,
        layout: state.layout,
        style: state.style,
        christmasThemeOverride: state.christmasThemeOverride,
        christmasTheme: state.christmasTheme,
        streak: state.streak,
        bestStreak: state.bestStreak,
        totalWins: state.totalWins,
        playedIds: state.playedIds.slice(-90)
      })
    );
  } catch {}
}

function getActiveStages() {
  if (party?.isInMatch()) return ALL_STAGES;
  const active = ALL_STAGES.filter((s) => state.enabledStages.includes(s.sec));
  return active.length > 0 ? active : [ALL_STAGES[0], ALL_STAGES[2], ALL_STAGES[4]];
}

function getCurrentStageSec() {
  const stages = getActiveStages();
  const idx = Math.min(state.stageIdx, stages.length - 1);
  return stages[idx].sec;
}

/* ================= UI RENDERING ================= */

function getDisplayedDifficulty() {
  if (party?.isOpen()) {
    const room = party.getRoom();
    if (room) {
      if (room.status !== 'lobby') {
        return room.roundDifficulty || room.settings?.difficulty || 1;
      }
      return room.settings?.mode === 'gauntlet' ? 1 : (room.settings?.difficulty || 1);
    }
  }
  if (state.isDailyMode) return state.dailyDiff;
  return state.difficulty;
}

function syncDifficultyIndicators() {
  const highlightedDiff = getDisplayedDifficulty();
  el.html.setAttribute('data-difficulty', String(highlightedDiff));

  const dailyDateKey = state.isDailyMode && !party?.isOpen() ? state.dailyMeta?.dateKey : null;
  const dailyGenre = state.isDailyMode && !party?.isOpen() ? (state.dailyMeta?.genre || state.dailyGenre) : null;
  const formatDiffPillText = (d, meta) => {
    if (!meta) return '';
    const base = getLabel(meta, state.uiLang);
    if (!dailyDateKey) return base;
    const rec = getDailyTierResult(state.dailyStore, dailyDateKey, dailyGenre, d);
    if (!rec) return base;
    return `${rec.won ? '✓' : '✕'} ${base}`;
  };

  el.difficultyTabs.querySelectorAll('.diff-pill').forEach((pill) => {
    const d = Number(pill.dataset.diff);
    const meta = DIFFICULTIES.find((item) => item.id === d);
    if (meta) pill.textContent = formatDiffPillText(d, meta);
    const active = d === highlightedDiff;
    pill.classList.toggle('is-active', active);
    pill.setAttribute('aria-selected', String(active));
  });
  if (el.railDifficultyList) {
    el.railDifficultyList.querySelectorAll('[data-rail-diff]').forEach((btn) => {
      const d = Number(btn.dataset.railDiff);
      const meta = DIFFICULTIES.find((item) => item.id === d);
      if (meta) btn.textContent = formatDiffPillText(d, meta);
      const active = d === highlightedDiff;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
}

function applyThemeAndPrefsUI() {
  const activeDiff = getDisplayedDifficulty();
  el.html.setAttribute('data-difficulty', String(activeDiff));

  el.body.classList.toggle('mode-daily', Boolean(state.isDailyMode));
  el.body.classList.toggle('spotlight-real', state.spotlight === 'real');
  el.body.classList.toggle('spotlight-none', state.spotlight !== 'real');
  el.body.classList.toggle('layout-wide', state.layout === 'wide');
  el.body.classList.toggle('layout-tight', state.layout === 'tight');
  el.body.classList.toggle('style-arcade', state.style === 'arcade');
  el.body.classList.toggle('style-simple', state.style !== 'arcade');
  const inXmasSeason = isChristmasSeasonInSofia();
  if (el.drawerXmasField) el.drawerXmasField.hidden = !inXmasSeason;
  if (el.railXmasRow) el.railXmasRow.hidden = !inXmasSeason;
  if (!inXmasSeason) state.christmasTheme = false;
  const xmasActive = inXmasSeason && Boolean(state.christmasTheme);
  el.body.classList.toggle('theme-christmas', xmasActive);
  if (xmasActive) {
    renderChristmasLights(el.xmasLights);
    snow.start();
  } else {
    snow.stop();
  }

  // Language badge, rail label & popover option active states
  langSwitcher.syncUI();

  // UI segmented buttons (drawer & right rail)
  document.querySelectorAll('[data-ui-spotlight]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.uiSpotlight === state.spotlight);
  });
  document.querySelectorAll('[data-ui-layout]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.uiLayout === state.layout);
  });
  document.querySelectorAll('[data-ui-style]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.uiStyle === state.style);
  });
  document.querySelectorAll('[data-ui-xmas]').forEach((btn) => {
    btn.classList.toggle('is-active', (btn.dataset.uiXmas === 'on') === Boolean(state.christmasTheme));
  });

  // Volume, Auto-Cycle Difficulty & Easy Search (drawer & right rail)
  el.volumeSlider.value = String(state.volume);
  el.volumeValueLbl.textContent = `${state.volume}%`;
  if (el.railVolumeSlider) {
    el.railVolumeSlider.value = String(state.volume);
    el.railVolumeSlider.style.setProperty('--fill', `${state.volume}%`);
  }
  if (el.railVolumeLbl) {
    el.railVolumeLbl.textContent = `${state.volume}%`;
  }
  audio.setVolume(state.volume);
  if (el.autoCycleDiffSwitch) {
    el.autoCycleDiffSwitch.setAttribute('aria-checked', String(state.autoCycleDifficulty));
  }
  if (el.railAutoCycleRow) {
    el.railAutoCycleRow.setAttribute('aria-checked', String(state.autoCycleDifficulty));
  }
  if (el.bonusYearSwitch) {
    el.bonusYearSwitch.setAttribute('aria-checked', String(state.bonusYearEnabled));
  }
  if (el.railBonusYearRow) {
    el.railBonusYearRow.setAttribute('aria-checked', String(state.bonusYearEnabled));
  }
  el.easySearchSwitch.setAttribute('aria-checked', String(state.easySearch));
  if (el.railEasySearchRow) {
    el.railEasySearchRow.setAttribute('aria-checked', String(state.easySearch));
  }

  // Stage toggle pills (drawer & right rail)
  document.querySelectorAll('#stagePillsRow [data-stage-sec], #railStagePillsRow [data-stage-sec]').forEach((pill) => {
    const sec = Number(pill.dataset.stageSec);
    const active = state.enabledStages.includes(sec);
    pill.classList.toggle('is-active', active);
    pill.setAttribute('aria-pressed', String(active));
  });

  // Static data-i18n labels
  const dict = t();
  langSwitcher.applyStaticTranslations(dict);
  if (el.railAutoCycleRow && typeof dict.autoCycleDiffLabel === 'string') {
    el.railAutoCycleRow.title = dict.autoCycleDiffLabel;
  }
  if (el.railBonusYearRow && typeof dict.bonusYearOptionLabel === 'string') {
    el.railBonusYearRow.title = dict.bonusYearOptionLabel;
  }

  updateSearchPlaceholder();

  // Difficulty tab labels & active state (center tabs & left rail; synced across Solo, Daily & Party)
  syncDifficultyIndicators();

  renderSelectsAndChips();
  renderFilterReel();
  renderModeBanner();
  renderStatsAndStreak();
  timeline.renderTimeline();
  renderActionBtn();
  renderDiscoverCards();
}

function getSelectedArtistKeySet() {
  if (!state.selectedArtists.length) return null;
  return new Set(state.selectedArtists.map((a) => normalizeArtistKey(a)).filter(Boolean));
}

function getSelectedArtistsTrackCount() {
  const keySet = getSelectedArtistKeySet();
  if (!keySet || state.indexedCatalog.length === 0) return 0;
  let count = 0;
  for (const s of state.indexedCatalog) {
    if (songMatchesSelectedArtists(s, keySet)) count += 1;
  }
  return count;
}

function formatArtistDisplayName(rawName) {
  if (state.scriptMode !== 'latin') return rawName;
  const key = normalizeArtistKey(rawName);
  const found = state.artistDirectory.find((a) => a.key === key);
  return found ? (found.nameLatin || found.name) : rawName;
}

function syncModeButtons() {
  const partyOpen = Boolean(party?.isOpen());
  const dailyActive = Boolean(state.isDailyMode && !partyOpen);
  el.railDailyBtn?.classList.toggle('is-active', dailyActive);
  el.drawerDailyBtn?.classList.toggle('is-active', dailyActive);
  el.railPartyBtn?.classList.toggle('is-active', partyOpen);
  el.drawerPartyBtn?.classList.toggle('is-active', partyOpen);
}

function clearDailyModeState() {
  const wasDaily = state.isDailyMode || Boolean(state.currentRound?.roundId?.startsWith('daily-'));
  state.isDailyMode = false;
  state.dailyPack = null;
  state.dailyMeta = null;
  state.dailyBenchmarks = {};
  el.body.classList.remove('mode-daily');
  if (wasDaily) {
    state.roundLoadSeq += 1;
    if (state.currentRound?.roundId?.startsWith('daily-')) {
      state.currentRound = null;
      state.roundOver = false;
      state.roundAttempts = [];
      state.roundGuessedIds = new Set();
    }
  }
  if (window.history.replaceState) {
    const u = new URL(window.location.href);
    if (u.searchParams.has('daily')) {
      u.searchParams.delete('daily');
      window.history.replaceState({}, '', u.pathname + u.search);
    }
  }
}

function renderSelectsAndChips() {
  const dict = t();
  const hasCatalog = state.catalog.length > 0;
  const hasArtists = state.selectedArtists.length > 0;

  const genreOptions = GENRES.map(
    (g) => `<option value="${g.id}" ${g.id === state.genre ? 'selected' : ''}>${getLabel(g, state.uiLang)}</option>`
  ).join('');
  el.drawerGenreSelect.innerHTML = genreOptions;
  el.drawerGenreSelect.value = state.genre;
  if (el.railGenreSelect) {
    el.railGenreSelect.innerHTML = genreOptions;
    el.railGenreSelect.value = state.genre;
  }
  if (el.railGenreLabel) {
    const activeGenre = GENRES.find((g) => g.id === state.genre) || GENRES[0];
    el.railGenreLabel.textContent = getLabel(activeGenre, state.uiLang);
  }

  // Exclude genres selector (shown whenever Genre === 'all' and no Artists filter is active)
  const showExclude = state.genre === 'all' && !hasArtists;
  const exSet = new Set(state.excludedGenres);
  const excludableGenres = GENRES.filter((g) => g.id !== 'all');
  const atMaxExcluded = exSet.size >= excludableGenres.length - 1;
  const excludeChipsHtml = excludableGenres.map((g) => {
    const isEx = exSet.has(g.id);
    const disabled = !isEx && atMaxExcluded;
    return `<button type="button" class="exclude-genre-chip${isEx ? ' is-excluded' : ''}" data-exclude-genre="${g.id}" aria-pressed="${isEx}" ${disabled ? 'disabled' : ''}>${isEx ? '✕ ' : ''}${escapeHtml(getLabel(g, state.uiLang))}</button>`;
  }).join('');

  if (el.railExcludeWrap) {
    el.railExcludeWrap.hidden = !showExclude;
  }
  if (el.railExcludeBtn && el.railExcludeLabel) {
    const exCount = state.excludedGenres.length;
    if (exCount === 0) {
      el.railExcludeLabel.textContent = dict.excludeGenresLabel;
    } else if (exCount === 1) {
      const meta = excludableGenres.find((g) => g.id === state.excludedGenres[0]);
      el.railExcludeLabel.textContent = `− ${meta ? getLabel(meta, state.uiLang) : state.excludedGenres[0]}`;
    } else {
      el.railExcludeLabel.textContent = `− ${dict.excludeCount(exCount)}`;
    }
    el.railExcludeBtn.classList.toggle('has-excluded', exCount > 0);
    el.railExcludeBtn.setAttribute('aria-expanded', String(Boolean(state.excludeTrayOpen && showExclude)));
  }
  if (el.railExcludeTray) {
    el.railExcludeTray.hidden = !(state.excludeTrayOpen && showExclude);
    el.railExcludeTray.innerHTML = excludeChipsHtml;
  }
  if (el.drawerExcludeField) {
    el.drawerExcludeField.hidden = !showExclude;
  }
  if (el.drawerExcludeChips) {
    el.drawerExcludeChips.innerHTML = excludeChipsHtml;
  }

  yearSlider.renderYearSliders();

  // Artist trigger labels & active states
  const artistText = hasArtists
    ? (state.selectedArtists.length === 1
      ? formatArtistDisplayName(state.selectedArtists[0])
      : dict.artistsSelectedCount(state.selectedArtists.length, getSelectedArtistsTrackCount()))
    : dict.allArtists;
  if (el.railArtistsLabel) el.railArtistsLabel.textContent = artistText;
  if (el.drawerArtistsLabel) el.drawerArtistsLabel.textContent = artistText;
  el.railArtistsBtn?.classList.toggle('has-artists', hasArtists);
  el.drawerArtistsBtn?.classList.toggle('has-artists', hasArtists);

  // Daily & Party buttons active indicators (mutually exclusive)
  syncModeButtons();

  el.bottomGenreChips.innerHTML = GENRES.map((g) => {
    const count = state.genreCounts[g.id];
    const countHtml = typeof count === 'number' && count > 0
      ? `<span class="filter-chip-count">${count.toLocaleString('en-US')}</span>`
      : '';
    const active = !hasArtists && !state.isDailyMode && g.id === state.genre;
    return `<button type="button" class="filter-chip ${active ? 'is-active' : ''}" data-chip-genre="${g.id}"><span>${escapeHtml(getLabel(g, state.uiLang))}</span>${countHtml}</button>`;
  }).join('');

  const matchedEraId = yearSlider.getMatchedEraPresetId();
  el.bottomEraChips.innerHTML = ERAS.map((e) => {
    const count = yearSlider.getEraCount(e.id);
    const disabled = !yearSlider.isEraEnabled(e.id);
    const countHtml = hasCatalog && typeof count === 'number'
      ? `<span class="filter-chip-count">${count.toLocaleString('en-US')}</span>`
      : '';
    return `<button type="button" class="filter-chip ${e.id === matchedEraId ? 'is-active' : ''} ${disabled ? 'is-disabled' : ''}" data-chip-era="${e.id}" ${disabled ? 'disabled aria-disabled="true"' : ''}><span>${escapeHtml(getLabel(e, state.uiLang))}</span>${countHtml}</button>`;
  }).join('');
}

function renderFilterReel() {
  const enabledList = ERAS.filter((item) => yearSlider.isEraEnabled(item.id));
  const list = enabledList.length > 0 ? enabledList : [ERAS[0]];
  const matchedEraId = yearSlider.getMatchedEraPresetId();
  const canCycle = list.length > 1;

  const renderSlot = (btn, item, disabled) => {
    const count = yearSlider.getEraCount(item.id);
    const countHtml = typeof count === 'number'
      ? `<span class="reel-era-count">${count.toLocaleString('en-US')}</span>`
      : '';
    btn.innerHTML = `${escapeHtml(getLabel(item, state.uiLang))}${countHtml}`;
    btn.dataset.targetId = item.id;
    btn.classList.toggle('is-disabled', disabled);
    btn.disabled = disabled;
  };

  if (matchedEraId === 'custom') {
    const { from, to } = yearSlider.getEffectiveYearRange();
    const count = yearSlider.countTracksInYearRange(from, to);
    const countHtml = typeof count === 'number'
      ? `<span class="reel-era-count">${count.toLocaleString('en-US')}</span>`
      : '';
    const label = from === to ? String(from) : `${from}–${to}`;
    const prevItem = list[list.length - 1];
    const nextItem = list[0];
    renderSlot(el.reelPrevBtn, prevItem, !canCycle);
    el.reelActiveBtn.innerHTML = `${escapeHtml(label)}${countHtml}`;
    el.reelActiveBtn.dataset.targetId = 'any';
    el.reelActiveBtn.classList.remove('is-disabled');
    el.reelActiveBtn.disabled = false;
    renderSlot(el.reelNextBtn, nextItem, false);
    return;
  }

  const idx = Math.max(0, list.findIndex((item) => item.id === matchedEraId));
  const prevItem = list[(idx - 1 + list.length) % list.length];
  const activeItem = list[idx];
  const nextItem = list[(idx + 1) % list.length];

  renderSlot(el.reelPrevBtn, prevItem, !canCycle);
  renderSlot(el.reelActiveBtn, activeItem, false);
  renderSlot(el.reelNextBtn, nextItem, !canCycle);
}

function setFeedbackHint(text, iconName = '') {
  if (!el.feedbackHint) return;
  if (!text) {
    el.feedbackHint.textContent = '';
    return;
  }
  el.feedbackHint.innerHTML = iconName
    ? `${icon(iconName, 14)}<span>${escapeHtml(text)}</span>`
    : escapeHtml(text);
}

function renderModeBanner() {
  if (!el.modeBanner) return;
  const dict = t();

  if (party?.isInMatch()) {
    const room = party.getRoom();
    const roundLbl = dict.partyRoundOf(room.roundIndex + 1, room.totalRounds);
    const roundDiff = room.roundDifficulty || room.settings?.difficulty || 1;
    const diffMeta = DIFFICULTIES.find((df) => df.id === roundDiff);
    const diffPillHtml = diffMeta
      ? `<span class="party-diff-pill">${escapeHtml(getLabel(diffMeta, state.uiLang))}</span>`
      : '';
    const yearPillHtml = room.status === 'year_bonus'
      ? `<span class="party-year-pill">${icon('calendar', 12)}<span>${escapeHtml(dict.partyBonusYearStagePill)}</span></span>`
      : '';
    const me = room.players?.find((p) => p.id === room.youId);
    const isSpec = Boolean(me?.spectating);
    const showTimer = room.status === 'loading' || room.status === 'playing' || room.status === 'year_bonus' || room.status === 'reveal';
    el.modeBanner.classList.add('mode-banner--party');
    el.modeBanner.innerHTML = `
      <div class="party-hud-row">
        <div class="party-hud-left">
          <span id="partyWsDot" class="party-ws-dot" title="Live sync"></span>
          <span class="mode-banner-title">${icon('users', 14)}<span>${escapeHtml(room.code)}</span></span>
          <span class="party-round-pill">${escapeHtml(roundLbl)}</span>
          ${diffPillHtml}
          ${yearPillHtml}
        </div>
        <div class="party-hud-right">
          ${showTimer ? '<span id="partyHudTimerLbl" class="party-timer-lbl">--s</span>' : ''}
          <button type="button" class="mode-banner-action party-hud-spec-btn${isSpec ? ' is-active' : ''}" data-party-spectate="1" title="${escapeHtml(isSpec ? dict.partyJoinGameBtn : dict.partySpectateBtn)}">
            ${icon('eye', 12)}<span>${escapeHtml(isSpec ? dict.partySpectatingBtn : dict.partySpectateBtn)}</span>
          </button>
          <button type="button" class="mode-banner-action" data-party-copy="1">${escapeHtml(dict.partyCopyInvite)}</button>
          <button type="button" class="mode-banner-action" data-party-leave="1">${escapeHtml(dict.partyLeaveBtn)}</button>
        </div>
      </div>
      ${showTimer ? '<div class="party-hud-timer-track"><div id="partyHudTimerFill" class="party-hud-timer-fill"></div></div>' : ''}
    `;
    el.modeBanner.hidden = false;
    return;
  }

  el.modeBanner.classList.remove('mode-banner--party');

  if (party?.isOpen()) {
    el.modeBanner.hidden = true;
    el.modeBanner.innerHTML = '';
    return;
  }

  if (state.isDailyMode) {
    const dayNum = state.dailyMeta?.dayNumber || 1;
    const activeDailyGenre = state.dailyGenre || 'all';
    const dateKey = state.dailyMeta?.dateKey || '';
    const prog = dateKey ? getDailyPackProgress(state.dailyStore, dateKey, activeDailyGenre) : { completed: 0, wins: 0 };
    const genreOpts = GENRES.map((g) => {
      const p = dateKey ? getDailyPackProgress(state.dailyStore, dateKey, g.id) : { completed: 0 };
      const prefix = p.completed === 5 ? '✓ ' : (p.completed > 0 ? `${p.completed}/5 · ` : '');
      return `<option value="${g.id}" ${g.id === activeDailyGenre ? 'selected' : ''}>${prefix}${escapeHtml(getLabel(g, state.uiLang))}</option>`;
    }).join('');
    const tipHtml = !state.dailyTipDismissed ? `
      <div id="dailyGenreTip" class="daily-tip-popover" role="status">
        <div class="daily-tip-top">
          <span>${icon('lightbulb', 14)}<span>${escapeHtml(dict.dailyGenreTip)}</span></span>
          <button type="button" class="daily-tip-close" data-daily-tip-close="1" aria-label="Close">✕</button>
        </div>
        <div class="daily-tip-footer">
          <button type="button" class="daily-tip-never" data-daily-tip-never="1">${escapeHtml(dict.dontShowAgain)}</button>
        </div>
      </div>` : '';
    el.modeBanner.innerHTML = `
      <span class="mode-banner-title">${icon('calendar', 14)}<span>${escapeHtml(dict.dailyTitle(dayNum, null))} · ${prog.completed}/5</span></span>
      <select id="dailyBannerGenreSel" class="mode-banner-select" aria-label="${escapeHtml(dict.genreLabel)}">${genreOpts}</select>
      <button type="button" class="mode-banner-action" data-exit-daily="1">${escapeHtml(dict.dailyExit)}</button>
      ${tipHtml}
    `;
    el.modeBanner.hidden = false;
    return;
  }

  if (state.selectedArtists.length > 0) {
    const trackCount = getSelectedArtistsTrackCount();
    const chipsHtml = state.selectedArtists.map((name) => `
      <button type="button" class="mode-banner-chip" data-remove-artist="${escapeHtml(name)}" title="Remove">
        <span>${escapeHtml(formatArtistDisplayName(name))}</span>
        <span aria-hidden="true">×</span>
      </button>
    `).join('');
    el.modeBanner.innerHTML = `
      <span class="mode-banner-title">${icon('mic', 14)}</span>
      ${chipsHtml}
      ${trackCount > 0 ? `<span class="reel-era-count">(${trackCount})</span>` : ''}
      <button type="button" class="mode-banner-action" data-open-artists="1">+</button>
      <button type="button" class="mode-banner-action" data-clear-artists="1">${escapeHtml(dict.artistClearAll)}</button>
    `;
    el.modeBanner.hidden = false;
    return;
  }

  el.modeBanner.hidden = true;
  el.modeBanner.innerHTML = '';
}

function renderStatsAndStreak() {
  el.statStreak.textContent = String(state.streak);
  el.statBest.textContent = String(state.bestStreak);
  el.statWins.textContent = String(state.totalWins);
  if (el.railStatStreak) el.railStatStreak.textContent = String(state.streak);
  if (el.railStatBest) el.railStatBest.textContent = String(state.bestStreak);
  if (el.railStatWins) el.railStatWins.textContent = String(state.totalWins);

  if (state.streak >= 1) {
    el.streakBadge.hidden = false;
    el.streakCountTxt.textContent = String(state.streak);
    el.streakBadge.title = t().streakTooltip(state.streak, state.bestStreak);
  } else {
    el.streakBadge.hidden = true;
  }
}

function renderDiscoverCards() {
  let activeCard = null;
  const showPresetActive = !state.isDailyMode && state.selectedArtists.length === 0;
  const matchedEra = yearSlider.getMatchedEraPresetId();
  el.discoverCards.querySelectorAll('.discover-card').forEach((card) => {
    const g = card.dataset.presetGenre;
    const e = card.dataset.presetEra;
    const isMatch = showPresetActive && state.genre === g && (e === 'any' ? matchedEra === 'any' : matchedEra === e);
    card.classList.toggle('is-active', isMatch);
    if (isMatch) activeCard = card;
  });
  // On mobile/narrow viewports, horizontally center the active preset card inside the strip without vertical scroll
  if (activeCard && el.discoverCards.scrollWidth > el.discoverCards.clientWidth) {
    const targetLeft = activeCard.offsetLeft - (el.discoverCards.clientWidth - activeCard.offsetWidth) / 2;
    el.discoverCards.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
  }
}

function renderPlayButtonIcon(isPlaying, isLoading = false) {
  el.playBtn.disabled = isLoading;
  el.playBtn.classList.toggle('is-playing', Boolean(isPlaying));

  if (isLoading) {
    el.playIconWrap.innerHTML = '<div class="spinner" aria-hidden="true"></div>';
    return;
  }

  if (isPlaying) {
    el.playIconWrap.innerHTML = `
      <svg width="44" height="44" viewBox="0 0 24 24" fill="currentColor">
        <rect x="6" y="5" width="4.5" height="14" rx="1.4"></rect>
        <rect x="13.5" y="5" width="4.5" height="14" rx="1.4"></rect>
      </svg>`;
  } else {
    el.playIconWrap.innerHTML = `
      <svg width="52" height="52" viewBox="0 0 24 24" fill="currentColor">
        <path d="M7.5 5.2c0-1.1 1.2-1.8 2.2-1.2l10.6 6.8c.9.6.9 1.9 0 2.4L9.7 20c-1 .6-2.2-.1-2.2-1.2V5.2z"></path>
      </svg>`;
  }
}

function renderCoverPreviewIcon(isPlaying) {
  if (!el.coverPreviewIcon) return;
  if (isPlaying) {
    el.coverPreviewIcon.innerHTML = `
      <rect x="6" y="5" width="4" height="14" rx="1"></rect>
      <rect x="14" y="5" width="4" height="14" rx="1"></rect>`;
  } else {
    el.coverPreviewIcon.innerHTML = `
      <polygon points="7,5 7,19 19,12"></polygon>`;
  }
}

function renderActionBtn() {
  const dict = t();
  el.actionBtn.classList.remove('action-btn--skip', 'action-btn--guess', 'action-btn--giveup');

  if (party?.isInMatch()) {
    const room = party.getRoom();
    const me = room?.players?.find((p) => p.id === room.youId);
    const isPlaying = room?.status === 'playing';
    el.actionBtn.disabled = !isPlaying || Boolean(me?.spectating) || Boolean(me?.guessed) || Boolean(me?.outOfGuesses) || (!state.selectedSuggestion && Boolean(me?.skippedStage));

    if (state.selectedSuggestion) {
      el.actionBtn.classList.add('action-btn--guess');
      el.actionBtnContent.textContent = dict.guess;
    } else if (me?.skippedStage) {
      el.actionBtn.classList.add('action-btn--skip');
      el.actionBtnContent.textContent = dict.partySkippedVoted;
    } else {
      el.actionBtn.classList.add('action-btn--skip');
      el.actionBtnContent.textContent = dict.partySkipVoteCount(room?.skipCount || 0, room?.activeCount || 1);
    }
    return;
  }

  el.actionBtn.disabled = false;
  const stages = getActiveStages();
  const onLastStage = state.stageIdx >= stages.length - 1;

  if (state.selectedSuggestion) {
    el.actionBtn.classList.add('action-btn--guess');
    el.actionBtnContent.textContent = dict.guess;
  } else if (onLastStage) {
    el.actionBtn.classList.add('action-btn--giveup');
    el.actionBtnContent.textContent = dict.giveUp;
  } else {
    el.actionBtn.classList.add('action-btn--skip');
    el.actionBtnContent.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="vertical-align: -2px; margin-right: 3px;">
        <polygon points="5,4 15,12 5,20"></polygon>
        <rect x="17" y="5" width="2.4" height="14" rx="1"></rect>
      </svg>${dict.skip}`;
  }
}

/* ================= AUTOCOMPLETE SEARCH ================= */

function getActiveSearchArtists() {
  if (party?.isInMatch()) {
    const a = party.getRoom()?.settings?.artists;
    return a && a.length > 0 ? a : null;
  }
  if (state.isChallengeRound || state.isDailyMode) return null;
  return state.selectedArtists.length > 0 ? state.selectedArtists : null;
}

function getActiveSearchGenre() {
  if (party?.isInMatch()) {
    const s = party.getRoom()?.settings;
    if (s?.artists?.length) return 'all';
    return s?.genre || 'all';
  }
  if (state.isChallengeRound) return 'all';
  if (state.isDailyMode) return state.dailyGenre || 'all';
  if (state.selectedArtists.length > 0) return 'all';
  return state.genre || 'all';
}

function getActiveSearchExcludeGenres() {
  if (party?.isInMatch()) {
    const s = party.getRoom()?.settings;
    if (s?.artists?.length || (s?.genre && s.genre !== 'all')) return [];
    return Array.isArray(s?.excludeGenres) ? s.excludeGenres : [];
  }
  if (state.isChallengeRound || state.isDailyMode || state.selectedArtists.length > 0) return [];
  if (state.genre !== 'all') return [];
  return state.excludedGenres;
}

function updateSearchPlaceholder() {
  const dict = t();
  const isMobile = window.innerWidth <= 560;
  const activeArtists = getActiveSearchArtists();
  if (activeArtists && activeArtists.length > 0) {
    el.trackInput.placeholder = activeArtists.length === 1
      ? dict.placeholderGenre(formatArtistDisplayName(activeArtists[0]))
      : dict.placeholderArtists(activeArtists.length);
    return;
  }
  const activeGenre = getActiveSearchGenre();
  if (activeGenre !== 'all') {
    const meta = GENRES.find((g) => g.id === activeGenre);
    const genreName = meta ? getLabel(meta, state.uiLang) : activeGenre;
    el.trackInput.placeholder = isMobile
      ? dict.placeholderGenreMobile(genreName)
      : dict.placeholderGenre(genreName);
  } else {
    el.trackInput.placeholder = isMobile ? (dict.placeholderMobile || dict.placeholder) : dict.placeholder;
  }
}

function closeSuggestions() {
  el.suggestionsBox.hidden = true;
  el.suggestionsBox.innerHTML = '';
  state.suggestions = [];
  state.highlightedIdx = -1;
}

function renderSuggestions(query) {
  const activeArtists = getActiveSearchArtists();
  const activeEasySearch = party?.isInMatch()
    ? (party.getRoom()?.settings?.easySearch !== false)
    : state.easySearch;
  const results = searchSongs(state.indexedCatalog, query, {
    easySearch: activeEasySearch,
    genre: getActiveSearchGenre(),
    excludeGenres: getActiveSearchExcludeGenres(),
    artists: activeArtists,
    limit: Math.min(10, 8 + state.roundGuessedIds.size)
  });
  state.suggestions = results;
  state.highlightedIdx = results.findIndex((s) => !state.roundGuessedIds.has(s.id));

  if (results.length === 0) {
    closeSuggestions();
    return;
  }

  const typedAscii = /^[a-z0-9\s.'-]+$/i.test(query.trim());
  const guessedLabel = t().alreadyGuessedTag;
  const showGenreBadge = !activeArtists && getActiveSearchGenre() === 'all';

  el.suggestionsBox.innerHTML = results
    .map((song, idx) => {
      const isGuessed = state.roundGuessedIds.has(song.id);
      const isHighlighted = !isGuessed && idx === state.highlightedIdx;
      const displayTitle = formatSongTitle(song);
      let displayArtistHtml = escapeHtml(formatSongArtist(song));
      if (song._albumHit && song.album) {
        displayArtistHtml = `${displayArtistHtml} · ${icon('disc', 11)} ${escapeHtml(formatSongAlbum(song))}`;
      } else if (typedAscii && state.scriptMode === 'cyrillic' && song.titleLatin && song.titleLatin !== song.title) {
        // Helpful bilingual hint if user searched in Latin while display is Cyrillic
        displayArtistHtml = `${displayArtistHtml} · ${escapeHtml(song.titleLatin)}`;
      }
      const genreMeta = showGenreBadge ? GENRES.find((g) => g.id === song.genre) : null;
      const genreTagHtml = genreMeta
        ? `<span class="suggestion-genre-tag">${escapeHtml(getLabel(genreMeta, state.uiLang))}</span>`
        : '';
      const guessedTagHtml = isGuessed
        ? `<span class="suggestion-guessed-tag">${escapeHtml(guessedLabel)}</span>`
        : '';
      const tagsHtml = genreTagHtml || guessedTagHtml
        ? `<span class="suggestion-tags">${genreTagHtml}${guessedTagHtml}</span>`
        : '';
      return `
        <button
          type="button"
          class="suggestion-item ${isGuessed ? 'is-guessed' : ''} ${isHighlighted ? 'is-highlighted' : ''}"
          data-idx="${idx}"
          role="option"
          aria-disabled="${isGuessed ? 'true' : 'false'}"
        >
          <span class="suggestion-main">
            <span class="suggestion-title">${escapeHtml(displayTitle)}</span>
            <span class="suggestion-artist">${displayArtistHtml}</span>
          </span>
          ${tagsHtml}
        </button>`;
    })
    .join('');

  el.suggestionsBox.hidden = false;
}

function selectSuggestion(song) {
  if (!song || state.roundGuessedIds.has(song.id)) return;
  state.selectedSuggestion = song;
  el.trackInput.value = `${formatSongTitle(song)} — ${formatSongArtist(song)}`;
  el.searchClearBtn.hidden = false;
  closeSuggestions();
  renderActionBtn();
}

function clearSearchInput() {
  state.selectedSuggestion = null;
  el.trackInput.value = '';
  el.searchClearBtn.hidden = true;
  closeSuggestions();
  renderActionBtn();
}

/* ================= ROUND LIFECYCLE & GAMEPLAY ================= */

function getPrefetchKey(genre, era, yearFrom, yearTo, difficulty, artists = [], excludeGenres = []) {
  const artistPart = Array.isArray(artists) && artists.length > 0
    ? [...artists].map((a) => normalizeArtistKey(a)).sort().join(',')
    : '';
  const exPart = (!artistPart && (!genre || genre === 'all') && Array.isArray(excludeGenres) && excludeGenres.length > 0)
    ? [...excludeGenres].sort().join(',')
    : '';
  const yearPart = yearFrom != null && yearTo != null ? `${yearFrom}-${yearTo}` : '';
  return `${genre || 'all'}|${era || 'any'}|${yearPart}|${difficulty || 1}|${artistPart}|${exPart}`;
}

function prefetchNextRound(targetDifficulty) {
  if (state.isDailyMode) return;
  const diff = Number(targetDifficulty) || state.difficulty;
  const activeExGenres = state.genre === 'all' && state.selectedArtists.length === 0 ? state.excludedGenres : [];
  const matchedEra = yearSlider.getMatchedEraPresetId();
  const key = getPrefetchKey(state.genre, matchedEra, state.yearFrom, state.yearTo, diff, state.selectedArtists, activeExGenres);
  if (state.prefetchedRound && state.prefetchedRound.key === key) return;

  const seq = ++state.prefetchSeq;
  const reqBody = {
    genre: state.genre,
    era: matchedEra,
    yearFrom: state.yearFrom,
    yearTo: state.yearTo,
    difficulty: diff,
    artists: state.selectedArtists,
    excludeGenres: activeExGenres,
    excludeIds: state.playedIds
  };

  const promise = (async () => {
    try {
      const res = await fetch('/api/round', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqBody)
      });
      if (!res.ok) return null;
      const roundData = await res.json();
      if (seq !== state.prefetchSeq || !roundData?.song?.id) return null;
      // Quietly decode audio buffer in background without disturbing the reveal preview
      audio.prefetchAudio({
        songId: roundData.song.id,
        audioUrl: roundData.audioUrl,
        directPreviewUrl: roundData.directPreviewUrl,
        difficulty: diff,
        clipSeed: typeof roundData.clipSeed === 'number' ? roundData.clipSeed : null
      }).catch(() => {});
      return roundData;
    } catch {
      return null;
    }
  })();

  state.prefetchedRound = { key, promise };
}

async function startNewRound({ challengeId = null, challengeSeed = null } = {}) {
  if (party?.isOpen()) await party.close({ silent: true });
  const loadSeq = ++state.roundLoadSeq;
  timeline.resetScrubVisuals();
  audio.stop();
  state.isDailyMode = false;
  state.dailyPack = null;
  state.dailyMeta = null;
  state.dailyBenchmarks = {};
  el.body.classList.remove('mode-daily');
  el.html.setAttribute('data-difficulty', String(state.difficulty));
  state.roundOver = false;
  state.audioReady = false;
  state.stageIdx = 0;
  state.roundGuessedIds = new Set();
  state.roundAttempts = [];
  state.isChallengeRound = Boolean(challengeId);

  clearSearchInput();
  updateSearchPlaceholder();
  renderSelectsAndChips();
  renderModeBanner();
  renderDiscoverCards();
  el.resultPanel.hidden = true;
  el.gameControls.hidden = false;
  el.feedbackHint.classList.remove('is-miss', 'is-close');
  setFeedbackHint(challengeId ? t().challengeBanner : '', challengeId ? 'target' : '');

  timeline.renderTimeline();
  renderActionBtn();
  renderPlayButtonIcon(false, true);

  try {
    const activeExGenres = state.genre === 'all' && state.selectedArtists.length === 0 ? state.excludedGenres : [];
    const matchedEra = yearSlider.getMatchedEraPresetId();
    const wantKey = getPrefetchKey(state.genre, matchedEra, state.yearFrom, state.yearTo, state.difficulty, state.selectedArtists, activeExGenres);
    let roundData = null;

    // Consume matching prefetched round if available for zero-wait Next transitions
    if (!challengeId && state.prefetchedRound && state.prefetchedRound.key === wantKey) {
      const pending = state.prefetchedRound.promise;
      state.prefetchedRound = null;
      roundData = await pending;
      if (loadSeq !== state.roundLoadSeq) return;
    } else {
      state.prefetchSeq += 1;
      state.prefetchedRound = null;
    }

    if (!roundData) {
      const res = await fetch('/api/round', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          genre: state.genre,
          era: matchedEra,
          yearFrom: state.yearFrom,
          yearTo: state.yearTo,
          difficulty: state.difficulty,
          artists: state.selectedArtists,
          excludeGenres: activeExGenres,
          excludeIds: state.playedIds,
          challengeId,
          clipSeed: challengeSeed
        })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      roundData = await res.json();
      // Discard stale response if user switched genre/difficulty/rerolled mid-load
      if (loadSeq !== state.roundLoadSeq) return;
    }
    state.currentRound = roundData;

    if (roundData.song?.id) {
      state.playedIds.push(roundData.song.id);
      if (state.playedIds.length > 90) state.playedIds.shift();
      savePrefs();
    }

    const ok = await audio.loadRoundAudio({
      songId: roundData.song.id,
      audioUrl: roundData.audioUrl,
      directPreviewUrl: roundData.directPreviewUrl,
      difficulty: state.difficulty,
      clipSeed: typeof roundData.clipSeed === 'number' ? roundData.clipSeed : null
    });
    if (loadSeq !== state.roundLoadSeq) return;

    state.audioReady = ok;
    renderPlayButtonIcon(false, false);
  } catch (err) {
    if (loadSeq !== state.roundLoadSeq) return;
    console.error('[Round Load Error]', err);
    renderPlayButtonIcon(false, false);
    el.feedbackHint.textContent = 'Could not load audio track — press Reroll to try again.';
  }
}

function populateResultCardUI(song, { didWin, usedSec, isDailyRevisit = false, partyRoom = null, partyMe = null } = {}) {
  const dict = t();
  el.gameControls.hidden = true;
  el.resultPanel.hidden = false;
  el.resultPanel.classList.toggle('is-loss', !didWin);

  if (partyRoom) {
    el.resultEyebrow.hidden = false;
    el.resultEyebrow.textContent = partyRoom.status === 'finished'
      ? dict.partyFinalTrack
      : dict.partyRoundOf(partyRoom.roundIndex + 1, partyRoom.totalRounds);
  } else if (isDailyRevisit) {
    el.resultEyebrow.hidden = false;
    el.resultEyebrow.textContent = dict.dailyAlreadyPlayed;
  } else {
    el.resultEyebrow.hidden = didWin;
    el.resultEyebrow.textContent = dict.itWas;
  }

  const fallbackCover = `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300"><rect width="300" height="300" fill="#18221a"/><circle cx="150" cy="150" r="88" fill="none" stroke="#19df70" stroke-width="6" opacity="0.5"/><circle cx="150" cy="150" r="24" fill="#19df70" opacity="0.7"/></svg>`
  )}`;
  el.resultCoverImg.src = song.coverUrl || fallbackCover;
  el.resultCoverImg.onerror = () => {
    el.resultCoverImg.src = fallbackCover;
  };

  el.resultTitle.textContent = formatSongTitle(song);
  const isSingleYearFilter = !state.isDailyMode && state.yearFrom !== null && state.yearTo !== null && state.yearFrom === state.yearTo;
  const activateBonusYear = Boolean(
    didWin &&
    !isDailyRevisit &&
    !partyRoom &&
    !isSingleYearFilter &&
    state.bonusYearEnabled &&
    Number.isInteger(song?.year) &&
    song.year >= 1950
  );
  bonusYear.setupSolo(song, activateBonusYear);
  if (partyRoom) {
    bonusYear.renderPartyIn(el.bonusYearBox, partyRoom, partyMe);
  }
  bonusYear.renderResultMeta(song);

  el.resultListenLink.href = buildSpotifyUrl(song);
  el.resultListenText.textContent = dict.listenOnSpotify;

  if (el.resultYoutubeLink && song.youtubeId && song.youtubeViews > 0) {
    el.resultYoutubeLink.hidden = false;
    el.resultYoutubeLink.href = `https://www.youtube.com/watch?v=${encodeURIComponent(song.youtubeId)}`;
    el.resultYoutubeText.textContent = dict.youtubeViewsPill(formatCompactViews(song.youtubeViews));
  } else if (el.resultYoutubeLink) {
    el.resultYoutubeLink.hidden = true;
  }

  resetReportUI(song.id);

  if (partyRoom) {
    const isHost = partyRoom.hostId === partyRoom.youId;
    if (partyMe?.guessed) {
      el.resultStamp.textContent = `${dict.guessedIn(partyMe.guessedAtSec)} +${partyMe.roundPoints}`;
    } else if (partyMe?.artistPoints > 0) {
      el.resultPanel.classList.remove('is-loss');
      el.resultStamp.innerHTML = `${icon('target', 14)}<span>${escapeHtml(dict.partyArtistStamp(partyMe.artistPoints))}</span>`;
    } else {
      el.resultStamp.textContent = dict.lostStamp;
    }
    const myRank = partyRoom.players.findIndex((p) => p.id === partyRoom.youId) + 1;
    if (myRank > 0 && partyMe) {
      el.resultStreakPill.hidden = false;
      el.resultStreakTxt.textContent = `#${myRank} · ${partyMe.score} pts`;
    } else {
      el.resultStreakPill.hidden = true;
    }
    if (el.dailyBenchmarkCard) {
      el.dailyBenchmarkCard.hidden = true;
      el.dailyBenchmarkCard.innerHTML = '';
    }
    if (el.dailyGenreBar) {
      el.dailyGenreBar.hidden = true;
      el.dailyGenreBar.innerHTML = '';
    }
    el.challengeBtnTxt.textContent = dict.partyLeaveBtn;
    const showRematch = Boolean(isHost && partyRoom.status === 'finished');
    if (el.partyRematchBtn) el.partyRematchBtn.hidden = !showRematch;
    el.nextRoundBtn.classList.toggle('result-btn--secondary', showRematch);
    el.nextRoundBtn.classList.toggle('result-btn--primary', !showRematch);

    if (partyRoom.status === 'year_bonus') {
      el.nextRoundBtn.disabled = true;
      const fallbackDur = partyRoom.yearBonusDurationMs || (partyRoom.settings?.stageDurationSec || 25) * 1000;
      const remSec = Math.max(1, Math.ceil(((partyRoom.yearBonusEndsAt || Date.now() + fallbackDur) - Date.now()) / 1000));
      el.nextRoundBtnTxt.textContent = dict.partyBonusYearTimerBtn(remSec);
    } else if (isHost && partyRoom.status === 'finished') {
      const remMs = Math.max(0, (partyRoom.lobbyUnlockAt || 0) - (partyRoom.serverNow || Date.now()));
      if (remMs > 0) {
        const waitSec = Math.ceil(remMs / 1000);
        el.nextRoundBtn.disabled = true;
        el.nextRoundBtnTxt.textContent = dict.partyPlayAgainIn(waitSec);
        if (el.partyRematchBtn) el.partyRematchBtn.disabled = true;
        if (el.partyRematchBtnTxt) el.partyRematchBtnTxt.textContent = dict.partyRematchIn(waitSec);
      } else {
        el.nextRoundBtn.disabled = false;
        el.nextRoundBtnTxt.textContent = dict.partyPlayAgain;
        if (el.partyRematchBtn) el.partyRematchBtn.disabled = false;
        if (el.partyRematchBtnTxt) el.partyRematchBtnTxt.textContent = dict.partyRematchBtn;
      }
    } else {
      el.nextRoundBtn.disabled = !isHost;
      if (isHost) {
        el.nextRoundBtnTxt.textContent = dict.partyNextRound;
      } else {
        el.nextRoundBtnTxt.textContent = partyRoom.status === 'finished' ? dict.partyWaitingHost : dict.partyNextIn(9);
      }
    }
    return;
  }

  if (el.partyRematchBtn) el.partyRematchBtn.hidden = true;
  el.nextRoundBtn.classList.remove('result-btn--secondary');
  el.nextRoundBtn.classList.add('result-btn--primary');
  el.nextRoundBtn.disabled = false;

  if (didWin) {
    el.resultStamp.textContent = dict.guessedIn(usedSec);
    if (state.isDailyMode) {
      const ds = state.dailyStore.streak || 0;
      el.resultStreakPill.hidden = ds <= 0;
      el.resultStreakTxt.textContent = `${dict.dailyStreakLbl}: ${ds}`;
    } else {
      el.resultStreakPill.hidden = false;
      el.resultStreakTxt.textContent = dict.inARow(state.streak);
    }
  } else {
    el.resultStamp.textContent = dict.lostStamp;
    el.resultStreakPill.hidden = true;
  }

  daily.renderBenchmarkCard();
  daily.renderGenreBar();
  updateNextButtonLabel();
  el.challengeBtnTxt.textContent = state.isDailyMode ? dict.dailyShareBtn : dict.challengeFriend;
}

function showCompletedDailyRecord(record, freshSong) {
  timeline.resetScrubVisuals();
  state.roundOver = true;
  state.roundEndedAt = performance.now();
  state.lastRoundWon = Boolean(record.won);
  state.lastUsedSec = record.usedSec;
  const song = freshSong || record;
  populateResultCardUI(song, { didWin: record.won, usedSec: record.usedSec, isDailyRevisit: true });
}

async function handleActionClick() {
  if (party?.isInMatch()) {
    const room = party.getRoom();
    const me = room?.players?.find((p) => p.id === room.youId);
    if (!room || room.status !== 'playing' || me?.spectating || me?.guessed || me?.outOfGuesses) return;

    if (state.selectedSuggestion) {
      const guessedSong = state.selectedSuggestion;
      const submittedStageSec = room.stageSec;
      const submittedNextSec = room.stageSecs?.[room.stageIdx + 1] ?? null;
      clearSearchInput();
      el.actionBtn.disabled = true;
      try {
        const out = await party.submitGuess(guessedSong);
        if (out?.correct) {
          fireConfetti(el.confetti, DIFF_ACCENT_HEX[room.roundDifficulty || room.settings?.difficulty || 1] || '#19df70', { festive: state.christmasTheme });
        } else if (out?.limitReached) {
          el.feedbackHint.classList.remove('is-close');
          el.feedbackHint.classList.add('is-miss');
          setFeedbackHint(t().partyGuessLimitReached, 'lock');
        } else if (out?.alreadyTried) {
          // Song already attempted earlier this round
        } else if (out) {
          state.roundGuessedIds.add(guessedSong.id);
          const shakeCls = out.sameArtist ? 'shake-close' : 'shake';
          el.searchField.classList.remove('shake', 'shake-close');
          void el.searchField.offsetWidth;
          el.searchField.classList.add(shakeCls);
          el.feedbackHint.classList.toggle('is-close', Boolean(out.sameArtist));
          el.feedbackHint.classList.toggle('is-miss', !out.sameArtist);
          if (out.enteredReveal) {
            el.feedbackHint.classList.remove('is-miss', 'is-close');
            setFeedbackHint('');
          } else if (out.advancedStage && out.nextStageSec) {
            setFeedbackHint(
              out.sameArtist
                ? t().partyRightArtistUnlock(out.artistPoints || 0, out.nextStageSec)
                : t().partyOutOfGuessesUnlock(submittedStageSec, out.nextStageSec),
              out.sameArtist ? 'target' : 'lock'
            );
          } else if (out.outOfGuesses) {
            if (out.sameArtist && submittedNextSec) {
              setFeedbackHint(t().partyRightArtistLocked(out.artistPoints || 0, submittedNextSec), 'target');
            } else if (out.sameArtist) {
              setFeedbackHint(
                out.artistPoints > 0 ? t().partyRightArtistPts(out.artistPoints) : t().partyRightArtist,
                'target'
              );
            } else {
              el.feedbackHint.classList.remove('is-miss', 'is-close');
              setFeedbackHint('');
            }
          } else if (out.sameArtist) {
            setFeedbackHint(
              out.artistPoints > 0 ? t().partyRightArtistPts(out.artistPoints) : t().partyRightArtist,
              'target'
            );
          } else if (typeof out.guessesRemaining === 'number') {
            setFeedbackHint(t().partyWrongGuessLeft(out.guessesRemaining));
          } else {
            setFeedbackHint(t().partyWrongGuess);
          }
        }
      } catch {}
      renderActionBtn();
      return;
    }

    if (!me?.skippedStage) {
      el.actionBtn.disabled = true;
      try { await party.voteSkip(); } catch {}
      renderActionBtn();
    }
    return;
  }

  if (state.roundOver || !state.currentRound) return;

  // If user selected a track -> evaluate Guess
  if (state.selectedSuggestion) {
    const guessedSong = state.selectedSuggestion;
    const won = isMatchingTrack(guessedSong, state.currentRound.song);
    if (won) {
      finishRound(true);
    } else {
      state.roundGuessedIds.add(guessedSong.id);
      const sameArtist = isMatchingArtist(guessedSong, state.currentRound.song);
      advanceOrLose(true, { sameArtist });
    }
    return;
  }

  // Otherwise -> Skip (or Give Up on final stage)
  advanceOrLose(false);
}

function advanceOrLose(wasWrongGuess, { sameArtist = false } = {}) {
  audio.stop();
  const stages = getActiveStages();
  state.roundAttempts.push(wasWrongGuess ? (sameArtist ? 'close' : 'wrong') : 'skip');

  if (wasWrongGuess) {
    const shakeCls = sameArtist ? 'shake-close' : 'shake';
    el.searchField.classList.remove('shake', 'shake-close');
    void el.searchField.offsetWidth; // trigger reflow
    el.searchField.classList.add(shakeCls);
    clearSearchInput();
  }

  if (state.stageIdx >= stages.length - 1) {
    clearSearchInput();
    finishRound(false);
    return;
  }

  state.stageIdx += 1;
  const nextSec = getCurrentStageSec();
  timeline.renderTimeline();
  renderActionBtn();

  if (wasWrongGuess) {
    el.feedbackHint.classList.toggle('is-close', sameArtist);
    el.feedbackHint.classList.toggle('is-miss', !sameArtist);
    setFeedbackHint(
      sameArtist ? t().rightArtistUnlock(nextSec) : t().wrongGuessUnlock(nextSec),
      sameArtist ? 'target' : ''
    );
  } else {
    el.feedbackHint.classList.remove('is-miss', 'is-close');
    setFeedbackHint('');
  }
}

function getNextCycledDifficulty(diff = state.difficulty) {
  return (Number(diff) % 5) + 1;
}

function updateNextButtonLabel() {
  const dict = t();
  if (state.isDailyMode) {
    const nextD = daily.getNextUnplayedDiff(state.dailyDiff);
    if (nextD) {
      const nextMeta = DIFFICULTIES.find((d) => d.id === nextD);
      el.nextRoundBtnTxt.textContent = dict.nextWithDiff(nextMeta ? getLabel(nextMeta, state.uiLang) : '');
    } else {
      el.nextRoundBtnTxt.textContent = dict.dailyExit;
    }
    return;
  }
  if (!state.lastRoundWon) {
    el.nextRoundBtnTxt.textContent = dict.tryAgain;
    return;
  }
  if (state.autoCycleDifficulty) {
    const nextDiff = getNextCycledDifficulty(state.difficulty);
    const nextMeta = DIFFICULTIES.find((d) => d.id === nextDiff);
    el.nextRoundBtnTxt.textContent = dict.nextWithDiff(nextMeta ? getLabel(nextMeta, state.uiLang) : '');
  } else {
    el.nextRoundBtnTxt.textContent = dict.next;
  }
}

function finishRound(didWin) {
  timeline.resetScrubVisuals();
  state.roundOver = true;
  state.roundEndedAt = performance.now();
  state.lastRoundWon = Boolean(didWin);
  audio.stop();

  const song = state.currentRound.song;
  const usedSec = getCurrentStageSec();
  state.lastUsedSec = usedSec;

  if (didWin) {
    state.roundAttempts.push('win');
    state.streak += 1;
    state.totalWins += 1;
    if (state.streak > state.bestStreak) {
      state.bestStreak = state.streak;
    }
    fireConfetti(el.confetti, DIFF_ACCENT_HEX[state.isDailyMode ? state.dailyDiff : state.difficulty] || '#19df70', { festive: state.christmasTheme });
  } else {
    state.streak = 0;
  }
  savePrefs();
  renderStatsAndStreak();

  // Persist per-genre stats & recent rounds history
  recordRoundOutcome(state.statsStore, {
    song,
    won: didWin,
    usedSec,
    stageIdx: state.stageIdx,
    stagesCount: getActiveStages().length,
    mode: state.isDailyMode ? 'daily' : (state.selectedArtists.length > 0 ? 'artist' : 'free')
  });

  // Persist Daily Challenge tier result & streak if playing Daily
  if (state.isDailyMode && state.dailyMeta) {
    saveDailyOutcome(state.dailyStore, {
      dateKey: state.dailyMeta.dateKey,
      dayNumber: state.dailyMeta.dayNumber,
      genre: state.dailyMeta.genre,
      difficulty: state.dailyDiff,
      won: didWin,
      usedSec,
      attempts: state.roundAttempts,
      song
    });
    daily.submitBenchmarkOutcome({
      dateKey: state.dailyMeta.dateKey,
      genre: state.dailyMeta.genre,
      difficulty: state.dailyDiff,
      won: didWin,
      stageIdx: daily.stageSecToBenchIndex(usedSec),
      usedSec
    });
    applyThemeAndPrefsUI();
    daily.prefetchNextTierAudio(state.dailyDiff);
  }

  // Clear ?c= query param from address bar once completed so Next plays fresh tracks
  if (state.isChallengeRound && window.history.replaceState) {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('c');
    cleanUrl.searchParams.delete('d');
    cleanUrl.searchParams.delete('s');
    window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search);
  }

  populateResultCardUI(song, { didWin, usedSec, isDailyRevisit: false });

  // Celebrate / reveal by playing full preview snippet automatically
  audio.playFullPreview();

  // Quietly preload the next round + decoded audio buffer for instant "Next" transitions
  if (!state.isDailyMode) {
    const predictedNextDiff = (didWin && state.autoCycleDifficulty)
      ? getNextCycledDifficulty(state.difficulty)
      : state.difficulty;
    prefetchNextRound(predictedNextDiff);
  }
}

/* ================= REPORT TRACK ================= */

function resetReportUI(songId) {
  if (!el.reportBox || !el.reportTrackBtn) return;
  const dict = t();
  state.reportReason = 'wrong_youtube';
  el.reportBox.hidden = true;
  el.reportTrackBtn.classList.remove('is-open');
  el.reportStatusMsg.hidden = true;
  el.reportStatusMsg.textContent = '';
  el.reportNoteInput.value = '';
  el.reportNoteInput.placeholder = dict.reportNotePlaceholder;

  el.reportReasonRow?.querySelectorAll('.report-reason-chip').forEach((chip) => {
    chip.classList.toggle('is-active', chip.dataset.reason === state.reportReason);
  });

  const alreadySent = Boolean(songId && state.reportedSongIds.has(songId));
  el.reportTrackBtn.classList.toggle('is-sent', alreadySent);
  el.reportTrackBtnTxt.textContent = alreadySent ? dict.reportSent : dict.reportBtn;
  el.reportSubmitBtn.disabled = alreadySent;
}

async function submitTrackReport() {
  const song = state.currentRound?.song;
  if (!song || !song.id || state.reportedSongIds.has(song.id)) return;
  const dict = t();
  el.reportSubmitBtn.disabled = true;
  el.reportStatusMsg.hidden = true;
  try {
    const res = await fetch('/api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        songId: song.id,
        reason: state.reportReason,
        note: el.reportNoteInput.value.trim()
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || dict.reportError);
    state.reportedSongIds.add(song.id);
    el.reportStatusMsg.textContent = dict.reportSent;
    el.reportStatusMsg.hidden = false;
    el.reportTrackBtn.classList.add('is-sent');
    el.reportTrackBtn.classList.remove('is-open');
    el.reportTrackBtnTxt.textContent = dict.reportSent;
    setTimeout(() => {
      if (state.currentRound?.song?.id === song.id && el.reportBox) {
        el.reportBox.hidden = true;
      }
    }, 1100);
  } catch (err) {
    el.reportStatusMsg.textContent = err.message || dict.reportError;
    el.reportStatusMsg.hidden = false;
    el.reportSubmitBtn.disabled = false;
  }
}

function isAnyModalOpen() {
  return artistModal.isOpen() || statsModal.isOpen();
}

function renderPartyGuessesUI(room, me) {
  if (!el.partyGuessesBar || !el.partyGuessedBanner || !el.searchBarRow) return;
  const dict = t();
  if (!party?.isInMatch() || !room || room.status !== 'playing' || !me) {
    el.partyGuessesBar.hidden = true;
    el.partyGuessesBar.innerHTML = '';
    el.partyGuessedBanner.classList.remove('is-locked', 'is-spectating');
    bonusYear.clearParty(el.partyBonusYearBox);
    return;
  }

  if (me.spectating) {
    closeSuggestions();
    bonusYear.clearParty(el.partyBonusYearBox);
    el.partyGuessesBar.hidden = true;
    el.partyGuessesBar.innerHTML = '';
    el.searchBarRow.hidden = true;
    el.partyGuessedBanner.hidden = false;
    el.partyGuessedBanner.classList.remove('is-locked');
    el.partyGuessedBanner.classList.add('is-spectating');
    el.partyGuessedBanner.innerHTML = `
      ${icon('eye', 14)}
      <span>${escapeHtml(dict.partySpectatorBanner)}</span>
      <button type="button" class="party-mini-btn party-spec-join-btn" data-party-unspectate="1">${escapeHtml(dict.partyJoinGameBtn)}</button>`;
    return;
  }

  el.partyGuessedBanner.classList.remove('is-spectating');

  if (me.guessed) {
    el.partyGuessesBar.hidden = true;
    el.partyGuessesBar.innerHTML = '';
    el.searchBarRow.hidden = true;
    el.partyGuessedBanner.hidden = false;
    el.partyGuessedBanner.classList.remove('is-locked');
    const streakSuffix = (me.streak || 0) >= 2 && (me.streakBonus || 0) > 0
      ? ` · ${icon('flame', 13)}<span>${escapeHtml(dict.partyStreakBonus(me.streak, me.streakBonus))}</span>`
      : '';
    el.partyGuessedBanner.innerHTML = `<span>${escapeHtml(dict.partyGuessedWait(me.guessedAtSec, me.roundPoints))}</span>${streakSuffix}`;
    bonusYear.renderPartyIn(el.partyBonusYearBox, room, me);
    return;
  }

  bonusYear.clearParty(el.partyBonusYearBox);

  const max = me.stageGuessesMax ?? room.stageMaxGuesses ?? (room.stageIdx === 0 ? 2 : 3);
  const used = Math.min(max, me.stageGuessesUsed ?? 0);
  const rem = Math.max(0, max - used);

  if (me.outOfGuesses || rem <= 0) {
    closeSuggestions();
    el.partyGuessesBar.hidden = true;
    el.partyGuessesBar.innerHTML = '';
    el.searchBarRow.hidden = true;
    el.partyGuessedBanner.hidden = false;
    el.partyGuessedBanner.classList.add('is-locked');
    const stageList = room.stageSecs || [0.1, 0.5, 2, 8, 15];
    const nextSec = stageList[room.stageIdx + 1];
    const lockedTxt = nextSec != null
      ? dict.partyOutOfGuessesNext(room.stageSec, nextSec)
      : dict.partyOutOfGuessesFinal;
    el.partyGuessedBanner.innerHTML = `${icon('lock', 14)}<span>${escapeHtml(lockedTxt)}</span>`;
    return;
  }

  el.searchBarRow.hidden = false;
  el.partyGuessedBanner.hidden = true;
  el.partyGuessedBanner.classList.remove('is-locked');

  const pipsHtml = Array.from({ length: max }, (_, idx) => {
    const isUsed = idx >= rem;
    return `<span class="party-guess-pip${isUsed ? ' is-used' : ''}" aria-hidden="true"></span>`;
  }).join('');
  el.partyGuessesBar.classList.toggle('is-last', rem === 1);
  el.partyGuessesBar.innerHTML = `
    <span class="party-guess-pips">${pipsHtml}</span>
    <span class="party-guesses-label">${escapeHtml(dict.partyGuessesLeft(rem, max))}</span>`;
  el.partyGuessesBar.hidden = false;
}

function handlePartySyncState(room, meta = {}) {
  const dict = t();
  if (meta.enteredParty || (party?.isOpen() && state.isDailyMode)) {
    clearDailyModeState();
  }
  syncModeButtons();

  // Entry or Lobby -> #partyStagePanel owns the spotlight stage
  if (!room || room.status === 'lobby') {
    el.gameControls.hidden = true;
    el.resultPanel.hidden = true;
    if (el.partyGuessesBar) {
      el.partyGuessesBar.hidden = true;
      el.partyGuessesBar.innerHTML = '';
    }
    if (el.partyGuessedBanner) {
      el.partyGuessedBanner.hidden = true;
      el.partyGuessedBanner.classList.remove('is-locked', 'is-spectating');
    }
    if (el.partyRematchBtn) el.partyRematchBtn.hidden = true;
    el.nextRoundBtn.classList.remove('result-btn--secondary');
    el.nextRoundBtn.classList.add('result-btn--primary');
    bonusYear.clearParty(el.partyBonusYearBox);
    state.partyYearDraft = null;
    if (el.searchBarRow) el.searchBarRow.hidden = false;
    el.nextRoundBtn.disabled = false;
    syncDifficultyIndicators();
    renderModeBanner();
    return;
  }

  const me = meta.me || room.players.find((p) => p.id === room.youId);
  syncDifficultyIndicators();

  if (room.status === 'loading') {
    state.roundOver = false;
    state.audioReady = false;
    state.stageIdx = 0;
    if (meta.roundChanged || meta.statusChanged) {
      state.roundGuessedIds = new Set();
      state.partyYearDraft = null;
      timeline.resetScrubVisuals();
      clearSearchInput();
    }
    el.resultPanel.hidden = true;
    el.gameControls.hidden = false;
    if (el.partyGuessesBar) {
      el.partyGuessesBar.hidden = true;
      el.partyGuessesBar.innerHTML = '';
    }
    if (el.partyGuessedBanner) {
      el.partyGuessedBanner.hidden = true;
      el.partyGuessedBanner.classList.remove('is-locked');
    }
    bonusYear.clearParty(el.partyBonusYearBox);
    if (el.searchBarRow) el.searchBarRow.hidden = false;
    el.feedbackHint.classList.remove('is-miss', 'is-close');
    el.feedbackHint.textContent = dict.partySyncing(room.readyCount || 0, room.activeCount || 1);
    timeline.renderTimeline();
    renderActionBtn();
    renderPlayButtonIcon(false, true);
    updateSearchPlaceholder();
    renderModeBanner();
    return;
  }

  if (room.status === 'playing') {
    state.roundOver = false;
    state.audioReady = party.isAudioReady();
    state.stageIdx = room.stageIdx;
    if (meta.roundChanged) {
      state.roundGuessedIds = new Set();
      timeline.resetScrubVisuals();
      clearSearchInput();
    }
    el.resultPanel.hidden = true;
    el.gameControls.hidden = false;

    renderPartyGuessesUI(room, me);
    if (me?.guessed || me?.spectating) {
      el.feedbackHint.classList.remove('is-miss', 'is-close');
      el.feedbackHint.textContent = '';
    } else if (meta.statusChanged || meta.stageChanged) {
      el.feedbackHint.classList.remove('is-miss', 'is-close');
      el.feedbackHint.textContent = '';
      if (!me?.outOfGuesses && window.innerWidth > 760) el.trackInput?.focus();
    }

    renderPlayButtonIcon(audio.isPlaying, !party.isAudioReady());
    timeline.renderTimeline();
    renderActionBtn();
    updateSearchPlaceholder();
    renderModeBanner();
    return;
  }

  if (room.status === 'year_bonus') {
    if (el.partyGuessesBar) {
      el.partyGuessesBar.hidden = true;
      el.partyGuessesBar.innerHTML = '';
    }
    if (el.partyGuessedBanner) {
      el.partyGuessedBanner.hidden = true;
      el.partyGuessedBanner.classList.remove('is-locked');
    }
    bonusYear.clearParty(el.partyBonusYearBox);
    state.roundOver = true;
    state.roundEndedAt = performance.now();
    state.audioReady = party.isAudioReady();
    if (room.revealSong) {
      state.currentRound = { song: room.revealSong, audioUrl: room.audioUrl };
    }
    if (meta.statusChanged || meta.roundChanged) {
      if (room.revealSong) {
        populateResultCardUI(room.revealSong, {
          didWin: Boolean(me?.guessed),
          usedSec: me?.guessedAtSec || 0,
          partyRoom: room,
          partyMe: me
        });
      }
    } else {
      bonusYear.renderPartyIn(el.bonusYearBox, room, me);
      if (me) {
        if (me.guessed) {
          el.resultStamp.textContent = `${dict.guessedIn(me.guessedAtSec)} +${me.roundPoints}`;
        }
        const myRank = room.players.findIndex((p) => p.id === room.youId) + 1;
        if (myRank > 0) {
          el.resultStreakPill.hidden = false;
          el.resultStreakTxt.textContent = `#${myRank} · ${me.score} pts`;
        }
      }
    }
    if (meta.statusChanged || meta.roundChanged || meta.hostChanged) {
      renderModeBanner();
    }
    return;
  }

  if (room.status === 'reveal' || room.status === 'finished') {
    if (el.partyGuessesBar) {
      el.partyGuessesBar.hidden = true;
      el.partyGuessesBar.innerHTML = '';
    }
    bonusYear.clearParty(el.partyBonusYearBox);
    state.roundOver = true;
    state.roundEndedAt = performance.now();
    state.audioReady = party.isAudioReady();
    if (room.revealSong) {
      state.currentRound = { song: room.revealSong, audioUrl: room.audioUrl };
    }
    if (meta.statusChanged || meta.roundChanged || meta.hostChanged) {
      if (room.revealSong) {
        populateResultCardUI(room.revealSong, {
          didWin: Boolean(me?.guessed),
          usedSec: me?.guessedAtSec || 0,
          partyRoom: room,
          partyMe: me
        });
      }
      if (room.status === 'finished' && room.players[0]?.id === room.youId && room.players[0]?.score > 0) {
        const winDiff = room.roundDifficulty || room.settings?.difficulty || 1;
        fireConfetti(el.confetti, DIFF_ACCENT_HEX[winDiff] || '#19df70', { festive: state.christmasTheme });
      }
    } else {
      bonusYear.renderPartyIn(el.bonusYearBox, room, me);
      if (me) {
        const myRank = room.players.findIndex((p) => p.id === room.youId) + 1;
        if (myRank > 0) {
          el.resultStreakPill.hidden = false;
          el.resultStreakTxt.textContent = `#${myRank} · ${me.score} pts`;
        }
      }
    }
    renderModeBanner();
  }
}

/* ================= EVENT LISTENERS ================= */

function openDrawer(open) {
  if (open && window.innerWidth > 1120) return;
  el.drawerBackdrop.hidden = !open;
  el.menuDrawer.classList.toggle('is-open', open);
}

function wirePlaybackAndKeyboardEvents() {
  // Unlock Web Audio on first user gesture (crucial for iOS Safari 0.1s clips)
  const unlockOnce = () => {
    audio.unlockOnGesture();
    window.removeEventListener('pointerdown', unlockOnce);
    window.removeEventListener('touchstart', unlockOnce);
    window.removeEventListener('keydown', unlockOnce);
  };
  window.addEventListener('pointerdown', unlockOnce, { passive: true });
  window.addEventListener('touchstart', unlockOnce, { passive: true });
  window.addEventListener('keydown', unlockOnce, { passive: true });

  window.addEventListener('resize', () => {
    updateSearchPlaceholder();
    if (window.innerWidth > 1120) openDrawer(false);
    langSwitcher.close();
  });

  // Play snippet button (guard dblclick so rapid mobile taps never trigger browser zoom)
  el.playBtn.addEventListener('dblclick', (e) => e.preventDefault());
  el.playBtn.addEventListener('click', () => {
    if (party?.isInMatch()) {
      const room = party.getRoom();
      if (!room || room.status !== 'playing' || !party.isAudioReady()) return;
      audio.unlockOnGesture();
      audio.playSnippet(room.stageSec);
      return;
    }
    if (!state.audioReady || !state.currentRound) return;
    audio.playSnippet(getCurrentStageSec());
  });

  // Cover preview play/pause on Win/Loss card
  el.coverPreviewBtn.addEventListener('click', () => {
    if (audio.isPlaying) {
      audio.stop();
    } else {
      audio.playFullPreview();
    }
  });

  // Full Keyboard Flow: Space replay (or Ctrl+Space inside search), Enter next, Esc close overlay or skip stage
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (artistModal.isOpen()) {
        artistModal.close();
        return;
      }
      if (statsModal.isOpen()) {
        statsModal.close();
        return;
      }
      if (langSwitcher.isOpen()) {
        langSwitcher.close();
        return;
      }
      if (el.menuDrawer.classList.contains('is-open')) {
        openDrawer(false);
        return;
      }
      if (party?.isOpen() && !party.isInMatch()) {
        party.close();
        return;
      }
      if (el.reportBox && !el.reportBox.hidden) {
        el.reportBox.hidden = true;
        el.reportTrackBtn?.classList.remove('is-open');
        return;
      }
      if (!el.suggestionsBox.hidden) {
        closeSuggestions();
        return;
      }
      if (!party?.isOpen() && !state.roundOver && state.currentRound) {
        const stages = getActiveStages();
        if (state.stageIdx < stages.length - 1) {
          e.preventDefault();
          advanceOrLose(false);
        }
      }
      return;
    }

    if (isAnyModalOpen() || el.menuDrawer.classList.contains('is-open')) return;
    if (party?.isOpen() && !party.isInMatch()) return;

    const activeTag = document.activeElement?.tagName;
    if (
      e.key === 'Enter' &&
      !e.repeat &&
      state.roundOver &&
      !el.nextRoundBtn.disabled &&
      (!el.reportBox || el.reportBox.hidden) &&
      e.target !== el.trackInput &&
      e.target !== el.reportNoteInput &&
      performance.now() - state.roundEndedAt > 350 &&
      activeTag !== 'BUTTON' &&
      activeTag !== 'A' &&
      activeTag !== 'INPUT' &&
      activeTag !== 'SELECT'
    ) {
      e.preventDefault();
      el.nextRoundBtn.click();
      return;
    }

    const isCtrlSpace = e.code === 'Space' && (e.ctrlKey || e.metaKey);
    const isBareSpaceOutsideInput =
      e.code === 'Space' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      document.activeElement !== el.trackInput &&
      activeTag !== 'BUTTON' &&
      activeTag !== 'A' &&
      activeTag !== 'SELECT' &&
      activeTag !== 'INPUT' &&
      activeTag !== 'TEXTAREA' &&
      activeTag !== 'SUMMARY';

    if (isCtrlSpace || isBareSpaceOutsideInput) {
      e.preventDefault();
      if (party?.isInMatch()) {
        const room = party.getRoom();
        if (room?.status === 'year_bonus' || room?.status === 'reveal' || room?.status === 'finished') {
          if (audio.isPlaying) audio.stop();
          else audio.playFullPreview();
        } else if (room?.status === 'playing' && party.isAudioReady()) {
          audio.playSnippet(room.stageSec);
        }
        return;
      }
      if (state.roundOver) {
        if (audio.isPlaying) audio.stop();
        else audio.playFullPreview();
      } else if (state.audioReady && state.currentRound) {
        audio.playSnippet(getCurrentStageSec());
      }
    }
  });
}

function wireSearchAndRoundEvents() {
  el.trackInput.addEventListener('input', () => {
    const val = el.trackInput.value;
    state.selectedSuggestion = null;
    el.searchClearBtn.hidden = val.length === 0;
    renderActionBtn();
    renderSuggestions(val);
  });

  const reopenSuggestionsIfTyped = () => {
    if (el.suggestionsBox.hidden && el.trackInput.value.trim() && !state.selectedSuggestion) {
      renderSuggestions(el.trackInput.value);
    }
  };
  el.trackInput.addEventListener('focus', reopenSuggestionsIfTyped);
  el.trackInput.addEventListener('click', reopenSuggestionsIfTyped);

  function updateHighlightUI() {
    el.suggestionsBox.querySelectorAll('.suggestion-item').forEach((btn, i) => {
      const active = i === state.highlightedIdx && !btn.classList.contains('is-guessed');
      btn.classList.toggle('is-highlighted', active);
      if (active) btn.scrollIntoView({ block: 'nearest' });
    });
  }

  function stepHighlightedSuggestion(delta) {
    const len = state.suggestions.length;
    if (len === 0) return;
    let cur = state.highlightedIdx < 0 ? (delta > 0 ? -1 : 0) : state.highlightedIdx;
    for (let step = 0; step < len; step++) {
      cur = (cur + delta + len) % len;
      if (!state.roundGuessedIds.has(state.suggestions[cur].id)) {
        state.highlightedIdx = cur;
        updateHighlightUI();
        return;
      }
    }
    state.highlightedIdx = -1;
    updateHighlightUI();
  }

  el.trackInput.addEventListener('keydown', (e) => {
    if (!el.suggestionsBox.hidden && state.suggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        stepHighlightedSuggestion(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        stepHighlightedSuggestion(-1);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (state.highlightedIdx >= 0) {
          const pick = state.suggestions[state.highlightedIdx];
          if (pick && !state.roundGuessedIds.has(pick.id)) selectSuggestion(pick);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSuggestions();
        return;
      }
    } else if (e.key === 'Enter' && state.selectedSuggestion) {
      e.preventDefault();
      e.stopPropagation();
      handleActionClick();
    }
  });

  let lastSuggestionPickAt = 0;
  const pickSuggestionBtn = (btn) => {
    if (!btn || btn.classList.contains('is-guessed')) return;
    const now = performance.now();
    if (now - lastSuggestionPickAt < 250) return;
    lastSuggestionPickAt = now;
    const idx = Number(btn.dataset.idx);
    selectSuggestion(state.suggestions[idx]);
  };
  el.suggestionsBox.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') return;
    const btn = e.target.closest('.suggestion-item');
    if (!btn) return;
    e.preventDefault();
    pickSuggestionBtn(btn);
  });
  el.suggestionsBox.addEventListener('click', (e) => {
    const btn = e.target.closest('.suggestion-item');
    if (!btn) return;
    pickSuggestionBtn(btn);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-field-wrap')) {
      closeSuggestions();
    }
  });

  el.searchClearBtn.addEventListener('click', () => {
    clearSearchInput();
    el.trackInput.focus();
  });

  el.actionBtn.addEventListener('click', handleActionClick);

  el.nextRoundBtn.addEventListener('click', async () => {
    if (party?.isInMatch()) {
      el.nextRoundBtn.disabled = true;
      try {
        await party.hostNext();
      } catch {
        el.nextRoundBtn.disabled = false;
      }
      return;
    }
    if (state.isDailyMode) {
      const nextD = daily.getNextUnplayedDiff(state.dailyDiff);
      if (nextD) {
        daily.loadTier(nextD);
      } else {
        daily.exitDailyMode();
      }
      return;
    }
    if (state.lastRoundWon && state.autoCycleDifficulty) {
      state.difficulty = getNextCycledDifficulty(state.difficulty);
      savePrefs();
      applyThemeAndPrefsUI();
    }
    startNewRound();
  });

  el.partyRematchBtn?.addEventListener('click', async () => {
    if (!party?.isInMatch()) return;
    el.partyRematchBtn.disabled = true;
    el.nextRoundBtn.disabled = true;
    try {
      await party.hostRematch();
    } catch {
      el.partyRematchBtn.disabled = false;
      el.nextRoundBtn.disabled = false;
    }
  });

  el.partyGuessedBanner?.addEventListener('click', (e) => {
    if (e.target.closest('[data-party-unspectate]')) {
      party?.toggleSpectate().catch(() => {});
    }
  });

  el.challengeBtn.addEventListener('click', async () => {
    if (party?.isInMatch()) {
      party.leaveToEntry();
      return;
    }
    if (!state.currentRound?.song) return;
    const dict = t();

    if (state.isDailyMode && state.dailyMeta) {
      const { dateKey, dayNumber, genre } = state.dailyMeta;
      const prog = getDailyPackProgress(state.dailyStore, dateKey, genre);
      const gMeta = GENRES.find((g) => g.id === genre);
      const diffLabels = Object.fromEntries(DIFFICULTIES.map((d) => [d.id, getLabel(d, state.uiLang)]));
      const shareUrl = `${window.location.origin}/?daily=${encodeURIComponent(genre || 'all')}`;
      const text = buildDailyPackShareText({
        dayNumber,
        genre,
        genreLabel: gMeta && gMeta.id !== 'all' ? getLabel(gMeta, state.uiLang) : null,
        results: prog.results,
        diffLabels,
        dailyStreak: state.dailyStore.streak || 0,
        url: shareUrl
      });
      await copyTextToClipboard(text);
      el.challengeBtnTxt.textContent = dict.dailyCopied;
      if (state.challengeCopyTimer) clearTimeout(state.challengeCopyTimer);
      state.challengeCopyTimer = setTimeout(() => {
        state.challengeCopyTimer = null;
        el.challengeBtnTxt.textContent = state.isDailyMode ? t().dailyShareBtn : t().challengeFriend;
      }, 2200);
      return;
    }

    const shareUrl = new URL(window.location.origin + '/');
    shareUrl.searchParams.set('c', state.currentRound.song.id);
    shareUrl.searchParams.set('d', String(state.difficulty));
    if (typeof state.currentRound.clipSeed === 'number') {
      shareUrl.searchParams.set('s', state.currentRound.clipSeed.toFixed(6));
    }
    await copyTextToClipboard(shareUrl.toString());
    el.challengeBtnTxt.textContent = dict.linkCopied;
    if (state.challengeCopyTimer) clearTimeout(state.challengeCopyTimer);
    state.challengeCopyTimer = setTimeout(() => {
      state.challengeCopyTimer = null;
      el.challengeBtnTxt.textContent = state.isDailyMode ? t().dailyShareBtn : t().challengeFriend;
    }, 2200);
  });
}

function wireReportAndBannerEvents() {
  el.reportTrackBtn?.addEventListener('click', () => {
    const songId = state.currentRound?.song?.id;
    if (!songId || state.reportedSongIds.has(songId)) return;
    const willOpen = el.reportBox.hidden;
    el.reportBox.hidden = !willOpen;
    el.reportTrackBtn.classList.toggle('is-open', willOpen);
    if (willOpen) el.reportNoteInput?.focus();
  });

  el.reportReasonRow?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-reason]');
    if (!chip) return;
    state.reportReason = chip.dataset.reason;
    el.reportReasonRow.querySelectorAll('.report-reason-chip').forEach((c) => {
      c.classList.toggle('is-active', c === chip);
    });
  });

  el.reportSubmitBtn?.addEventListener('click', submitTrackReport);
  el.reportNoteInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitTrackReport();
    }
  });

  el.dailyGenreBar?.addEventListener('click', (e) => {
    const tierBtn = e.target.closest('[data-daily-diff]');
    if (tierBtn) {
      daily.loadTier(Number(tierBtn.dataset.dailyDiff));
      return;
    }
    const btn = e.target.closest('[data-daily-genre]');
    if (!btn) return;
    daily.startDailyRound(btn.dataset.dailyGenre);
  });

  el.modeBanner?.addEventListener('change', (e) => {
    if (e.target?.id === 'dailyBannerGenreSel') {
      state.dailyTipDismissed = true;
      daily.startDailyRound(e.target.value);
    }
  });

  el.modeBanner?.addEventListener('click', (e) => {
    if (e.target.closest('[data-daily-tip-close]')) {
      state.dailyTipDismissed = true;
      document.getElementById('dailyGenreTip')?.remove();
      return;
    }
    if (e.target.closest('[data-daily-tip-never]')) {
      state.dailyTipDismissed = true;
      try { localStorage.setItem(DAILY_TIP_HIDE_KEY, '1'); } catch {}
      document.getElementById('dailyGenreTip')?.remove();
      return;
    }
    if (e.target.closest('[data-party-spectate]')) {
      party?.toggleSpectate().catch(() => {});
      return;
    }
    const partyCopyBtn = e.target.closest('[data-party-copy]');
    if (partyCopyBtn) {
      party?.copyInviteLink(partyCopyBtn);
      return;
    }
    if (e.target.closest('[data-party-leave]')) {
      party?.leaveToEntry();
      return;
    }
    if (e.target.closest('[data-exit-daily]')) {
      daily.exitDailyMode();
      return;
    }
    const removeBtn = e.target.closest('[data-remove-artist]');
    if (removeBtn) {
      const targetName = removeBtn.dataset.removeArtist;
      state.selectedArtists = state.selectedArtists.filter((a) => a !== targetName);
      yearSlider.recomputeEraCounts();
      savePrefs();
      applyThemeAndPrefsUI();
      startNewRound();
      return;
    }
    if (e.target.closest('[data-open-artists]')) {
      artistModal.open();
      return;
    }
    if (e.target.closest('[data-clear-artists]')) {
      state.selectedArtists = [];
      yearSlider.recomputeEraCounts();
      savePrefs();
      applyThemeAndPrefsUI();
      startNewRound();
    }
  });
}

function wireFilterAndControlsEvents() {
  const triggerDaily = async () => {
    openDrawer(false);
    if (party?.isOpen()) {
      await party.close({ silent: true });
      daily.startDailyRound(state.selectedArtists.length === 0 ? state.genre : 'all');
      return;
    }
    if (state.isDailyMode) {
      daily.exitDailyMode();
    } else {
      daily.startDailyRound(state.selectedArtists.length === 0 ? state.genre : 'all');
    }
  };
  el.railDailyBtn?.addEventListener('click', triggerDaily);
  el.drawerDailyBtn?.addEventListener('click', triggerDaily);

  const triggerParty = () => {
    openDrawer(false);
    if (party?.isOpen() && !party.isInMatch()) {
      party.close();
    } else if (!party?.isOpen()) {
      clearDailyModeState();
      party?.open();
    }
  };
  el.railPartyBtn?.addEventListener('click', triggerParty);
  el.drawerPartyBtn?.addEventListener('click', triggerParty);

  const selectDifficulty = (newDiff) => {
    if (party?.isOpen()) return;
    if (state.isDailyMode && state.dailyPack) {
      if (newDiff === state.dailyDiff && !state.roundOver) return;
      daily.loadTier(newDiff);
      return;
    }
    if (newDiff === state.difficulty && !state.roundOver) return;
    state.difficulty = newDiff;
    state.isDailyMode = false;
    state.dailyPack = null;
    state.dailyMeta = null;
    savePrefs();
    applyThemeAndPrefsUI();
    startNewRound();
  };

  el.difficultyTabs.addEventListener('click', (e) => {
    const pill = e.target.closest('.diff-pill');
    if (pill) selectDifficulty(Number(pill.dataset.diff));
  });

  el.railDifficultyList?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-rail-diff]');
    if (btn) selectDifficulty(Number(btn.dataset.railDiff));
  });

  el.discoverCards.addEventListener('click', (e) => {
    const card = e.target.closest('.discover-card');
    if (!card) return;
    state.selectedArtists = [];
    state.isDailyMode = false;
    state.dailyMeta = null;
    state.genre = card.dataset.presetGenre || 'all';
    const presetEra = card.dataset.presetEra || 'any';
    state.era = presetEra;
    state.yearFrom = null;
    state.yearTo = null;
    yearSlider.recomputeEraCounts();
    if (presetEra !== 'any') {
      const mapped = yearSlider.eraPresetToYearRange(presetEra);
      state.yearFrom = mapped.yearFrom;
      state.yearTo = mapped.yearTo;
    }
    savePrefs();
    applyThemeAndPrefsUI();
    startNewRound();
  });

  el.bottomGenreChips.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip-genre]');
    if (!chip) return;
    state.selectedArtists = [];
    state.isDailyMode = false;
    state.dailyMeta = null;
    state.genre = chip.dataset.chipGenre;
    yearSlider.recomputeEraCounts();
    savePrefs();
    applyThemeAndPrefsUI();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    startNewRound();
  });

  el.bottomEraChips.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip-era]');
    if (!chip || chip.disabled) return;
    const nextEra = chip.dataset.chipEra;
    if (!yearSlider.isEraEnabled(nextEra)) return;
    const mapped = yearSlider.eraPresetToYearRange(nextEra);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    yearSlider.commitYearRange(mapped.yearFrom, mapped.yearTo);
  });

  el.menuBtn.addEventListener('click', () => openDrawer(true));
  el.drawerCloseBtn.addEventListener('click', () => openDrawer(false));
  el.drawerBackdrop.addEventListener('click', () => openDrawer(false));

  const toggleExcludeGenre = (genreId) => {
    const excludableCount = GENRES.filter((g) => g.id !== 'all').length;
    if (!GENRES.some((g) => g.id === genreId && g.id !== 'all')) return;
    if (state.excludedGenres.includes(genreId)) {
      state.excludedGenres = state.excludedGenres.filter((g) => g !== genreId);
    } else {
      if (state.excludedGenres.length >= excludableCount - 1) return;
      state.excludedGenres = [...state.excludedGenres, genreId];
    }
    state.prefetchSeq += 1;
    state.prefetchedRound = null;
    yearSlider.recomputeEraCounts();
    savePrefs();
    applyThemeAndPrefsUI();
    if (el.trackInput.value.trim()) renderSuggestions(el.trackInput.value);
    const curSongGenre = state.currentRound?.song?.genre;
    if (!state.roundOver && !state.isDailyMode && !party?.isOpen() && curSongGenre && state.excludedGenres.includes(curSongGenre)) {
      startNewRound();
    }
  };

  el.railExcludeBtn?.addEventListener('click', () => {
    state.excludeTrayOpen = !state.excludeTrayOpen;
    renderSelectsAndChips();
  });

  const handleExcludeGridClick = (e) => {
    const chip = e.target.closest('[data-exclude-genre]');
    if (!chip || chip.disabled) return;
    toggleExcludeGenre(chip.dataset.excludeGenre);
  };
  el.railExcludeTray?.addEventListener('click', handleExcludeGridClick);
  el.drawerExcludeChips?.addEventListener('click', handleExcludeGridClick);

  const handleGenreChange = (nextGenre) => {
    if (party?.isOpen()) return;
    state.selectedArtists = [];
    state.isDailyMode = false;
    state.dailyMeta = null;
    state.genre = nextGenre;
    if (nextGenre !== 'all') state.excludeTrayOpen = false;
    yearSlider.recomputeEraCounts();
    savePrefs();
    applyThemeAndPrefsUI();
    startNewRound();
  };

  const handleStageToggle = (sec) => {
    if (state.enabledStages.includes(sec)) {
      if (state.enabledStages.length <= 1) return;
      state.enabledStages = state.enabledStages.filter((x) => x !== sec);
    } else {
      state.enabledStages = [...state.enabledStages, sec].sort((a, b) => a - b);
    }
    state.stageIdx = 0;
    savePrefs();
    applyThemeAndPrefsUI();
  };

  const handleVolumeInput = (nextVolume) => {
    state.volume = Number(nextVolume);
    el.volumeSlider.value = String(state.volume);
    el.volumeValueLbl.textContent = `${state.volume}%`;
    if (el.railVolumeSlider) {
      el.railVolumeSlider.value = String(state.volume);
      el.railVolumeSlider.style.setProperty('--fill', `${state.volume}%`);
    }
    if (el.railVolumeLbl) {
      el.railVolumeLbl.textContent = `${state.volume}%`;
    }
    audio.setVolume(state.volume);
    savePrefs();
  };

  const toggleAutoCycle = () => {
    state.autoCycleDifficulty = !state.autoCycleDifficulty;
    savePrefs();
    applyThemeAndPrefsUI();
    if (state.roundOver) {
      updateNextButtonLabel();
      const predictedNextDiff = (state.lastRoundWon && state.autoCycleDifficulty)
        ? getNextCycledDifficulty(state.difficulty)
        : state.difficulty;
      prefetchNextRound(predictedNextDiff);
    }
  };

  const toggleBonusYear = () => {
    state.bonusYearEnabled = !state.bonusYearEnabled;
    savePrefs();
    applyThemeAndPrefsUI();
    if (!state.bonusYearEnabled && state.bonusYear && !state.bonusYear.resolved) {
      state.bonusYear = null;
      if (state.currentRound?.song) bonusYear.renderResultMeta(state.currentRound.song);
      bonusYear.renderSolo();
    }
  };

  const toggleEasySearch = () => {
    state.easySearch = !state.easySearch;
    savePrefs();
    applyThemeAndPrefsUI();
  };

  el.drawerGenreSelect.addEventListener('change', () => handleGenreChange(el.drawerGenreSelect.value));
  el.railGenreSelect?.addEventListener('change', () => handleGenreChange(el.railGenreSelect.value));

  el.stagePillsRow.addEventListener('click', (e) => {
    const pill = e.target.closest('[data-stage-sec]');
    if (pill) handleStageToggle(Number(pill.dataset.stageSec));
  });
  el.railStagePillsRow?.addEventListener('click', (e) => {
    const pill = e.target.closest('[data-stage-sec]');
    if (pill) handleStageToggle(Number(pill.dataset.stageSec));
  });

  el.autoCycleDiffSwitch?.addEventListener('click', toggleAutoCycle);
  el.railAutoCycleRow?.addEventListener('click', toggleAutoCycle);
  el.bonusYearSwitch?.addEventListener('click', toggleBonusYear);
  el.railBonusYearRow?.addEventListener('click', toggleBonusYear);
  el.easySearchSwitch.addEventListener('click', toggleEasySearch);
  el.railEasySearchRow?.addEventListener('click', toggleEasySearch);

  el.volumeSlider.addEventListener('input', () => handleVolumeInput(el.volumeSlider.value));
  el.railVolumeSlider?.addEventListener('input', () => handleVolumeInput(el.railVolumeSlider.value));

  el.rerollBtn.addEventListener('click', () => {
    openDrawer(false);
    startNewRound();
  });
  el.railRerollBtn?.addEventListener('click', () => {
    if (!party?.isOpen()) startNewRound();
  });

  document.querySelectorAll('[data-ui-spotlight]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.spotlight = btn.dataset.uiSpotlight;
      savePrefs();
      applyThemeAndPrefsUI();
    });
  });
  document.querySelectorAll('[data-ui-layout]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.layout = btn.dataset.uiLayout;
      savePrefs();
      applyThemeAndPrefsUI();
    });
  });
  document.querySelectorAll('[data-ui-style]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.style = btn.dataset.uiStyle;
      savePrefs();
      applyThemeAndPrefsUI();
    });
  });
  document.querySelectorAll('[data-ui-xmas]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!isChristmasSeasonInSofia()) return;
      const wantOn = btn.dataset.uiXmas === 'on';
      state.christmasThemeOverride = wantOn ? 'on' : 'off';
      state.christmasTheme = wantOn;
      savePrefs();
      applyThemeAndPrefsUI();
    });
  });
}

function refreshActivePartyLocale() {
  if (!party?.isInMatch()) return;
  const room = party.getRoom();
  const me = room?.players?.find((p) => p.id === room.youId);
  renderPartyGuessesUI(room, me);
  if (room && (room.status === 'year_bonus' || room.status === 'reveal' || room.status === 'finished')) {
    bonusYear.renderPartyIn(el.bonusYearBox, room, me);
    if (room.status === 'finished' && room.hostId === room.youId && !el.nextRoundBtn.disabled) {
      el.nextRoundBtnTxt.textContent = t().partyPlayAgain;
      if (el.partyRematchBtnTxt) el.partyRematchBtnTxt.textContent = t().partyRematchBtn;
    } else if (room.status === 'finished' && room.hostId !== room.youId) {
      el.nextRoundBtnTxt.textContent = t().partyWaitingHost;
    } else if (room.status === 'reveal' && room.hostId === room.youId) {
      el.nextRoundBtnTxt.textContent = t().partyNextRound;
    }
  }
  renderModeBanner();
}

function handleLanguageChange() {
  savePrefs();
  applyThemeAndPrefsUI();
  if (state.roundOver && state.currentRound) {
    if (party?.isInMatch()) {
      const room = party.getRoom();
      const me = room?.players?.find((p) => p.id === room.youId);
      if (room?.revealSong) {
        populateResultCardUI(room.revealSong, {
          didWin: Boolean(me?.guessed),
          usedSec: me?.guessedAtSec || 0,
          partyRoom: room,
          partyMe: me
        });
      }
    } else {
      const dict = t();
      el.resultEyebrow.textContent = state.isDailyMode && !el.resultEyebrow.hidden
        ? (state.lastRoundWon ? dict.dailyAlreadyPlayed : dict.itWas)
        : dict.itWas;
      el.resultListenText.textContent = dict.listenOnSpotify;
      if (el.resultYoutubeLink && state.currentRound.song?.youtubeViews > 0) {
        el.resultYoutubeText.textContent = dict.youtubeViewsPill(formatCompactViews(state.currentRound.song.youtubeViews));
      }
      el.resultStamp.textContent = state.lastRoundWon ? dict.guessedIn(state.lastUsedSec) : dict.lostStamp;
      if (state.lastRoundWon) {
        el.resultStreakTxt.textContent = state.isDailyMode
          ? `${dict.dailyStreakLbl}: ${state.dailyStore.streak || 0}`
          : dict.inARow(state.streak);
      }
      el.challengeBtnTxt.textContent = state.isDailyMode ? dict.dailyShareBtn : dict.challengeFriend;
      if (el.reportTrackBtnTxt && state.currentRound.song?.id) {
        el.reportTrackBtnTxt.textContent = state.reportedSongIds.has(state.currentRound.song.id) ? dict.reportSent : dict.reportBtn;
      }
      if (el.reportNoteInput) el.reportNoteInput.placeholder = dict.reportNotePlaceholder;
      bonusYear.renderSolo();
      daily.renderBenchmarkCard();
      daily.renderGenreBar();
      updateNextButtonLabel();
    }
  }
  if (artistModal.isOpen()) artistModal.render();
  if (statsModal.isOpen()) statsModal.render();
  refreshActivePartyLocale();
  if (party?.isOpen()) party.render();
}

function handleScriptModeChange() {
  savePrefs();
  applyThemeAndPrefsUI();
  if (state.selectedSuggestion) {
    el.trackInput.value = `${formatSongTitle(state.selectedSuggestion)} — ${formatSongArtist(state.selectedSuggestion)}`;
  }
  if (state.roundOver && state.currentRound?.song) {
    const s = state.currentRound.song;
    el.resultTitle.textContent = formatSongTitle(s);
    bonusYear.renderResultMeta(s);
  }
  if (artistModal.isOpen()) artistModal.render();
  if (statsModal.isOpen()) statsModal.render();
  refreshActivePartyLocale();
  if (party?.isOpen()) party.render();
}

function wireEvents() {
  timeline.wireEvents();
  bonusYear.wireEvents();
  artistModal.wireEvents();
  statsModal.wireEvents();
  yearSlider.wireEvents();
  langSwitcher.wireEvents();
  wirePlaybackAndKeyboardEvents();
  wireSearchAndRoundEvents();
  wireReportAndBannerEvents();
  wireFilterAndControlsEvents();
}

/* ================= BOOTSTRAP ================= */

function restoreSoloAudioAfterParty() {
  if (el.partyGuessesBar) {
    el.partyGuessesBar.hidden = true;
    el.partyGuessesBar.innerHTML = '';
  }
  if (el.partyGuessedBanner) {
    el.partyGuessedBanner.hidden = true;
    el.partyGuessedBanner.classList.remove('is-locked', 'is-spectating');
  }
  if (el.partyRematchBtn) el.partyRematchBtn.hidden = true;
  el.nextRoundBtn.classList.remove('result-btn--secondary');
  el.nextRoundBtn.classList.add('result-btn--primary');
  bonusYear.clearParty(el.partyBonusYearBox);
  if (!state.bonusYear) bonusYear.clearParty(el.bonusYearBox);
  state.partyYearDraft = null;
  if (el.searchBarRow) el.searchBarRow.hidden = false;
  el.nextRoundBtn.disabled = false;
  if (!state.currentRound?.song || state.currentRound.audioUrl?.startsWith('/api/party/') || state.currentRound.roundId?.startsWith('daily-')) {
    state.stageIdx = 0;
    state.currentRound = null;
    applyThemeAndPrefsUI();
    startNewRound();
    return;
  }
  state.stageIdx = Math.min(state.roundAttempts.length, getActiveStages().length - 1);
  applyThemeAndPrefsUI();
  el.resultPanel.hidden = !state.roundOver;
  el.gameControls.hidden = state.roundOver;
  audio.loadRoundAudio({
    songId: state.currentRound.song.id,
    audioUrl: state.currentRound.audioUrl,
    directPreviewUrl: state.currentRound.directPreviewUrl,
    difficulty: state.difficulty,
    clipSeed: typeof state.currentRound.clipSeed === 'number' ? state.currentRound.clipSeed : null
  }).then((ok) => {
    state.audioReady = ok;
  }).catch(() => {});
}

async function init() {
  loadPrefs();

  party = createPartyController({
    audio,
    getState: () => state,
    getDict: () => t(),
    onSyncState: handlePartySyncState,
    onExit: restoreSoloAudioAfterParty,
    openArtistPicker: (initialArtists, onApply) => artistModal.open({ initialArtists, onApply })
  });

  // Check URL params (?c=<songId>&d=<diff>&s=<seed>, ?daily=<genre>, ?party=<CODE>)
  const urlParams = new URLSearchParams(window.location.search);
  const challengeId = urlParams.get('c');
  const challengeSeed = urlParams.get('s');
  const dailyParam = urlParams.get('daily');
  const partyCode = urlParams.get('party');
  const diffParam = Number(urlParams.get('d'));
  if (Number.isInteger(diffParam) && diffParam >= 1 && diffParam <= 5) {
    state.difficulty = diffParam;
  }

  applyThemeAndPrefsUI();
  wireEvents();

  // Register lightweight PWA Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  try {
    const res = await fetch('/api/catalog');
    const data = await res.json();
    state.catalog = data.songs || [];
    if (Number.isInteger(data.minYear)) state.catalogMinYear = data.minYear;
    if (Number.isInteger(data.maxYear)) state.catalogMaxYear = data.maxYear;
    state.indexedCatalog = indexCatalog(state.catalog);
    state.artistDirectory = buildArtistDirectory(state.catalog);
    const counts = { all: state.catalog.length };
    for (const s of state.catalog) {
      counts[s.genre] = (counts[s.genre] || 0) + 1;
    }
    state.genreCounts = counts;
    yearSlider.recomputeEraCounts();
    applyThemeAndPrefsUI();
    if (party?.isOpen() && !party.isInMatch()) party.render();
  } catch (err) {
    console.error('[Catalog Load Error]', err);
  }

  if (partyCode && /^[A-Za-z0-9]{6}$/.test(partyCode.trim())) {
    const cleanCode = partyCode.trim().toUpperCase();
    const resumed = await party.tryResumeSession({ expectedCode: cleanCode });
    if (!resumed) party.open({ joinCode: cleanCode });
  } else if (dailyParam !== null) {
    const targetDailyGenre = GENRES.some((g) => g.id === dailyParam) ? dailyParam : 'all';
    await daily.startDailyRound(targetDailyGenre);
  } else if (!challengeId) {
    const resumed = await party.tryResumeSession();
    if (!resumed) await startNewRound({ challengeId, challengeSeed });
  } else {
    await startNewRound({ challengeId, challengeSeed });
  }
}

init();
