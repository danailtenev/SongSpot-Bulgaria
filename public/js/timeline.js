export function createTimelineController({
  state,
  el,
  audio,
  getParty,
  getActiveStages,
  getCurrentStageSec,
  renderPlayButtonIcon,
  renderCoverPreviewIcon
}) {
  function getUnlockedPercentage() {
    const stages = getActiveStages();
    const totalWeight = stages.reduce((acc, s) => acc + s.weight, 0);
    const clampedIdx = Math.min(state.stageIdx, stages.length - 1);
    let unlockedWeight = 0;
    for (let i = 0; i <= clampedIdx; i++) {
      unlockedWeight += stages[i].weight;
    }
    return totalWeight > 0 ? (unlockedWeight / totalWeight) * 100 : 100;
  }

  /**
   * Piecewise-linear mapping between audio seconds and visual timeline percentage,
   * so every segment divider (0.1s | 0.5s | 2s | 8s | 15s) matches exact timestamps.
   */
  function secToTimelinePct(sec) {
    const stages = getActiveStages();
    const totalWeight = stages.reduce((acc, s) => acc + s.weight, 0);
    if (totalWeight <= 0 || stages.length === 0) return 0;
    const clamped = Math.max(0, sec);
    let accPct = 0;
    let prevSec = 0;
    for (const st of stages) {
      const segPct = (st.weight / totalWeight) * 100;
      if (clamped <= st.sec) {
        const span = Math.max(0.0001, st.sec - prevSec);
        const frac = (clamped - prevSec) / span;
        return accPct + segPct * Math.min(1, Math.max(0, frac));
      }
      accPct += segPct;
      prevSec = st.sec;
    }
    return 100;
  }

  function timelinePctToSec(pct) {
    const stages = getActiveStages();
    const totalWeight = stages.reduce((acc, s) => acc + s.weight, 0);
    if (totalWeight <= 0 || stages.length === 0) return 0;
    const clampedPct = Math.max(0, Math.min(100, pct));
    let accPct = 0;
    let prevSec = 0;
    for (const st of stages) {
      const segPct = (st.weight / totalWeight) * 100;
      if (clampedPct <= accPct + segPct + 1e-9) {
        const frac = segPct > 0 ? (clampedPct - accPct) / segPct : 0;
        return prevSec + (st.sec - prevSec) * Math.min(1, Math.max(0, frac));
      }
      accPct += segPct;
      prevSec = st.sec;
    }
    return stages[stages.length - 1].sec;
  }

  function formatScrubTime(sec, maxSec) {
    const clamped = Math.max(0, Math.min(maxSec, sec));
    if (maxSec <= 0.5) return `${clamped.toFixed(2)}s`;
    return `${clamped.toFixed(1)}s`;
  }

  function resetScrubVisuals() {
    state.isScrubbing = false;
    el.progressTrack.classList.remove('is-scrubbing');
    el.progressPlayhead.classList.remove('is-scrubbing');
    if (el.progressHoverLine) el.progressHoverLine.classList.remove('is-visible');
    if (el.progressScrubTooltip) el.progressScrubTooltip.hidden = true;
  }

  function renderTimeline() {
    const stages = getActiveStages();
    const totalWeight = stages.reduce((acc, s) => acc + s.weight, 0);
    const clampedIdx = Math.min(state.stageIdx, stages.length - 1);

    el.progressTrack.querySelectorAll('.progress-segment').forEach((n) => n.remove());
    const insertAnchor = el.progressHoverLine || el.progressPlayhead;

    stages.forEach((st, idx) => {
      const seg = document.createElement('div');
      seg.className = 'progress-segment' + (idx <= clampedIdx ? ' is-unlocked' : '');
      seg.style.width = `${(st.weight / totalWeight) * 100}%`;
      el.progressTrack.insertBefore(seg, insertAnchor);
    });

    const unlockedPct = getUnlockedPercentage();
    const markerLeft = Math.min(97.5, Math.max(3, unlockedPct));
    const stageSec = stages[clampedIdx].sec;

    el.progressMarker.style.left = `${markerLeft}%`;
    el.progressMarkerLabel.textContent = `${stageSec}s`;
    el.progressTrack.setAttribute('aria-valuemax', String(stageSec));
    if (!audio.isPlaying && !state.isScrubbing) {
      el.playDurationReadout.textContent = `${stageSec}s`;
      el.progressTrack.setAttribute('aria-valuenow', '0');
    }
  }

  function wireEvents() {
    // Audio Engine playback state callback -> animate play button & timeline sweep
    audio.onStateChange = (isPlaying, currentSec = 0) => {
      renderPlayButtonIcon(isPlaying, false);
      renderCoverPreviewIcon(isPlaying);
      if (state.isScrubbing) return;
      if (isPlaying && !state.roundOver) {
        const stageSec = getCurrentStageSec();
        const unlockedPct = getUnlockedPercentage();
        const pct = Math.min(unlockedPct, secToTimelinePct(currentSec));
        el.progressPlayhead.classList.add('is-playing');
        el.progressPlayhead.style.width = `${pct}%`;
        el.progressTrack.setAttribute('aria-valuenow', currentSec.toFixed(2));
        el.playDurationReadout.textContent = `${formatScrubTime(currentSec, stageSec)} / ${stageSec}s`;
      } else {
        el.progressPlayhead.classList.remove('is-playing');
        el.progressPlayhead.style.width = '0%';
        el.progressTrack.setAttribute('aria-valuenow', '0');
        el.playDurationReadout.textContent = `${getCurrentStageSec()}s`;
      }
    };

    const getPointerTimelinePos = (clientX) => {
      const rect = el.progressTrack.getBoundingClientRect();
      const rawPct = rect.width > 0 ? ((clientX - rect.left) / rect.width) * 100 : 0;
      const unlockedPct = getUnlockedPercentage();
      const clampedPct = Math.max(0, Math.min(unlockedPct, rawPct));
      const maxSec = getCurrentStageSec();
      const sec = Math.max(0, Math.min(maxSec, timelinePctToSec(clampedPct)));
      return { rawPct, unlockedPct, clampedPct, sec, maxSec };
    };

    const showScrubTooltip = (pct, sec, maxSec) => {
      if (!el.progressScrubTooltip) return;
      const safeLeft = Math.min(95, Math.max(5, pct));
      el.progressScrubTooltip.style.left = `${safeLeft}%`;
      el.progressScrubTooltip.textContent = formatScrubTime(sec, maxSec);
      el.progressScrubTooltip.hidden = false;
    };

    const canScrubActiveAudio = () => {
      const party = getParty();
      if (party?.isInMatch()) {
        const room = party.getRoom();
        return Boolean(room && room.status === 'playing' && party.isAudioReady());
      }
      return Boolean(state.audioReady && state.currentRound && !state.roundOver);
    };

    el.progressTrack.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (!canScrubActiveAudio()) return;

      const pos = getPointerTimelinePos(e.clientX);
      if (pos.rawPct > pos.unlockedPct + 1.5) return;

      e.preventDefault();
      state.isScrubbing = true;
      state.scrubSec = pos.sec;

      audio.stopInternal(false);
      renderPlayButtonIcon(false, false);

      try { el.progressTrack.setPointerCapture(e.pointerId); } catch {}

      el.progressTrack.classList.add('is-scrubbing');
      el.progressPlayhead.classList.remove('is-playing');
      el.progressPlayhead.classList.add('is-scrubbing');
      el.progressPlayhead.style.width = `${pos.clampedPct}%`;
      if (el.progressHoverLine) el.progressHoverLine.classList.remove('is-visible');
      showScrubTooltip(pos.clampedPct, pos.sec, pos.maxSec);
      el.progressTrack.setAttribute('aria-valuenow', pos.sec.toFixed(2));
      el.playDurationReadout.textContent = `${formatScrubTime(pos.sec, pos.maxSec)} / ${pos.maxSec}s`;
    });

    el.progressTrack.addEventListener('pointermove', (e) => {
      if (!canScrubActiveAudio()) {
        if (!state.isScrubbing) resetScrubVisuals();
        return;
      }

      const pos = getPointerTimelinePos(e.clientX);
      if (state.isScrubbing) {
        state.scrubSec = pos.sec;
        el.progressPlayhead.style.width = `${pos.clampedPct}%`;
        showScrubTooltip(pos.clampedPct, pos.sec, pos.maxSec);
        el.progressTrack.setAttribute('aria-valuenow', pos.sec.toFixed(2));
        el.playDurationReadout.textContent = `${formatScrubTime(pos.sec, pos.maxSec)} / ${pos.maxSec}s`;
        return;
      }

      if (pos.rawPct >= 0 && pos.rawPct <= pos.unlockedPct) {
        if (el.progressHoverLine) {
          el.progressHoverLine.style.left = `${pos.clampedPct}%`;
          el.progressHoverLine.classList.add('is-visible');
        }
        showScrubTooltip(pos.clampedPct, pos.sec, pos.maxSec);
      } else {
        if (el.progressHoverLine) el.progressHoverLine.classList.remove('is-visible');
        if (el.progressScrubTooltip) el.progressScrubTooltip.hidden = true;
      }
    });

    el.progressTrack.addEventListener('pointerleave', () => {
      if (!state.isScrubbing) {
        if (el.progressHoverLine) el.progressHoverLine.classList.remove('is-visible');
        if (el.progressScrubTooltip) el.progressScrubTooltip.hidden = true;
      }
    });

    const finishScrub = (e, shouldPlay) => {
      if (!state.isScrubbing) return;
      try {
        if (e && el.progressTrack.hasPointerCapture(e.pointerId)) {
          el.progressTrack.releasePointerCapture(e.pointerId);
        }
      } catch {}

      const targetSec = state.scrubSec;
      resetScrubVisuals();

      if (shouldPlay && canScrubActiveAudio()) {
        audio.playFrom(targetSec, getCurrentStageSec());
      } else {
        el.progressPlayhead.style.width = '0%';
        el.playDurationReadout.textContent = `${getCurrentStageSec()}s`;
      }
    };

    el.progressTrack.addEventListener('pointerup', (e) => finishScrub(e, true));
    el.progressTrack.addEventListener('pointercancel', (e) => finishScrub(e, false));

    el.progressTrack.addEventListener('keydown', (e) => {
      if (!canScrubActiveAudio()) return;
      const maxSec = getCurrentStageSec();
      const step = maxSec <= 0.5 ? 0.05 : maxSec <= 2 ? 0.25 : 0.5;
      const current = Number(el.progressTrack.getAttribute('aria-valuenow')) || 0;
      let next = null;
      if (e.key === 'ArrowRight') next = Math.min(Math.max(0, maxSec - 0.05), current + step);
      else if (e.key === 'ArrowLeft') next = Math.max(0, current - step);
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = Math.max(0, maxSec - 0.1);
      if (next !== null) {
        e.preventDefault();
        audio.playFrom(next, maxSec);
      }
    });
  }

  return {
    getUnlockedPercentage,
    secToTimelinePct,
    timelinePctToSec,
    formatScrubTime,
    resetScrubVisuals,
    renderTimeline,
    wireEvents
  };
}
