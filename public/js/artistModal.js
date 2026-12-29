import { GENRES, getLabel } from './i18n.js?v=20';
import { normalizeBgPhonetic } from './searchEngine.js?v=9';
import { escapeHtml } from './utils.js?v=1';

export function createArtistModalController({
  state,
  el,
  getDict,
  openDrawer,
  formatArtistDisplayName,
  recomputeEraCounts,
  savePrefs,
  applyThemeAndPrefsUI,
  startNewRound
}) {
  function open({ initialArtists = null, onApply = null } = {}) {
    if (!el.artistModal) return;
    openDrawer(false);
    state.artistModalOnApply = typeof onApply === 'function' ? onApply : null;
    state.artistDraft = new Set(Array.isArray(initialArtists) ? initialArtists : state.selectedArtists);
    el.artistSearchInput.value = '';
    el.artistSearchInput.placeholder = getDict().artistSearchPlaceholder;
    el.artistBackdrop.hidden = false;
    el.artistModal.hidden = false;
    render();
    setTimeout(() => el.artistSearchInput.focus(), 20);
  }

  function close() {
    if (!el.artistModal) return;
    state.artistModalOnApply = null;
    el.artistBackdrop.hidden = true;
    el.artistModal.hidden = true;
  }

  function isOpen() {
    return Boolean(el.artistModal && !el.artistModal.hidden);
  }

  function render() {
    if (!el.artistPickerList) return;
    const dict = getDict();
    const q = (el.artistSearchInput.value || '').trim();
    const qLower = q.toLowerCase();
    const qPhon = normalizeBgPhonetic(q);

    const draftArr = [...state.artistDraft];
    if (draftArr.length > 0) {
      el.artistSelectedChips.hidden = false;
      el.artistSelectedChips.innerHTML = draftArr.map((name) => `
        <button type="button" class="artist-sel-pill" data-draft-remove="${escapeHtml(name)}">
          <span>${escapeHtml(formatArtistDisplayName(name))}</span>
          <span aria-hidden="true">✕</span>
        </button>
      `).join('');
    } else {
      el.artistSelectedChips.hidden = true;
      el.artistSelectedChips.innerHTML = '';
    }

    let matches = state.artistDirectory;
    if (q) {
      matches = state.artistDirectory.filter((a) =>
        a.name.toLowerCase().includes(qLower) ||
        a.nameLatin.toLowerCase().includes(qLower) ||
        (qPhon && a.phon.includes(qPhon))
      );
    } else {
      const sel = [];
      const rest = [];
      for (const a of state.artistDirectory) {
        if (state.artistDraft.has(a.name)) sel.push(a);
        else rest.push(a);
      }
      matches = [...sel, ...rest];
    }

    const shown = matches.slice(0, 80);
    if (shown.length === 0) {
      el.artistPickerList.innerHTML = `<div class="modal-sub" style="padding:16px;text-align:center;">${escapeHtml(dict.artistNoMatch)}</div>`;
    } else {
      el.artistPickerList.innerHTML = shown.map((a) => {
        const isSel = state.artistDraft.has(a.name);
        const disp = state.scriptMode === 'latin' ? (a.nameLatin || a.name) : a.name;
        const genreNames = [...a.genres].slice(0, 2).map((gid) => {
          const g = GENRES.find((item) => item.id === gid);
          return g ? getLabel(g, state.uiLang) : gid;
        }).join(', ');
        return `
          <button type="button" class="artist-pick-row ${isSel ? 'is-selected' : ''}" data-pick-artist="${escapeHtml(a.name)}">
            <span>${isSel ? '✓ ' : ''}${escapeHtml(disp)}</span>
            <span class="artist-pick-meta">
              <span>${escapeHtml(genreNames)}</span>
              <strong>${a.count}</strong>
            </span>
          </button>`;
      }).join('');
    }

    el.artistApplyBtn.textContent = draftArr.length > 0
      ? `${dict.artistApply} (${draftArr.length})`
      : dict.allArtists;
  }

  function wireEvents() {
    el.railArtistsBtn?.addEventListener('click', () => open());
    el.drawerArtistsBtn?.addEventListener('click', () => open());
    el.artistCloseBtn?.addEventListener('click', close);
    el.artistBackdrop?.addEventListener('click', close);
    el.artistSearchInput?.addEventListener('input', render);

    el.artistSelectedChips?.addEventListener('click', (e) => {
      const pill = e.target.closest('[data-draft-remove]');
      if (!pill) return;
      state.artistDraft.delete(pill.dataset.draftRemove);
      render();
    });

    el.artistPickerList?.addEventListener('click', (e) => {
      const row = e.target.closest('[data-pick-artist]');
      if (!row) return;
      const name = row.dataset.pickArtist;
      if (state.artistDraft.has(name)) {
        state.artistDraft.delete(name);
      } else if (state.artistDraft.size < 20) {
        state.artistDraft.add(name);
      }
      render();
    });

    el.artistClearBtn?.addEventListener('click', () => {
      state.artistDraft.clear();
      render();
    });

    el.artistApplyBtn?.addEventListener('click', () => {
      const picked = [...state.artistDraft];
      const customApply = state.artistModalOnApply;
      close();
      if (customApply) {
        customApply(picked);
        return;
      }
      state.selectedArtists = picked;
      state.isDailyMode = false;
      state.dailyMeta = null;
      recomputeEraCounts();
      savePrefs();
      applyThemeAndPrefsUI();
      startNewRound();
    });
  }

  return { open, close, render, isOpen, wireEvents };
}
