import { GENRES, getLabel } from './i18n.js?v=20';
import { icon } from './icons.js?v=2';
import { clearStatsHistory } from './statsStore.js?v=8';
import { FALLBACK_COVER_THUMB, escapeHtml } from './utils.js?v=1';

export function createStatsModalController({ state, el, getDict, openDrawer }) {
  function open() {
    if (!el.statsModal) return;
    openDrawer(false);
    el.statsBackdrop.hidden = false;
    el.statsModal.hidden = false;
    render();
  }

  function close() {
    if (!el.statsModal) return;
    el.statsBackdrop.hidden = true;
    el.statsModal.hidden = true;
  }

  function isOpen() {
    return Boolean(el.statsModal && !el.statsModal.hidden);
  }

  function render() {
    if (!el.statsModalBody) return;
    const dict = getDict();
    const byGenre = state.statsStore.byGenre || {};
    const all = byGenre.all || { played: 0, wins: 0, streak: 0, bestStreak: 0, totalWinSec: 0 };
    const history = state.statsStore.history || [];
    const winRate = all.played > 0 ? `${Math.round((all.wins / all.played) * 100)}%` : '—';
    const avgSec = all.wins > 0 ? `${(all.totalWinSec / all.wins).toFixed(2).replace(/\.?0+$/, '')}s` : '—';

    const summaryHtml = `
      <div class="stats-summary-grid">
        <div class="stats-card">
          <div class="stats-card-val">${winRate}</div>
          <div class="stats-card-lbl">${escapeHtml(dict.statsWinRate)}</div>
        </div>
        <div class="stats-card">
          <div class="stats-card-val">${avgSec}</div>
          <div class="stats-card-lbl">${escapeHtml(dict.statsAvgClip)}</div>
        </div>
        <div class="stats-card">
          <div class="stats-card-val">${all.played}</div>
          <div class="stats-card-lbl">${escapeHtml(dict.statsPlayed)}</div>
        </div>
        <div class="stats-card">
          <div class="stats-card-val">${icon('flame', 15)}<span>${state.dailyStore.streak || 0}</span></div>
          <div class="stats-card-lbl">${escapeHtml(dict.dailyStreakLbl)}</div>
        </div>
      </div>`;

    const yb = state.statsStore.yearBonus || { played: 0, exact: 0, close: 0, totalDiff: 0 };
    const yearBonusHtml = yb.played > 0 ? `
      <div class="stats-section-heading"><span>${icon('calendar', 13)}<span>${escapeHtml(dict.bonusYearStatsTitle)} (${yb.played})</span></span></div>
      <div class="year-bonus-stats-grid">
        <div class="stats-card">
          <div class="stats-card-val">${yb.exact}</div>
          <div class="stats-card-lbl">${escapeHtml(dict.bonusYearStatsExact)}</div>
        </div>
        <div class="stats-card">
          <div class="stats-card-val">${yb.exact + yb.close}</div>
          <div class="stats-card-lbl">${escapeHtml(dict.bonusYearStatsClose)}</div>
        </div>
        <div class="stats-card">
          <div class="stats-card-val">${escapeHtml(dict.bonusYearAvgUnit((yb.totalDiff / yb.played).toFixed(1).replace(/\.0$/, '')))}</div>
          <div class="stats-card-lbl">${escapeHtml(dict.bonusYearStatsAvg)}</div>
        </div>
      </div>` : '';

    if (all.played === 0 && history.length === 0) {
      el.statsModalBody.innerHTML = `${summaryHtml}${yearBonusHtml}<p class="modal-sub" style="text-align:center;padding:18px 8px;">${escapeHtml(dict.statsEmpty)}</p>`;
      return;
    }

    const genreRows = GENRES
      .filter((g) => g.id !== 'all' && byGenre[g.id]?.played > 0)
      .map((g) => ({ meta: g, stats: byGenre[g.id] }))
      .sort((a, b) => b.stats.played - a.stats.played);

    const genreHtml = genreRows.length > 0 ? `
      <div class="stats-section-heading"><span>${escapeHtml(dict.statsByGenre)}</span></div>
      <div class="genre-stats-list">
        ${genreRows.map(({ meta, stats }) => {
          const pct = Math.round((stats.wins / stats.played) * 100);
          const gAvg = stats.wins > 0 ? `${(stats.totalWinSec / stats.wins).toFixed(2).replace(/\.?0+$/, '')}s` : '—';
          return `
            <div class="genre-stat-row">
              <div class="genre-stat-top">
                <strong>${escapeHtml(getLabel(meta, state.uiLang))}</strong>
                <span class="genre-stat-nums">${stats.wins}/${stats.played} (${pct}%) · ${gAvg} · ${icon('flame', 11)}${stats.bestStreak || 0}</span>
              </div>
              <div class="genre-stat-bar-track"><div class="genre-stat-bar-fill" style="width:${pct}%"></div></div>
            </div>`;
        }).join('')}
      </div>` : '';

    const historyHtml = history.length > 0 ? `
      <div class="stats-section-heading">
        <span>${escapeHtml(dict.statsRecent)} (${history.length})</span>
        <button id="clearHistoryBtn" type="button" class="mode-banner-action">${escapeHtml(dict.statsClearHistory)}</button>
      </div>
      <div class="history-list">
        ${history.map((item) => {
          const title = state.scriptMode === 'latin' ? (item.titleLatin || item.title) : item.title;
          const artist = state.scriptMode === 'latin' ? (item.artistLatin || item.artist) : item.artist;
          const gMeta = GENRES.find((g) => g.id === item.genre);
          const modeTag = item.mode === 'daily'
            ? icon('calendar', 12)
            : (item.mode === 'artist' ? icon('mic', 12) : '');
          const ytHtml = item.youtubeId
            ? ` · <a class="party-yt-link" style="margin:0" href="https://www.youtube.com/watch?v=${encodeURIComponent(item.youtubeId)}" target="_blank" rel="noopener noreferrer">YT ↗</a>`
            : '';
          return `
            <div class="history-row">
              <img class="history-thumb" src="${escapeHtml(item.coverUrl || FALLBACK_COVER_THUMB)}" alt="" loading="lazy" />
              <div class="history-info">
                <div class="history-title">${modeTag}${escapeHtml(title)}</div>
                <div class="history-sub">${escapeHtml(artist)}${gMeta ? ` · ${escapeHtml(getLabel(gMeta, state.uiLang))}` : ''}${ytHtml}</div>
              </div>
              <span class="history-badge ${item.won ? 'is-win' : 'is-loss'}">${item.won ? `✓ ${item.usedSec}s` : '✕'}</span>
            </div>`;
        }).join('')}
      </div>` : '';

    el.statsModalBody.innerHTML = `${summaryHtml}${yearBonusHtml}${genreHtml}${historyHtml}`;
    el.statsModalBody.querySelector('#clearHistoryBtn')?.addEventListener('click', () => {
      clearStatsHistory(state.statsStore);
      render();
    });
  }

  function wireEvents() {
    el.railStatsRow?.addEventListener('click', open);
    el.drawerStatsBtn?.addEventListener('click', open);
    el.statsCloseBtn?.addEventListener('click', close);
    el.statsBackdrop?.addEventListener('click', close);
  }

  return { open, close, render, isOpen, wireEvents };
}
