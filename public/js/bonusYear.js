import { icon } from './icons.js?v=2';
import { DIFF_ACCENT_HEX, escapeHtml } from './utils.js?v=1';

function buildYearSliderFormHtml({
  title,
  guessYear,
  minYear,
  maxYear,
  skipLabel,
  lockLabel,
  pointsHint = '',
  sliderId = '',
  valueId = '',
  disabled = false
}) {
  const pct = maxYear > minYear ? ((guessYear - minYear) / (maxYear - minYear)) * 100 : 50;
  const disAttr = disabled ? 'disabled' : '';
  const idAttr = sliderId ? `id="${sliderId}"` : '';
  const valIdAttr = valueId ? `id="${valueId}"` : 'data-by-val="1"';
  const hintHtml = pointsHint ? `<div class="bonus-year-pts-hint">${escapeHtml(pointsHint)}</div>` : '';

  return `
    <div class="bonus-year-head">
      <span class="bonus-year-title">${icon('calendar', 14)}<span>${escapeHtml(title)}</span></span>
      <span ${valIdAttr} class="bonus-year-val">${guessYear}</span>
    </div>
    ${hintHtml}
    <div class="bonus-year-slider-row">
      <button type="button" class="bonus-year-step" data-by-step="-1" aria-label="-1" ${disAttr}>−</button>
      <div class="bonus-year-slider-hit" data-by-hit="1">
        <input
          ${idAttr}
          class="songspot-slider bonus-year-slider"
          data-by-slider="1"
          type="range"
          min="${minYear}"
          max="${maxYear}"
          value="${guessYear}"
          style="--fill: ${pct.toFixed(1)}%;"
          aria-label="${escapeHtml(title)}"
          ${disAttr}
        />
      </div>
      <button type="button" class="bonus-year-step" data-by-step="1" aria-label="+1" ${disAttr}>+</button>
    </div>
    <div class="bonus-year-actions">
      <button type="button" class="bonus-year-reveal-btn" data-by-skip="1" ${disAttr}>${escapeHtml(skipLabel)}</button>
      <button type="button" class="bonus-year-lock-btn" data-by-lock="1" ${disAttr}>${escapeHtml(lockLabel)}</button>
    </div>`;
}

function buildYearVerdictHtml({ diff, skipped, actualYear, exactText, closeText, missText }) {
  if (skipped) {
    return `
      <div class="bonus-year-verdict is-miss">
        <span>${icon('calendar', 14)}<span>${escapeHtml(String(actualYear ?? ''))}</span></span>
      </div>`;
  }
  let cls = 'is-miss';
  let glyph = 'calendar';
  let text = missText;
  if (diff === 0) {
    cls = 'is-exact';
    glyph = 'target';
    text = exactText;
  } else if (diff <= 2) {
    cls = 'is-close';
    glyph = 'sparkles';
    text = closeText;
  }
  return `
    <div class="bonus-year-verdict ${cls}">
      <span>${icon(glyph, 14)}<span>${escapeHtml(text)}</span></span>
    </div>`;
}

