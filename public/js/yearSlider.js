import { songMatchesSelectedArtists } from './searchEngine.js?v=9';

export function createYearSliderController({
  state,
  el,
  getDict,
  getParty,
  getSelectedArtistKeySet,
  savePrefs,
  applyThemeAndPrefsUI,
  startNewRound
}) {
  function eraPresetToYearRange(eraId, minYear = state.poolMinYear, maxYear = state.poolMaxYear) {
    if (eraId === 'classic') return { yearFrom: minYear, yearTo: Math.min(1999, maxYear) };
    if (eraId === '2000s') return { yearFrom: Math.max(minYear, 2000), yearTo: Math.min(2009, maxYear) };
    if (eraId === '2010s') return { yearFrom: Math.max(minYear, 2010), yearTo: Math.min(2019, maxYear) };
    if (eraId === '2020s') return { yearFrom: Math.max(minYear, 2020), yearTo: maxYear };
    return { yearFrom: null, yearTo: null };
  }

  function getEffectiveYearRange(overrideFrom = undefined, overrideTo = undefined) {
    const min = state.poolMinYear;
    const max = state.poolMaxYear;
    const rawFrom = overrideFrom !== undefined ? overrideFrom : state.yearFrom;
    const rawTo = overrideTo !== undefined ? overrideTo : state.yearTo;
    if (rawFrom === null || rawTo === null) {
      return { from: min, to: max, isFiltered: false, min, max };
    }
    let from = Math.min(max, Math.max(min, Math.round(Number(rawFrom) || min)));
    let to = Math.min(max, Math.max(min, Math.round(Number(rawTo) || max)));
    if (from > to) [from, to] = [to, from];
    const isFiltered = from > min || to < max;
    return { from, to, isFiltered, min, max };
  }

  function getMatchedEraPresetId(overrideFrom = undefined, overrideTo = undefined) {
    const { from, to, isFiltered, min, max } = getEffectiveYearRange(overrideFrom, overrideTo);
    if (!isFiltered) return 'any';
    if (from <= min && to === Math.min(1999, max) && min <= 1999) return 'classic';
    if (from === Math.max(min, 2000) && to === Math.min(2009, max) && from <= to && min <= 2009 && max >= 2000) return '2000s';
    if (from === Math.max(min, 2010) && to === Math.min(2019, max) && from <= to && min <= 2019 && max >= 2010) return '2010s';
    if (from === Math.max(min, 2020) && to >= max && from <= to && max >= 2020) return '2020s';
    return 'custom';
  }

  function countTracksInYearRange(from, to) {
    if (!state.catalog.length) return null;
    let total = 0;
    for (const [y, cnt] of state.poolYearCounts.entries()) {
      if (y >= from && y <= to) total += cnt;
    }
    return total;
  }

  function recomputeEraCounts() {
    const counts = { any: 0, classic: 0, '2000s': 0, '2010s': 0, '2020s': 0 };
    const yearCounts = new Map();
    const source = state.indexedCatalog.length ? state.indexedCatalog : state.catalog;
    if (!source.length) {
      state.eraCounts = counts;
      state.poolYearCounts = yearCounts;
      state.poolMinYear = state.catalogMinYear;
      state.poolMaxYear = state.catalogMaxYear;
      return;
    }
    const keySet = getSelectedArtistKeySet();
    const excludedSet = !keySet && state.genre === 'all' && state.excludedGenres.length > 0
      ? new Set(state.excludedGenres)
      : null;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const s of source) {
      if (keySet) {
        if (!songMatchesSelectedArtists(s, keySet)) continue;
      } else if (state.genre && state.genre !== 'all' && s.genre !== state.genre) {
        continue;
      } else if (excludedSet && excludedSet.has(s.genre)) {
        continue;
      }
      counts.any += 1;
      if (s.era && Object.prototype.hasOwnProperty.call(counts, s.era)) {
        counts[s.era] += 1;
      }
      const y = Number(s.year);
      if (Number.isInteger(y) && y >= 1900 && y <= 2100) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        yearCounts.set(y, (yearCounts.get(y) || 0) + 1);
      }
    }
    state.eraCounts = counts;
    state.poolYearCounts = yearCounts;
    state.poolMinYear = Number.isFinite(minY) ? minY : state.catalogMinYear;
    state.poolMaxYear = Number.isFinite(maxY) ? maxY : state.catalogMaxYear;

    // Never leave player stuck on an empty year combination after switching genre/artists
    if (state.yearFrom !== null && state.yearTo !== null) {
      const matching = countTracksInYearRange(state.yearFrom, state.yearTo);
      if (!matching || matching <= 0) {
        state.yearFrom = null;
        state.yearTo = null;
        state.era = 'any';
        savePrefs();
      } else {
        const clampedFrom = Math.max(state.poolMinYear, state.yearFrom);
        const clampedTo = Math.min(state.poolMaxYear, state.yearTo);
        if (clampedFrom <= state.poolMinYear && clampedTo >= state.poolMaxYear) {
          state.yearFrom = null;
          state.yearTo = null;
        } else {
          state.yearFrom = clampedFrom;
          state.yearTo = clampedTo;
        }
        state.era = getMatchedEraPresetId();
        savePrefs();
      }
    } else {
      state.era = 'any';
    }
  }

  function getEraCount(eraId) {
    if (!state.catalog.length) return null;
    return state.eraCounts[eraId] ?? 0;
  }

  function isEraEnabled(eraId) {
    if (eraId === 'any' || !state.catalog.length) return true;
    return (state.eraCounts[eraId] || 0) > 0;
  }

  function renderYearSliders(previewFrom = undefined, previewTo = undefined) {
    const dict = getDict();
    const { from, to, isFiltered, min, max } = getEffectiveYearRange(previewFrom, previewTo);
    const span = Math.max(0, max - min);
    const fromPct = span > 0 ? ((from - min) / span) * 100 : 0;
    const toPct = span > 0 ? ((to - min) / span) * 100 : 100;
    const count = countTracksInYearRange(from, to);
    const isEmpty = typeof count === 'number' && count === 0;
    const isDisabled = span <= 0;

    const widgets = [
      {
        card: el.railEraCard,
        countEl: el.railYearCount,
        resetBtn: el.railYearResetBtn,
        fromInput: el.railYearFromInput,
        toInput: el.railYearToInput,
        sliderWrap: el.railYearSliderWrap,
        fromSlider: el.railYearFromSlider,
        toSlider: el.railYearToSlider,
        compactCount: true
      },
      {
        card: el.drawerEraCard,
        countEl: el.drawerYearCount,
        resetBtn: el.drawerYearResetBtn,
        fromInput: el.drawerYearFromInput,
        toInput: el.drawerYearToInput,
        sliderWrap: el.drawerYearSliderWrap,
        fromSlider: el.drawerYearFromSlider,
        toSlider: el.drawerYearToSlider,
        compactCount: false
      }
    ];

    for (const w of widgets) {
      if (!w.card) continue;
      w.card.classList.toggle('is-filtered', isFiltered && !isEmpty);
      w.card.classList.toggle('is-empty', isEmpty);
      if (w.sliderWrap) {
        w.sliderWrap.style.setProperty('--from-pct', `${fromPct.toFixed(2)}%`);
        w.sliderWrap.style.setProperty('--to-pct', `${toPct.toFixed(2)}%`);
        w.sliderWrap.classList.toggle('is-disabled', isDisabled);
      }
      if (w.fromSlider) {
        w.fromSlider.min = String(min);
        w.fromSlider.max = String(max);
        w.fromSlider.value = String(from);
        w.fromSlider.disabled = isDisabled;
        w.fromSlider.setAttribute('aria-label', dict.yearFromAria);
        w.fromSlider.classList.toggle('is-top', from >= max - 1 && from >= to);
      }
      if (w.toSlider) {
        w.toSlider.min = String(min);
        w.toSlider.max = String(max);
        w.toSlider.value = String(to);
        w.toSlider.disabled = isDisabled;
        w.toSlider.setAttribute('aria-label', dict.yearToAria);
      }
      if (w.fromInput) {
        if (document.activeElement !== w.fromInput) w.fromInput.value = String(from);
        w.fromInput.disabled = isDisabled;
        w.fromInput.setAttribute('aria-label', dict.yearFromAria);
      }
      if (w.toInput) {
        if (document.activeElement !== w.toInput) w.toInput.value = String(to);
        w.toInput.disabled = isDisabled;
        w.toInput.setAttribute('aria-label', dict.yearToAria);
      }
      if (w.countEl) {
        if (typeof count === 'number') {
          w.countEl.textContent = w.compactCount ? count.toLocaleString('en-US') : dict.yearTracksCount(count);
          w.countEl.classList.toggle('is-empty', isEmpty);
        } else {
          w.countEl.textContent = '';
          w.countEl.classList.remove('is-empty');
        }
      }
      if (w.resetBtn) {
        w.resetBtn.hidden = !isFiltered;
      }
    }
  }

  function commitYearRange(rawFrom, rawTo) {
    if (getParty()?.isOpen()) return;
    const min = state.poolMinYear;
    const max = state.poolMaxYear;
    let nextFrom = null;
    let nextTo = null;
    if (rawFrom !== null && rawTo !== null) {
      let f = Math.min(max, Math.max(min, Math.round(Number(rawFrom) || min)));
      let tt = Math.min(max, Math.max(min, Math.round(Number(rawTo) || max)));
      if (f > tt) [f, tt] = [tt, f];
      if (!(f <= min && tt >= max)) {
        nextFrom = f;
        nextTo = tt;
      }
    }

    const effFrom = nextFrom ?? min;
    const effTo = nextTo ?? max;
    const matching = countTracksInYearRange(effFrom, effTo);
    if (typeof matching === 'number' && matching === 0) {
      renderYearSliders(effFrom, effTo);
      if (el.feedbackHint) {
        el.feedbackHint.classList.remove('is-close');
        el.feedbackHint.classList.add('is-miss');
        el.feedbackHint.textContent = getDict().yearEmptyHint(effFrom, effTo);
      }
      return;
    }

    const changed = nextFrom !== state.yearFrom || nextTo !== state.yearTo;
    state.yearFrom = nextFrom;
    state.yearTo = nextTo;
    state.era = getMatchedEraPresetId();
    state.isDailyMode = false;
    state.dailyMeta = null;
    state.prefetchSeq += 1;
    state.prefetchedRound = null;
    savePrefs();
    applyThemeAndPrefsUI();
    if (changed || !state.currentRound) {
      startNewRound();
    }
  }

  function applyEraItem(id) {
    if (!id || !isEraEnabled(id)) return;
    const { yearFrom, yearTo } = eraPresetToYearRange(id);
    if (yearFrom === state.yearFrom && yearTo === state.yearTo && !state.isDailyMode) return;
    commitYearRange(yearFrom, yearTo);
  }

  function wireDualWidget({ sliderWrap, fromSlider, toSlider, fromInput, toInput, resetBtn }) {
    if (!fromSlider || !toSlider) return;

    const readPair = () => [Number(fromSlider.value), Number(toSlider.value)];

    fromSlider.addEventListener('input', () => {
      if (getParty()?.isOpen()) return;
      let [f, tt] = readPair();
      if (f > tt) {
        f = tt;
        fromSlider.value = String(f);
      }
      fromSlider.classList.add('is-top');
      toSlider.classList.remove('is-top');
      renderYearSliders(f, tt);
    });

    toSlider.addEventListener('input', () => {
      if (getParty()?.isOpen()) return;
      let [f, tt] = readPair();
      if (tt < f) {
        tt = f;
        toSlider.value = String(tt);
      }
      toSlider.classList.add('is-top');
      fromSlider.classList.remove('is-top');
      renderYearSliders(f, tt);
    });

    fromSlider.addEventListener('change', () => {
      const [f, tt] = readPair();
      commitYearRange(f, tt);
    });
    toSlider.addEventListener('change', () => {
      const [f, tt] = readPair();
      commitYearRange(f, tt);
    });

    sliderWrap?.addEventListener('pointerdown', (e) => {
      if (getParty()?.isOpen() || fromSlider.disabled) return;
      if (e.target === fromSlider || e.target === toSlider) return;
      const rect = sliderWrap.getBoundingClientRect();
      if (rect.width <= 0) return;
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const min = state.poolMinYear;
      const max = state.poolMaxYear;
      const targetYear = Math.round(min + frac * (max - min));
      let [f, tt] = readPair();
      const distF = Math.abs(targetYear - f);
      const distT = Math.abs(targetYear - tt);
      if (distF < distT || (distF === distT && targetYear < f)) {
        f = Math.min(targetYear, tt);
        fromSlider.classList.add('is-top');
        toSlider.classList.remove('is-top');
      } else {
        tt = Math.max(targetYear, f);
        toSlider.classList.add('is-top');
        fromSlider.classList.remove('is-top');
      }
      renderYearSliders(f, tt);
      commitYearRange(f, tt);
    });

    const commitInputs = (editedSide) => {
      if (getParty()?.isOpen()) return;
      const min = state.poolMinYear;
      const max = state.poolMaxYear;
      const cur = getEffectiveYearRange();
      const rawF = parseInt(String(fromInput?.value || '').trim(), 10);
      const rawT = parseInt(String(toInput?.value || '').trim(), 10);
      let f = Number.isFinite(rawF) ? Math.min(max, Math.max(min, rawF)) : cur.from;
      let tt = Number.isFinite(rawT) ? Math.min(max, Math.max(min, rawT)) : cur.to;
      if (f > tt) {
        if (editedSide === 'from') tt = f;
        else f = tt;
      }
      if (fromInput) fromInput.value = String(f);
      if (toInput) toInput.value = String(tt);
      commitYearRange(f, tt);
    };

    for (const [inp, side] of [[fromInput, 'from'], [toInput, 'to']]) {
      if (!inp) continue;
      inp.addEventListener('focus', () => inp.select());
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          inp.blur();
        } else if (e.key === 'Escape') {
          renderYearSliders();
          inp.blur();
        }
      });
      inp.addEventListener('blur', () => commitInputs(side));
    }

    resetBtn?.addEventListener('click', () => commitYearRange(null, null));
  }

  function wireEvents() {
    el.reelPrevBtn.addEventListener('click', () => applyEraItem(el.reelPrevBtn.dataset.targetId));
    el.reelNextBtn.addEventListener('click', () => applyEraItem(el.reelNextBtn.dataset.targetId));
    el.reelActiveBtn.addEventListener('click', () => {
      if (getMatchedEraPresetId() === 'custom') {
        applyEraItem('any');
      } else {
        applyEraItem(el.reelNextBtn.dataset.targetId);
      }
    });

    wireDualWidget({
      sliderWrap: el.railYearSliderWrap,
      fromSlider: el.railYearFromSlider,
      toSlider: el.railYearToSlider,
      fromInput: el.railYearFromInput,
      toInput: el.railYearToInput,
      resetBtn: el.railYearResetBtn
    });
    wireDualWidget({
      sliderWrap: el.drawerYearSliderWrap,
      fromSlider: el.drawerYearFromSlider,
      toSlider: el.drawerYearToSlider,
      fromInput: el.drawerYearFromInput,
      toInput: el.drawerYearToInput,
      resetBtn: el.drawerYearResetBtn
    });
  }

  return {
    eraPresetToYearRange,
    getEffectiveYearRange,
    getMatchedEraPresetId,
    countTracksInYearRange,
    recomputeEraCounts,
    getEraCount,
    isEraEnabled,
    renderYearSliders,
    commitYearRange,
    applyEraItem,
    wireEvents
  };
}