export function createBonusYearController({
  state,
  el,
  getDict,
  getParty,
  formatSongArtist,
  formatSongAlbum,
  recordYearBonusOutcome,
  fireConfetti
}) {
  function isMasking(song) {
    return Boolean(
      state.bonusYear &&
      !state.bonusYear.resolved &&
      song &&
      state.bonusYear.songId === song.id
    );
  }

  function renderResultMeta(song) {
    if (!el.resultMeta || !song) return;
    const party = getParty();
    const partyRoom = party?.isInMatch() ? party.getRoom() : null;
    const isPartyYearMasked = Boolean(partyRoom && partyRoom.status === 'year_bonus');
    const yearPart = isPartyYearMasked
      ? '????'
      : (song.year ? (isMasking(song) ? '????' : String(song.year)) : null);
    const metaParts = [formatSongArtist(song), formatSongAlbum(song), yearPart].filter(Boolean);
    el.resultMeta.textContent = metaParts.join(' · ');
    el.resultMeta.classList.toggle('is-year-masked', Boolean(yearPart === '????'));
  }

  function getInitialGuess(minYear, maxYear) {
    let base = 2012;
    if (!state.isDailyMode) {
      if (state.yearFrom !== null && state.yearTo !== null) {
        base = Math.round((state.yearFrom + state.yearTo) / 2);
      } else if (state.era === 'classic') base = 1988;
      else if (state.era === '2000s') base = 2005;
      else if (state.era === '2010s') base = 2015;
      else if (state.era === '2020s') base = 2023;
    }
    return Math.min(maxYear, Math.max(minYear, base));
  }

  function setupSolo(song, shouldActivate) {
    if (!el.bonusYearBox) return;
    if (!shouldActivate || !song || !Number.isInteger(song.year)) {
      state.bonusYear = null;
      el.bonusYearBox.hidden = true;
      el.bonusYearBox.innerHTML = '';
      return;
    }
    const maxYear = Math.max(2026, song.year);
    const minYear = Math.min(1965, Math.max(1950, song.year - 5));
    state.bonusYear = {
      songId: song.id,
      actualYear: song.year,
      minYear,
      maxYear,
      guessYear: getInitialGuess(minYear, maxYear),
      resolved: false,
      skipped: false,
      diff: null
    };
    renderSolo();
  }

  function renderSolo() {
    if (!el.bonusYearBox) return;
    const by = state.bonusYear;
    if (!by) {
      el.bonusYearBox.hidden = true;
      el.bonusYearBox.innerHTML = '';
      return;
    }
    const dict = getDict();
    el.bonusYearBox.hidden = false;

    if (by.resolved) {
      const diff = by.diff ?? Math.abs(by.guessYear - by.actualYear);
      el.bonusYearBox.innerHTML = buildYearVerdictHtml({
        diff,
        skipped: by.skipped,
        actualYear: by.actualYear,
        exactText: dict.bonusYearExact(by.actualYear),
        closeText: dict.bonusYearClose(by.actualYear, diff),
        missText: dict.bonusYearMiss(by.actualYear, diff)
      });
      return;
    }

    el.bonusYearBox.innerHTML = buildYearSliderFormHtml({
      title: dict.bonusYearTitle,
      guessYear: by.guessYear,
      minYear: by.minYear,
      maxYear: by.maxYear,
      skipLabel: dict.bonusYearSkip,
      lockLabel: dict.bonusYearLock,
      sliderId: 'bonusYearSlider',
      valueId: 'bonusYearValue'
    });
  }

  function updateSoloGuess(nextYear) {
    const by = state.bonusYear;
    if (!by || by.resolved) return;
    const clamped = Math.min(by.maxYear, Math.max(by.minYear, Math.round(Number(nextYear) || by.guessYear)));
    by.guessYear = clamped;
    const valEl = document.getElementById('bonusYearValue');
    const sliderEl = document.getElementById('bonusYearSlider');
    if (valEl) valEl.textContent = String(clamped);
    if (sliderEl) {
      sliderEl.value = String(clamped);
      const pct = by.maxYear > by.minYear ? ((clamped - by.minYear) / (by.maxYear - by.minYear)) * 100 : 50;
      sliderEl.style.setProperty('--fill', `${pct.toFixed(1)}%`);
    }
  }

  function resolveSolo(skipped = false) {
    const by = state.bonusYear;
    if (!by || by.resolved) return;
    by.resolved = true;
    by.skipped = Boolean(skipped);
    if (!skipped) {
      const out = recordYearBonusOutcome(state.statsStore, {
        guessedYear: by.guessYear,
        actualYear: by.actualYear
      });
      by.diff = out?.diff ?? Math.abs(by.guessYear - by.actualYear);
      if (by.diff === 0) {
        fireConfetti(el.confetti, DIFF_ACCENT_HEX[state.isDailyMode ? state.dailyDiff : state.difficulty] || '#19df70', { festive: state.christmasTheme });
      }
    }
    if (state.currentRound?.song) {
      renderResultMeta(state.currentRound.song);
    }
    renderSolo();
  }

  function clearParty(container) {
    if (!container) return;
    container.hidden = true;
    container.innerHTML = '';
    delete container.dataset.partyYearState;
  }

  function getPartyDraft(room) {
    const minYear = Number(room?.yearBonusBounds?.min) || room?.catalogMinYear || 1955;
    const maxYear = Number(room?.yearBonusBounds?.max) || room?.catalogMaxYear || 2026;
    const key = `${room.code}:${room.roundIndex}`;
    if (state.partyYearDraft && state.partyYearDraft.key === key) {
      state.partyYearDraft.minYear = minYear;
      state.partyYearDraft.maxYear = maxYear;
      state.partyYearDraft.guessYear = Math.min(maxYear, Math.max(minYear, state.partyYearDraft.guessYear));
      return state.partyYearDraft;
    }
    let initial = 2012;
    if (room.settings?.yearFrom != null && room.settings?.yearTo != null) {
      initial = Math.round((minYear + maxYear) / 2);
    }
    initial = Math.min(maxYear, Math.max(minYear, initial));
    state.partyYearDraft = { key, minYear, maxYear, guessYear: initial, submitting: false };
    return state.partyYearDraft;
  }

  function buildPartyVerdictHtml(room, me) {
    const dict = getDict();
    const actual = room.revealSong?.year ?? room.myYearActual;
    if (!me || !me.yearResolved) return '';
    const diff = me.yearDiff ?? (Number.isInteger(actual) && Number.isInteger(me.yearGuess) ? Math.abs(me.yearGuess - actual) : 0);
    const pts = me.yearPoints || 0;
    return buildYearVerdictHtml({
      diff,
      skipped: me.yearSkipped,
      actualYear: actual,
      exactText: dict.partyBonusYearExactPts(actual, pts),
      closeText: dict.partyBonusYearClosePts(actual, diff, pts),
      missText: dict.bonusYearMiss(actual, diff)
    });
  }

  function buildPartyBreakdownHtml(room) {
    if (!room || (room.status !== 'reveal' && room.status !== 'finished') || !room.bonusYearActive) return '';
    const dict = getDict();
    const entries = (room.players || [])
      .filter((p) => p.guessed && p.yearResolved && !p.yearSkipped && Number.isInteger(p.yearGuess))
      .sort((a, b) => (a.yearDiff ?? 999) - (b.yearDiff ?? 999) || (b.yearPoints || 0) - (a.yearPoints || 0) || a.name.localeCompare(b.name));
    if (entries.length === 0) return '';
    const me = room.players.find((p) => p.id === room.youId);
    const viewerSubmitted = Boolean(me?.guessed && me?.yearResolved && !me?.yearSkipped);
    if (entries.length === 1 && viewerSubmitted) return '';

    const chips = entries.map((p) => {
      const cls = p.yearDiff === 0 ? 'is-exact' : ((p.yearDiff ?? 99) <= 2 ? 'is-close' : 'is-miss');
      const youCls = p.id === room.youId ? ' is-you' : '';
      const ptsHtml = p.yearPoints > 0 ? ` <em>+${p.yearPoints}</em>` : '';
      return `<span class="party-year-chip ${cls}${youCls}">${escapeHtml(p.name)} <strong>${p.yearGuess}</strong>${ptsHtml}</span>`;
    }).join('');

    return `
      <div class="party-year-breakdown">
        <div class="party-year-breakdown-lbl">${escapeHtml(dict.partyBonusYearBreakdownLbl)}</div>
        <div class="party-year-chips">${chips}</div>
      </div>`;
  }

  function renderPartyIn(container, room, me) {
    if (!container) return;
    const party = getParty();
    if (!party?.isInMatch() || !room || !room.bonusYearActive) {
      clearParty(container);
      return;
    }
    const dict = getDict();

    // 1. Active interactive slider (during playing after win, OR during year_bonus phase)
    if ((room.status === 'playing' || room.status === 'year_bonus') && me?.guessed && !me.yearResolved) {
      const draft = getPartyDraft(room);
      const formKey = `form:${draft.key}:${room.status}:${draft.minYear}-${draft.maxYear}:${state.uiLang}:${draft.submitting ? 1 : 0}`;
      if (container.dataset.partyYearState === formKey && container.querySelector('.bonus-year-slider')) {
        container.hidden = false;
        return;
      }
      container.dataset.partyYearState = formKey;
      container.hidden = false;
      container.innerHTML = buildYearSliderFormHtml({
        title: dict.bonusYearTitle,
        guessYear: draft.guessYear,
        minYear: draft.minYear,
        maxYear: draft.maxYear,
        skipLabel: dict.bonusYearSkip,
        lockLabel: dict.bonusYearLock,
        pointsHint: dict.partyBonusYearPointsHint,
        disabled: draft.submitting
      });
      return;
    }

    // 2. Playing phase after you already resolved your year
    if (room.status === 'playing') {
      if (me?.guessed && me.yearResolved) {
        const key = `play-done:${room.code}:${room.roundIndex}:${me.yearGuess}:${me.yearPoints}:${me.yearSkipped ? 1 : 0}:${state.uiLang}`;
        if (container.dataset.partyYearState !== key) {
          container.dataset.partyYearState = key;
          container.innerHTML = buildPartyVerdictHtml(room, me);
        }
        container.hidden = false;
      } else {
        clearParty(container);
      }
      return;
    }

    // 3. Dedicated year_bonus phase (waiting for remaining winners)
    if (room.status === 'year_bonus') {
      const done = room.yearResolvedCount || 0;
      const total = room.yearWinnersCount || 1;
      const key = `yb-wait:${room.code}:${room.roundIndex}:${me?.guessed ? 1 : 0}:${me?.yearResolved ? 1 : 0}:${done}/${total}:${state.uiLang}`;
      if (container.dataset.partyYearState !== key) {
        container.dataset.partyYearState = key;
        if (me?.guessed && me.yearResolved) {
          container.innerHTML = `
            ${buildPartyVerdictHtml(room, me)}
            <div class="bonus-year-wait">${escapeHtml(dict.partyBonusYearWaiting(done, total))}</div>`;
        } else {
          container.innerHTML = `
            <div class="bonus-year-wait">${icon('calendar', 14)}<span>${escapeHtml(dict.partyBonusYearOthersGuessing(done, total))}</span></div>`;
        }
      }
      container.hidden = false;
      return;
    }

    // 4. Reveal / Finished phase — personal verdict + multiplayer year breakdown
    if (room.status === 'reveal' || room.status === 'finished') {
      let myHtml = '';
      if (me?.guessed) {
        if (me.yearResolved) {
          myHtml = buildPartyVerdictHtml(room, me);
        } else if (room.revealSong?.year) {
          myHtml = `<div class="bonus-year-verdict is-miss"><span>${icon('calendar', 14)}<span>${escapeHtml(dict.partyBonusYearNoSubmit(room.revealSong.year))}</span></span></div>`;
        }
      }
      const breakdownHtml = buildPartyBreakdownHtml(room);
      if (!myHtml && !breakdownHtml) {
        clearParty(container);
        return;
      }
      const key = `rev:${room.code}:${room.roundIndex}:${room.version}:${state.uiLang}`;
      if (container.dataset.partyYearState !== key) {
        container.dataset.partyYearState = key;
        container.innerHTML = `${myHtml}${breakdownHtml}`;
      }
      container.hidden = false;
      return;
    }

    clearParty(container);
  }

  function updatePartyDraft(container, nextYear) {
    const party = getParty();
    const room = party?.getRoom();
    if (!room || !state.partyYearDraft || state.partyYearDraft.submitting) return;
    const draft = state.partyYearDraft;
    const clamped = Math.min(draft.maxYear, Math.max(draft.minYear, Math.round(Number(nextYear) || draft.guessYear)));
    draft.guessYear = clamped;
    const valEl = container?.querySelector('[data-by-val]');
    const sliderEl = container?.querySelector('[data-by-slider]');
    if (valEl) valEl.textContent = String(clamped);
    if (sliderEl) {
      sliderEl.value = String(clamped);
      const pct = draft.maxYear > draft.minYear ? ((clamped - draft.minYear) / (draft.maxYear - draft.minYear)) * 100 : 50;
      sliderEl.style.setProperty('--fill', `${pct.toFixed(1)}%`);
    }
  }

  async function submitParty(container, skip = false) {
    const party = getParty();
    if (!party?.isInMatch()) return;
    const room = party.getRoom();
    const me = room?.players?.find((p) => p.id === room.youId);
    if (!room || !room.bonusYearActive || !me?.guessed || me.yearResolved) return;
    const draft = getPartyDraft(room);
    if (draft.submitting) return;

    draft.submitting = true;
    container?.querySelectorAll('button, input').forEach((node) => { node.disabled = true; });
    try {
      const out = await party.submitYearGuess({ year: skip ? null : draft.guessYear, skip });
      draft.submitting = false;
      if (out && !out.skipped && !out.expired && out.diff === 0) {
        const winDiff = room.roundDifficulty || room.settings?.difficulty || 1;
        fireConfetti(el.confetti, DIFF_ACCENT_HEX[winDiff] || '#19df70', { festive: state.christmasTheme });
      }
    } catch {
      draft.submitting = false;
      const latestRoom = party.getRoom();
      const latestMe = latestRoom?.players?.find((p) => p.id === latestRoom.youId);
      if (latestRoom) renderPartyIn(container, latestRoom, latestMe);
    }
  }

  function wireBoxEvents(box, isPartyOnly = false) {
    if (!box) return;
    let activeDrag = null; // { hitEl, slider, pointerId }

    const applyPointerToYearSlider = (slider, clientX) => {
      if (!slider || slider.disabled) return;
      const rect = slider.getBoundingClientRect();
      if (rect.width <= 0) return;
      const min = Number(slider.min);
      const max = Number(slider.max);
      if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return;
      // Align 13px visual thumb center directly under pointer/finger across full track
      const thumbHalf = 6.5;
      const usableW = Math.max(1, rect.width - thumbHalf * 2);
      const frac = Math.min(1, Math.max(0, (clientX - (rect.left + thumbHalf)) / usableW));
      const nextYear = Math.round(min + frac * (max - min));
      if (isPartyOnly || getParty()?.isInMatch()) {
        updatePartyDraft(box, nextYear);
      } else {
        updateSoloGuess(nextYear);
      }
    };

    box.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const hitEl = e.target.closest('[data-by-hit]');
      if (!hitEl) return;
      const slider = hitEl.querySelector('#bonusYearSlider, [data-by-slider]');
      if (!slider || slider.disabled) return;
      e.preventDefault();
      activeDrag = { hitEl, slider, pointerId: e.pointerId };
      hitEl.classList.add('is-dragging');
      try { hitEl.setPointerCapture(e.pointerId); } catch {}
      applyPointerToYearSlider(slider, e.clientX);
      try { slider.focus({ preventScroll: true }); } catch {}
    });

    box.addEventListener('pointermove', (e) => {
      if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
      applyPointerToYearSlider(activeDrag.slider, e.clientX);
    });

    const endSliderDrag = (e) => {
      if (!activeDrag || (e && e.pointerId !== activeDrag.pointerId)) return;
      const { hitEl, pointerId } = activeDrag;
      activeDrag = null;
      hitEl.classList.remove('is-dragging');
      try {
        if (hitEl.hasPointerCapture(pointerId)) hitEl.releasePointerCapture(pointerId);
      } catch {}
    };
    box.addEventListener('pointerup', endSliderDrag);
    box.addEventListener('pointercancel', endSliderDrag);

    box.addEventListener('input', (e) => {
      if (e.target?.matches('#bonusYearSlider, [data-by-slider]')) {
        if (isPartyOnly || getParty()?.isInMatch()) {
          updatePartyDraft(box, e.target.value);
        } else {
          updateSoloGuess(e.target.value);
        }
      }
    });

    box.addEventListener('click', (e) => {
      const isPartyCtx = isPartyOnly || getParty()?.isInMatch();
      const stepBtn = e.target.closest('[data-by-step]');
      if (stepBtn) {
        const delta = Number(stepBtn.dataset.byStep);
        if (isPartyCtx) {
          if (state.partyYearDraft && !state.partyYearDraft.submitting) {
            updatePartyDraft(box, state.partyYearDraft.guessYear + delta);
          }
        } else if (state.bonusYear && !state.bonusYear.resolved) {
          updateSoloGuess(state.bonusYear.guessYear + delta);
        }
        return;
      }
      if (e.target.closest('[data-by-lock]')) {
        if (isPartyCtx) submitParty(box, false);
        else resolveSolo(false);
        return;
      }
      if (e.target.closest('[data-by-skip]')) {
        if (isPartyCtx) submitParty(box, true);
        else resolveSolo(true);
      }
    });

    box.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const isPartyCtx = isPartyOnly || getParty()?.isInMatch();
      if (isPartyCtx) {
        const room = getParty()?.getRoom();
        const me = room?.players?.find((p) => p.id === room.youId);
        if (room?.bonusYearActive && me?.guessed && !me.yearResolved && !state.partyYearDraft?.submitting) {
          e.preventDefault();
          e.stopPropagation();
          submitParty(box, false);
        }
      } else if (state.bonusYear && !state.bonusYear.resolved) {
        e.preventDefault();
        e.stopPropagation();
        resolveSolo(false);
      }
    });
  }

  function wireEvents() {
    wireBoxEvents(el.bonusYearBox, false);
    wireBoxEvents(el.partyBonusYearBox, true);
  }

  return {
    isMasking,
    renderResultMeta,
    setupSolo,
    renderSolo,
    updateSoloGuess,
    resolveSolo,
    clearParty,
    renderPartyIn,
    updatePartyDraft,
    submitParty,
    wireEvents
  };
}
