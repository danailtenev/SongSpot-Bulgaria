import { GENRES, DIFFICULTIES, getLabel } from './i18n.js?v=20';
import { normalizeArtistKey, songMatchesSelectedArtists } from './searchEngine.js?v=9';
import { icon } from './icons.js?v=2';
import {
  escapeHtml as esc,
  copyTextToClipboard as copyText,
  buildSpotifyUrl,
  FALLBACK_COVER_THUMB as FALLBACK_RECAP_THUMB
} from './utils.js?v=1';

const PARTY_SESSION_KEY = 'songspot_bg_party_session_v1';
const PARTY_SESSION_MAX_AGE_MS = 2 * 60 * 60 * 1000;

function savePartySession(s) {
  if (!s || !s.code || !s.playerId || !s.token) return;
  try {
    sessionStorage.setItem(PARTY_SESSION_KEY, JSON.stringify({
      code: s.code,
      playerId: s.playerId,
      token: s.token,
      savedAt: Date.now()
    }));
  } catch {}
}

function loadPartySession() {
  try {
    const raw = sessionStorage.getItem(PARTY_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.code || !parsed.playerId || !parsed.token) return null;
    if (parsed.savedAt && Date.now() - Number(parsed.savedAt) > PARTY_SESSION_MAX_AGE_MS) {
      sessionStorage.removeItem(PARTY_SESSION_KEY);
      return null;
    }
    return { code: String(parsed.code).toUpperCase(), playerId: String(parsed.playerId), token: String(parsed.token) };
  } catch {
    return null;
  }
}

function clearPartySession() {
  try {
    sessionStorage.removeItem(PARTY_SESSION_KEY);
  } catch {}
}

export function createPartyController({ audio, getState, getDict, onSyncState, onExit, openArtistPicker }) {
  const stagePanel = document.getElementById('partyStagePanel');
  const railBoard = document.getElementById('railPartyBoard');
  const inlineBoard = document.getElementById('partyInlineScoreboard');
  const endBoard = document.getElementById('partyEndLeaderboard');

  let active = false;
  let session = null; // { code, playerId, token }
  let room = null;
  let lastVersion = 0;

  let ws = null;
  let wsConnected = false;
  let wsReconnectTimer = null;
  let wsReconnectDelay = 900;
  let wsPingTimer = null;
  let fallbackPollTimer = null;

  // RTT-calibrated server - client clock offset (ms)
  let clockOffset = 0;
  let bestRtt = Infinity;

  let loadedRoundKey = null;
  let playedStageKey = null;
  let audioReady = false;
  let audioFailed = false;
  let playScheduleTimer = null;
  let hudTickTimer = null;

  let prefillCode = '';
  let inviteMode = false;
  let lobbyExcludeOpen = false;
  let draggingPartyEra = false;
  let draftPartyYears = null;
  let lastTickSec = -1;
  let mobileBoardOpen = null;
  let entryNotice = '';
  let pendingHostAction = null; // { kind: 'kick'|'host', targetId, timer }
  let nickname = '';
  try {
    nickname = localStorage.getItem('songspot_bg_nickname') || '';
  } catch {}

  function clearPendingHostAction() {
    if (pendingHostAction?.timer) clearTimeout(pendingHostAction.timer);
    pendingHostAction = null;
  }

  function saveNick(n) {
    nickname = String(n || '').trim().slice(0, 20);
    try { localStorage.setItem('songspot_bg_nickname', nickname); } catch {}
  }

  function isOpen() {
    return active;
  }

  function isInMatch() {
    return Boolean(active && room && room.status !== 'lobby');
  }

  function getRoom() {
    return room;
  }

  function isAudioReady() {
    return audioReady;
  }

  function clearPlaySchedule() {
    if (playScheduleTimer) {
      clearTimeout(playScheduleTimer);
      playScheduleTimer = null;
    }
  }

  function stopHudTicker() {
    if (hudTickTimer) {
      clearInterval(hudTickTimer);
      hudTickTimer = null;
    }
  }

  function disconnectTransport() {
    wsConnected = false;
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    if (wsPingTimer) {
      clearInterval(wsPingTimer);
      wsPingTimer = null;
    }
    if (fallbackPollTimer) {
      clearInterval(fallbackPollTimer);
      fallbackPollTimer = null;
    }
    if (ws) {
      const old = ws;
      ws = null;
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try { old.close(1000); } catch {}
    }
  }

  function sendWsJson(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(obj));
        return true;
      } catch {}
    }
    return false;
  }

  function sendClockPing() {
    sendWsJson({ type: 'ping', cNow: Date.now() });
  }

  function connectTransport() {
    disconnectTransport();
    if (!session || !active) return;

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/api/party/${encodeURIComponent(session.code)}/ws?playerId=${encodeURIComponent(session.playerId)}&token=${encodeURIComponent(session.token)}`;

    const openSocket = () => {
      if (!session || !active) return;
      try {
        const sock = new WebSocket(wsUrl);
        ws = sock;

        sock.onopen = () => {
          if (ws !== sock) return;
          wsConnected = true;
          wsReconnectDelay = 900;
          bestRtt = Infinity;
          sendClockPing();
          if (wsPingTimer) clearInterval(wsPingTimer);
          wsPingTimer = setInterval(sendClockPing, 15_000);
          updateWsDot();
          // Re-send ready if audio finished decoding while socket was reconnecting
          if (room?.status === 'loading' && audioReady) {
            sendWsJson({ type: 'ready', roundIndex: room.roundIndex });
          }
        };

        sock.onmessage = (ev) => {
          if (ws !== sock) return;
          let msg;
          try {
            msg = JSON.parse(ev.data);
          } catch {
            return;
          }
          if (msg.type === 'pong' && msg.cNow && msg.sNow) {
            const now = Date.now();
            const rtt = Math.max(0, now - Number(msg.cNow));
            const sample = Number(msg.sNow) - (Number(msg.cNow) + rtt / 2);
            if (rtt <= bestRtt + 40) {
              bestRtt = Math.min(bestRtt, rtt);
              clockOffset = bestRtt === rtt ? sample : clockOffset * 0.7 + sample * 0.3;
            }
            return;
          }
          if (msg.type === 'kicked') {
            handleKickedFromRoom();
            return;
          }
          if (msg.type === 'state' && msg.state) {
            handleRoomState(msg.state);
          }
        };

        sock.onclose = (ev) => {
          if (ws !== sock) return;
          ws = null;
          wsConnected = false;
          if (wsPingTimer) {
            clearInterval(wsPingTimer);
            wsPingTimer = null;
          }
          updateWsDot();
          if (!session || !active) return;
          if (ev.code === 4003) {
            handleKickedFromRoom();
            return;
          }
          if (ev.code === 4001 || ev.code === 1008) return;
          wsReconnectTimer = setTimeout(() => {
            wsReconnectDelay = Math.min(4000, Math.round(wsReconnectDelay * 1.5));
            openSocket();
          }, wsReconnectDelay);
        };

        sock.onerror = () => {
          // onclose handles reconnect cleanly
        };
      } catch {
        wsConnected = false;
      }
    };

    openSocket();

    // Automatic HTTP /state fallback ONLY when WebSocket is not open (e.g. reconnecting or strict firewall)
    fallbackPollTimer = setInterval(async () => {
      if (!session || !active) return;
      if (ws && ws.readyState === WebSocket.OPEN) return;
      try {
        const res = await fetch(`/api/party/${encodeURIComponent(session.code)}/state?playerId=${encodeURIComponent(session.playerId)}&token=${encodeURIComponent(session.token)}`);
        if (res.status === 404 || res.status === 401) {
          clearPartySession();
          await leaveCurrentRoom(true);
          render();
          onSyncState?.(null, { statusChanged: true, audioReady: false, wsConnected: false });
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        if (data?.state) handleRoomState(data.state);
      } catch {}
    }, 2000);
  }

  function updateWsDot() {
    const dot = document.getElementById('partyWsDot');
    if (dot) dot.classList.toggle('is-reconnecting', !wsConnected);
  }

  async function apiPost(path, payload = {}) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function handleKickedFromRoom() {
    clearPartySession();
    entryNotice = getDict().partyKickedNotice;
    await leaveCurrentRoom(true);
    prefillCode = '';
    inviteMode = false;
    clearPartyQueryParam();
    render();
    onSyncState?.(null, { statusChanged: true, audioReady: false, wsConnected: false });
  }

  async function leaveCurrentRoom(silent = false) {
    clearPlaySchedule();
    stopHudTicker();
    disconnectTransport();
    clearPendingHostAction();
    clearPartySession();
    audio.stop();
    if (session && !silent) {
      const s = session;
      session = null;
      fetch(`/api/party/${encodeURIComponent(s.code)}/leave`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId: s.playerId, token: s.token })
      }).catch(() => {});
    } else {
      session = null;
    }
    room = null;
    lastVersion = 0;
    loadedRoundKey = null;
    playedStageKey = null;
    audioReady = false;
    audioFailed = false;
    draggingPartyEra = false;
    draftPartyYears = null;
    document.body.classList.remove('mode-party-match');
    if (railBoard) {
      railBoard.hidden = true;
      railBoard.innerHTML = '';
    }
    if (inlineBoard) {
      inlineBoard.hidden = true;
      inlineBoard.classList.remove('is-podium');
      inlineBoard.innerHTML = '';
    }
    if (endBoard) {
      endBoard.hidden = true;
      endBoard.innerHTML = '';
    }
  }

  async function tryResumeSession({ expectedCode = '' } = {}) {
    const saved = loadPartySession();
    if (!saved) return false;
    const cleanExpected = String(expectedCode || '').trim().toUpperCase();
    if (cleanExpected && saved.code !== cleanExpected) return false;

    try {
      const res = await fetch(
        `/api/party/${encodeURIComponent(saved.code)}/state?playerId=${encodeURIComponent(saved.playerId)}&token=${encodeURIComponent(saved.token)}`
      );
      if (res.status === 404 || res.status === 401) {
        clearPartySession();
        return false;
      }
      if (!res.ok) return false;
      const data = await res.json();
      if (!data?.state) return false;

      active = true;
      session = { code: saved.code, playerId: saved.playerId, token: saved.token };
      savePartySession(session);
      lastVersion = 0;
      prefillCode = '';
      inviteMode = false;
      entryNotice = '';
      audio.stop();
      document.body.classList.add('mode-party');
      connectTransport();
      handleRoomState(data.state);
      return true;
    } catch {
      return false;
    }
  }

  function clearPartyQueryParam() {
    if (window.history.replaceState) {
      const u = new URL(window.location.href);
      if (u.searchParams.has('party')) {
        u.searchParams.delete('party');
        window.history.replaceState({}, '', u.pathname + u.search);
      }
    }
  }

  function open({ joinCode = '' } = {}) {
    const cleanCode = String(joinCode || '').trim().toUpperCase().slice(0, 6);
    if (cleanCode.length === 6) {
      prefillCode = cleanCode;
      inviteMode = true;
    } else {
      prefillCode = '';
      inviteMode = false;
    }
    active = true;
    audio.stop();
    document.body.classList.add('mode-party');
    render();
    onSyncState?.(room, { enteredParty: true, statusChanged: true, audioReady, wsConnected });
  }

  async function close({ silent = false } = {}) {
    active = false;
    prefillCode = '';
    inviteMode = false;
    document.body.classList.remove('mode-party', 'mode-party-match');
    if (stagePanel) {
      stagePanel.hidden = true;
      stagePanel.innerHTML = '';
    }
    clearPartyQueryParam();
    await leaveCurrentRoom(false);
    if (!silent) onExit?.();
  }

  async function leaveToEntry() {
    await leaveCurrentRoom(false);
    prefillCode = '';
    inviteMode = false;
    clearPartyQueryParam();
    render();
    onSyncState?.(null, { statusChanged: true, audioReady: false, wsConnected: false });
  }

  function scheduleSyncedPlayback(stageKey) {
    if (!room || room.status !== 'playing' || !audioReady) return;
    if (playedStageKey === stageKey) return;
    playedStageKey = stageKey;
    clearPlaySchedule();

    const targetLocalMs = room.stagePlayAt ? (room.stagePlayAt - clockOffset) : Date.now();
    const delayMs = Math.max(0, Math.min(1500, targetLocalMs - Date.now()));
    const targetSec = room.stageSec;

    if (delayMs <= 20) {
      audio.playFrom(0, targetSec);
    } else {
      playScheduleTimer = setTimeout(() => {
        playScheduleTimer = null;
        if (room?.status === 'playing' && audioReady) {
          audio.playFrom(0, room.stageSec);
        }
      }, delayMs);
    }
  }

  async function loadAudioForRound(roundKey, targetRoundIdx) {
    if (!room?.audioUrl) return;
    audioReady = false;
    audioFailed = false;
    const ok = await audio.loadRoundAudio({
      songId: `party-${room.code}-${targetRoundIdx}`,
      audioUrl: room.audioUrl,
      directPreviewUrl: null,
      difficulty: room.roundDifficulty || room.settings?.difficulty || 1,
      clipSeed: typeof room.clipSeed === 'number' ? room.clipSeed : null
    });
    if (loadedRoundKey !== roundKey || !room) return;
    audioReady = ok;
    audioFailed = !ok;

    // Signal audio-ready barrier to server immediately
    if (room.status === 'loading' && room.roundIndex === targetRoundIdx) {
      if (!sendWsJson({ type: 'ready', roundIndex: targetRoundIdx }) && session) {
        apiPost(`/api/party/${encodeURIComponent(session.code)}/ready`, {
          playerId: session.playerId,
          token: session.token,
          roundIndex: targetRoundIdx
        }).then((r) => {
          if (r?.state) handleRoomState(r.state);
        }).catch(() => {});
      }
    }

    onSyncState?.(room, {
      audioLoaded: true,
      audioReady,
      audioFailed,
      wsConnected,
      me: room.players.find((p) => p.id === room.youId)
    });

    // If round already entered playing while this client was decoding, fire audio right away
    if (ok && room.status === 'playing') {
      scheduleSyncedPlayback(`${roundKey}:${room.stageIdx}`);
    }
  }

  function handleRoomState(nextRoom) {
    if (!nextRoom || !active) return;
    // Drop any out-of-order / stale state snapshots!
    if (typeof nextRoom.version === 'number' && nextRoom.version < lastVersion) {
      return;
    }
    if (typeof nextRoom.version === 'number') {
      lastVersion = nextRoom.version;
    }

    // Seed initial clockOffset from serverNow before first WS pong finishes
    if (!Number.isFinite(bestRtt) && nextRoom.serverNow) {
      clockOffset = nextRoom.serverNow - Date.now();
    }

    const prevStatus = room?.status;
    const prevRound = room?.roundIndex;
    const prevStage = room?.stageIdx;
    const prevHostId = room?.hostId;
    room = nextRoom;

    const statusChanged = prevStatus !== room.status;
    const roundChanged = prevRound !== room.roundIndex;
    const stageChanged = prevStage !== room.stageIdx;
    const hostChanged = prevHostId !== room.hostId;
    const inMatch = room.status !== 'lobby';

    document.body.classList.toggle('mode-party-match', inMatch);

    if (room.status === 'lobby') {
      clearPlaySchedule();
      stopHudTicker();
      audio.stop();
      loadedRoundKey = null;
      playedStageKey = null;
      audioReady = false;
      audioFailed = false;
      if (statusChanged) {
        draggingPartyEra = false;
        draftPartyYears = null;
      }
      if (statusChanged || hostChanged || stagePanel?.hidden) {
        render();
      } else {
        patchLobbyLive();
      }
      if (railBoard) railBoard.hidden = true;
      if (inlineBoard) inlineBoard.hidden = true;
      if (endBoard) endBoard.hidden = true;
      onSyncState?.(room, { statusChanged, roundChanged, stageChanged, audioReady, wsConnected });
      return;
    }

    // Active Match (loading | playing | reveal | finished) -> hide lobby panel, use REAL main stage!
    if (stagePanel) {
      stagePanel.hidden = true;
      stagePanel.innerHTML = '';
    }

    const roundKey = room.audioUrl ? `${room.code}:${room.roundIndex}:${room.audioUrl}` : null;

    if ((room.status === 'loading' || room.status === 'playing') && roundKey && roundKey !== loadedRoundKey) {
      clearPlaySchedule();
      loadedRoundKey = roundKey;
      playedStageKey = null;
      audioReady = false;
      audioFailed = false;
      loadAudioForRound(roundKey, room.roundIndex);
    }

    if (room.status === 'playing' && roundKey) {
      const stageKey = `${roundKey}:${room.stageIdx}`;
      if (audioReady && playedStageKey !== stageKey) {
        scheduleSyncedPlayback(stageKey);
      }
    }

    if ((room.status === 'year_bonus' || room.status === 'reveal' || room.status === 'finished') && (prevStatus === 'playing' || prevStatus === 'loading')) {
      clearPlaySchedule();
      if (audioReady) {
        audio.playFullPreview();
      }
    }

    if (statusChanged || roundChanged || stageChanged) {
      lastTickSec = -1;
    }

    renderScoreboards();
    startHudTicker();

    onSyncState?.(room, {
      statusChanged,
      roundChanged,
      stageChanged,
      hostChanged,
      audioReady,
      audioFailed,
      wsConnected,
      me: room.players.find((p) => p.id === room.youId)
    });
  }

  function startHudTicker() {
    stopHudTicker();
    if (
      !room ||
      (
        room.status !== 'playing' &&
        room.status !== 'year_bonus' &&
        room.status !== 'reveal' &&
        room.status !== 'loading' &&
        !(room.status === 'finished' && room.lobbyUnlockAt > 0)
      )
    ) {
      return;
    }

    const tick = () => {
      if (!room || !active) {
        stopHudTicker();
        return;
      }
      const fill = document.getElementById('partyHudTimerFill');
      const lbl = document.getElementById('partyHudTimerLbl');
      const nextBtn = document.getElementById('nextRoundBtn');
      const nextBtnTxt = document.getElementById('nextRoundBtnTxt');
      const nowServer = Date.now() + clockOffset;

      if (room.status === 'loading' && room.loadDeadlineAt > 0) {
        const rem = Math.max(0, room.loadDeadlineAt - nowServer);
        if (fill) fill.style.width = `${Math.min(100, (rem / 4000) * 100)}%`;
        if (lbl) lbl.textContent = `${room.readyCount || 0}/${room.activeCount || 1}`;
      } else if (room.status === 'playing' && room.stageEndsAt > 0) {
        const defaultDur = (room.settings?.stageDurationSec || 25) * 1000;
        const total = Math.max(1000, room.stageEndsAt - (room.stageStartedAt || room.stageEndsAt - defaultDur));
        const rem = Math.max(0, room.stageEndsAt - nowServer);
        const sec = Math.ceil(rem / 1000);
        if (fill) fill.style.width = `${Math.min(100, (rem / total) * 100)}%`;
        if (lbl) lbl.textContent = `${sec}s`;
        if (sec >= 1 && sec <= 3 && sec !== lastTickSec) {
          lastTickSec = sec;
          const me = room.players.find((p) => p.id === room.youId);
          if (me && !me.guessed) audio.playSfx?.('tick');
        }
      } else if (room.status === 'year_bonus' && room.yearBonusEndsAt > 0) {
        const total = Math.max(1000, room.yearBonusDurationMs || (room.settings?.stageDurationSec || 25) * 1000);
        const rem = Math.max(0, room.yearBonusEndsAt - nowServer);
        const sec = Math.ceil(rem / 1000);
        if (fill) fill.style.width = `${Math.min(100, (rem / total) * 100)}%`;
        if (lbl) lbl.textContent = `${sec}s`;
        if (nextBtnTxt) {
          nextBtnTxt.textContent = getDict().partyBonusYearTimerBtn(sec);
        }
        if (sec >= 1 && sec <= 3 && sec !== lastTickSec) {
          lastTickSec = sec;
          const me = room.players.find((p) => p.id === room.youId);
          if (me && me.guessed && !me.yearResolved) audio.playSfx?.('tick');
        }
      } else if (room.status === 'reveal' && room.revealEndsAt > 0) {
        const rem = Math.max(0, room.revealEndsAt - nowServer);
        const sec = Math.ceil(rem / 1000);
        if (fill) fill.style.width = `${Math.min(100, (rem / 9000) * 100)}%`;
        if (lbl) lbl.textContent = `${sec}s`;
        if (nextBtnTxt && room.hostId !== room.youId) {
          nextBtnTxt.textContent = getDict().partyNextIn(sec);
        }
      } else if (room.status === 'finished' && room.lobbyUnlockAt > 0) {
        const rem = Math.max(0, room.lobbyUnlockAt - nowServer);
        const isHost = room.hostId === room.youId;
        const rematchBtn = document.getElementById('partyRematchBtn');
        const rematchBtnTxt = document.getElementById('partyRematchBtnTxt');
        if (rem > 0) {
          const sec = Math.ceil(rem / 1000);
          if (isHost) {
            if (nextBtn) nextBtn.disabled = true;
            if (nextBtnTxt) nextBtnTxt.textContent = getDict().partyPlayAgainIn(sec);
            if (rematchBtn) rematchBtn.disabled = true;
            if (rematchBtnTxt) rematchBtnTxt.textContent = getDict().partyRematchIn(sec);
          }
        } else {
          if (isHost) {
            if (nextBtn) nextBtn.disabled = false;
            if (nextBtnTxt) nextBtnTxt.textContent = getDict().partyPlayAgain;
            if (rematchBtn) rematchBtn.disabled = false;
            if (rematchBtnTxt) rematchBtnTxt.textContent = getDict().partyRematchBtn;
          }
          stopHudTicker();
        }
      }
    };

    tick();
    hudTickTimer = setInterval(tick, 120);
  }

  function renderPlayersListHtml({ showHostControls = false } = {}) {
    if (!room) return '';
    const d = getDict();
    const isHost = room.hostId === room.youId;
    let competitorRank = 0;

    return room.players.map((p) => {
      const idx = p.spectating ? -1 : competitorRank++;
      const medal = room.status === 'finished' && !p.spectating
        ? (idx < 3 ? icon('award', 13, `rank-medal rank-medal--${idx + 1}`) : `${idx + 1}. `)
        : '';
      let badge = '';
      if (p.spectating) {
        badge = `<span class="party-p-badge is-spec">${icon('eye', 11)}<span>${esc(d.partySpectatorTag)}</span></span>`;
      } else if (p.isAfk && room.status !== 'lobby') {
        badge = `<span class="party-p-badge is-afk">${icon('moon', 11)}<span>${esc(d.partyAfkTag)}</span></span>`;
      } else if (room.status === 'loading') {
        badge = p.ready ? '<span class="party-p-badge is-win">✓</span>' : '<span class="party-p-badge is-skip">…</span>';
      } else if (room.status === 'playing') {
        if (p.guessed) {
          const yrTag = p.yearResolved && p.yearPoints > 0
            ? `<span class="party-p-badge is-year party-p-badge--extra">${icon('calendar', 11)}+${p.yearPoints}</span>`
            : '';
          const yrIcon = p.yearResolved ? ` ${icon('calendar', 11)}` : '';
          badge = `${yrTag}<span class="party-p-badge is-win">✓ ${p.guessedAtSec}s<span class="party-p-badge--extra"> (+${p.roundPoints})</span>${yrIcon}</span>`;
        } else if (p.rightArtist && p.outOfGuesses) badge = `<span class="party-p-badge is-close">${icon('target', 11)}${p.artistPoints > 0 ? `+${p.artistPoints}` : ''} · ${icon('lock', 11)}</span>`;
        else if (p.rightArtist) badge = `<span class="party-p-badge is-close">${icon('target', 11)}${p.artistPoints > 0 ? `+${p.artistPoints}` : ''}</span>`;
        else if (p.outOfGuesses) badge = `<span class="party-p-badge is-skip">${icon('lock', 11)}</span>`;
        else if (p.skippedStage) badge = `<span class="party-p-badge is-skip">${icon('skipForward', 11)}</span>`;
      } else if (room.status === 'year_bonus') {
        if (p.guessed) {
          if (p.yearResolved) {
            badge = p.yearPoints > 0
              ? `<span class="party-p-badge is-year">${icon('calendar', 11)}+${p.yearPoints}</span>`
              : `<span class="party-p-badge is-skip">${icon('calendar', 11)}✓</span>`;
          } else {
            badge = `<span class="party-p-badge is-close">${icon('calendar', 11)}…</span>`;
          }
        } else if (p.artistPoints > 0) {
          badge = `<span class="party-p-badge is-close">${icon('target', 11)}+${p.artistPoints}</span>`;
        }
      } else if ((room.status === 'reveal' || room.status === 'finished') && p.roundPoints > 0) {
        const prefix = p.guessed ? '+' : `${icon('target', 11)}+`;
        const yrChip = p.yearPoints > 0
          ? `<span class="party-p-badge is-year party-p-badge--extra">${icon('calendar', 11)}+${p.yearPoints}</span>`
          : '';
        badge = `${yrChip}<span class="party-p-badge ${p.guessed ? 'is-win' : 'is-close'}">${prefix}${p.roundPoints}</span>`;
      }
      const hostTag = p.isHost ? '<span class="party-host-tag">HOST</span>' : '';
      const seriesTag = (p.seriesWins || 0) > 0
        ? `<span class="party-series-pill" title="${esc(d.partySeriesWinsTitle(p.seriesWins))}">${icon('trophy', 11)}${p.seriesWins}</span>`
        : '';
      const streakTag = !p.spectating && (p.streak || 0) >= 2
        ? `<span class="party-streak-pill" title="Streak">${icon('flame', 11)}${p.streak}</span>`
        : '';

      let controlsHtml = '';
      if (showHostControls && isHost && p.id !== room.youId) {
        const armedHost = pendingHostAction?.kind === 'host' && pendingHostAction.targetId === p.id;
        const armedKick = pendingHostAction?.kind === 'kick' && pendingHostAction.targetId === p.id;
        controlsHtml = `
          <span class="party-host-acts">
            <button type="button" class="party-row-act${armedHost ? ' is-armed' : ''}" data-party-make-host="${esc(p.id)}" title="${esc(d.partyMakeHostTitle)}" aria-label="${esc(d.partyMakeHostTitle)}">
              ${armedHost ? esc(d.partyMakeHostConfirm) : icon('crown', 12)}
            </button>
            <button type="button" class="party-row-act party-row-act--kick${armedKick ? ' is-armed' : ''}" data-party-kick="${esc(p.id)}" title="${esc(d.partyKickTitle)}" aria-label="${esc(d.partyKickTitle)}">
              ${armedKick ? esc(d.partyKickConfirm) : icon('userX', 12)}
            </button>
          </span>`;
      }

      const youCls = p.id === room.youId ? ' is-you' : '';
      const offCls = !p.connected ? ' is-offline' : '';
      const specCls = p.spectating ? ' is-spectating' : '';
      const scoreHtml = p.spectating
        ? '<strong class="party-player-score is-muted">—</strong>'
        : `<strong class="party-player-score">${p.score}</strong>`;
      return `
        <div class="party-player-row${youCls}${offCls}${specCls}">
          <span class="party-player-name">${medal}${esc(p.name)} ${hostTag}${seriesTag}${streakTag}</span>
          <span class="party-player-right">${badge}${controlsHtml}${scoreHtml}</span>
        </div>`;
    }).join('');
  }

  const AWARD_META = {
    fastest_ears: { icon: '⚡', glyph: 'zap', labelKey: 'awardFastestEars' },
    hot_streak: { icon: '🔥', glyph: 'flame', labelKey: 'awardHotStreak' },
    artist_whisperer: { icon: '🎤', glyph: 'mic', labelKey: 'awardArtistWhisperer' },
    time_traveler: { icon: '📅', glyph: 'calendar', labelKey: 'awardTimeTraveler' },
    deep_cut_mvp: { icon: '🧠', glyph: 'gem', labelKey: 'awardDeepCutMvp' },
    sniper: { icon: '🎯', glyph: 'target', labelKey: 'awardSniper' }
  };

  function formatAwardMetric(award, d) {
    if (!award) return '';
    if (award.metric === 'instant') return d.awardMetricInstant(award.value);
    if (award.metric === 'first') return d.awardMetricFirst(award.value);
    if (award.metric === 'avg') return d.awardMetricAvg(award.value);
    if (award.metric === 'streak') return d.awardMetricStreak(award.value);
    if (award.metric === 'artist') return d.awardMetricArtist(award.value);
    if (award.metric === 'year_exact') return d.awardMetricYearExact(award.value);
    if (award.metric === 'year_pts') return d.awardMetricYearPts(award.value);
    if (award.metric === 'hard_pts') return d.awardMetricHardPts(award.value);
    if (award.metric === 'perfect') return d.awardMetricPerfect(award.value);
    return '';
  }

  function renderMatchAwardsHtml() {
    const awards = room?.matchAwards || [];
    if (awards.length === 0) return '';
    const d = getDict();
    const cards = awards.map((aw) => {
      const meta = AWARD_META[aw.id] || { icon: '🏅', glyph: 'award', labelKey: '' };
      const title = meta.labelKey && d[meta.labelKey] ? d[meta.labelKey] : aw.id;
      const metricTxt = formatAwardMetric(aw, d);
      const isYou = aw.playerId && aw.playerId === room.youId;
      return `
        <div class="party-award-card${isYou ? ' is-you' : ''}" data-award-id="${esc(aw.id)}">
          <div class="party-award-title">${icon(meta.glyph || 'award', 12)}<span>${esc(title)}</span></div>
          <div class="party-award-winner">${esc(aw.playerName)}${metricTxt ? ` <span class="party-award-metric">· ${esc(metricTxt)}</span>` : ''}</div>
        </div>`;
    }).join('');
    return `
      <div class="party-awards-wrap">
        <div class="party-awards-heading">${esc(d.partyAwardsHeading)}</div>
        <div class="party-awards-grid">${cards}</div>
      </div>`;
  }

  function buildPodiumShareText() {
    if (!room) return '';
    const d = getDict();
    const lang = getState().uiLang;
    const modeLabel = room.settings?.mode === 'gauntlet'
      ? d.partyModeGauntlet
      : getLabel(DIFFICULTIES.find((x) => x.id === room.settings?.difficulty), lang);
    const header = `🎉 Songspot BG Party · ${d.partyShareRounds(room.totalRounds)}${modeLabel ? ` · ${modeLabel}` : ''}`;
    const competitors = room.players.filter((p) => !p.spectating);
    const rows = competitors.slice(0, 8).map((p, idx) => {
      const medal = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `${idx + 1}.`;
      const seriesSuffix = (room.seriesMatchesPlayed || 0) >= 2 && (p.seriesWins || 0) > 0
        ? ` (🏆 ${p.seriesWins})`
        : '';
      return `${medal} ${p.name} — ${p.score.toLocaleString('en-US')} pts${seriesSuffix}`;
    });
    const awards = room.matchAwards || [];
    const awardsLine = awards.length > 0
      ? awards.map((aw) => {
        const meta = AWARD_META[aw.id] || { icon: '🏅', labelKey: '' };
        const label = meta.labelKey && d[meta.labelKey] ? d[meta.labelKey] : aw.id;
        return `${meta.icon} ${label}: ${aw.playerName}`;
      }).join(' · ')
      : '';
    return [header, ...rows, ...(awardsLine ? [awardsLine] : []), window.location.origin].join('\n');
  }

  function renderMatchRecapHtml() {
    const history = room?.matchHistory || [];
    if (history.length === 0) return '';
    const d = getDict();
    const appState = getState();
    const lang = appState.uiLang;
    const rows = history.map((item) => {
      const s = item.song || {};
      const title = appState.scriptMode === 'latin' ? (s.titleLatin || s.title || '') : (s.title || '');
      const artist = appState.scriptMode === 'latin' ? (s.artistLatin || s.artist || '') : (s.artist || '');
      const diffId = item.difficulty || 1;
      const diffMeta = DIFFICULTIES.find((x) => x.id === diffId);
      const diffTag = diffMeta
        ? `<span class="party-recap-diff" data-diff="${diffId}">${esc(getLabel(diffMeta, lang))}</span><span aria-hidden="true">·</span>`
        : '';
      const fastHtml = item.fastest
        ? `<span class="party-recap-fast">${icon('zap', 11)}<span>${esc(d.partyFastestTag(item.fastest.name, item.fastest.sec))}</span></span>`
        : `<span class="party-recap-miss">${esc(d.partyNoGuesses)}</span>`;
      const spUrl = buildSpotifyUrl(s);
      const spLink = `<a class="party-recap-link" href="${esc(spUrl)}" target="_blank" rel="noopener noreferrer">Spotify ↗</a>`;
      const ytLink = s.youtubeId
        ? `<a class="party-recap-link" href="https://www.youtube.com/watch?v=${encodeURIComponent(s.youtubeId)}" target="_blank" rel="noopener noreferrer">YT ↗</a>`
        : '';
      const coverSrc = s.coverUrl || FALLBACK_RECAP_THUMB;
      return `
        <div class="party-recap-row">
          <span class="party-recap-num" data-diff="${diffId}" title="${esc(diffMeta ? getLabel(diffMeta, lang) : '')}">#${item.round}</span>
          <img class="history-thumb" src="${esc(coverSrc)}" alt="" loading="lazy" />
          <div class="party-recap-main">
            <div class="party-recap-title">${esc(title)}</div>
            <div class="party-recap-sub">${diffTag}<span class="party-recap-artist">${esc(artist)}</span><span class="party-recap-links">· ${spLink}${ytLink ? ` · ${ytLink}` : ''}</span></div>
          </div>
          ${fastHtml}
        </div>`;
    }).join('');
    return `
      <details class="party-recap-details">
        <summary class="party-recap-summary"><span class="party-recap-summary-label">${icon('music', 13)}<span>${esc(d.partyRecapTitle(history.length))}</span></span></summary>
        <div class="party-recap-list">${rows}</div>
      </details>`;
  }

  function renderScoreboards() {
    if (!room || room.status === 'lobby') {
      if (railBoard) railBoard.hidden = true;
      if (inlineBoard) inlineBoard.hidden = true;
      if (endBoard) endBoard.hidden = true;
      return;
    }
    const d = getDict();
    const isFinished = room.status === 'finished';
    const showControls = room.hostId === room.youId;
    const listHtml = renderPlayersListHtml({ showHostControls: showControls });
    const title = isFinished ? d.partyMatchOver : `${d.partyPlayersHeading} (${room.players.length})`;

    if (isFinished) {
      // At the end of the game, show the full final leaderboard + Share + Track Recap ABOVE the final song!
      if (railBoard) railBoard.hidden = true;
      if (inlineBoard) inlineBoard.hidden = true;
      if (endBoard) {
        const recapWasOpen = Boolean(endBoard.querySelector('.party-recap-details')?.open);
        endBoard.hidden = false;
        endBoard.innerHTML = `
          <div class="party-end-head">
            <div class="party-section-title party-section-title--icon" style="margin:0">${icon('trophy', 14)}<span>${esc(title)}</span></div>
            <button id="partySharePodiumBtn" type="button" class="party-mini-btn">${esc(d.partySharePodium)}</button>
          </div>
          <div class="party-scoreboard">${listHtml}</div>
          ${renderMatchAwardsHtml()}
          ${renderMatchRecapHtml()}`;
        const recapEl = endBoard.querySelector('.party-recap-details');
        if (recapEl && recapWasOpen) recapEl.open = true;
        const shareBtn = endBoard.querySelector('#partySharePodiumBtn');
        shareBtn?.addEventListener('click', async () => {
          await copyText(buildPodiumShareText());
          if (shareBtn.isConnected) {
            shareBtn.textContent = d.partyPodiumCopied;
            setTimeout(() => {
              if (shareBtn.isConnected) shareBtn.textContent = d.partySharePodium;
            }, 2000);
          }
        });
      }
    } else {
      if (railBoard) {
        railBoard.hidden = false;
        railBoard.innerHTML = `
          <div class="rail-heading">${esc(title)}</div>
          <div class="rail-party-list">${listHtml}</div>
          <div class="rail-divider"></div>`;
      }
      if (endBoard) endBoard.hidden = true;
      if (inlineBoard) {
        // Inline scoreboard is only displayed on <=1120px viewports; start cleanly collapsed so Play + Search stay above the fold
        const isOpen = mobileBoardOpen === true;
        const activePlayers = room.players.filter((p) => !p.spectating);
        const you = room.players.find((p) => p.id === room.youId);
        const youIdx = activePlayers.findIndex((p) => p.id === room.youId);
        const youSummary = you
          ? (you.spectating ? ` · ${d.partySpectatingBtn}` : (youIdx >= 0 ? ` · #${youIdx + 1} (${you.score})` : ''))
          : '';
        inlineBoard.hidden = false;
        inlineBoard.classList.remove('is-podium');
        inlineBoard.innerHTML = `
          <button type="button" class="party-inline-toggle" aria-expanded="${isOpen}">
            <span>${esc(title)}<span class="party-inline-you">${esc(youSummary)}</span></span>
            <svg class="party-exclude-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
          </button>
          <div class="party-scoreboard" ${isOpen ? '' : 'hidden'}>${listHtml}</div>`;
        inlineBoard.querySelector('.party-inline-toggle')?.addEventListener('click', () => {
          mobileBoardOpen = !isOpen;
          renderScoreboards();
        });
      }
    }
  }

  function renderPartyArtistsChipsHtml(isHost) {
    const list = room?.settings?.artists || [];
    if (list.length === 0) return '';
    return list.map((name) => isHost
      ? `<button type="button" class="party-artist-chip" data-party-rm-artist="${esc(name)}" title="Remove"><span>${esc(name)}</span><span aria-hidden="true">×</span></button>`
      : `<span class="party-artist-chip is-readonly">${esc(name)}</span>`
    ).join('');
  }

  function computePartyYearPool(settings = room?.settings) {
    const appState = getState();
    const fallbackMin = room?.catalogMinYear || appState.catalogMinYear || 1955;
    const fallbackMax = room?.catalogMaxYear || appState.catalogMaxYear || 2026;
    const source = appState.indexedCatalog?.length ? appState.indexedCatalog : (appState.catalog || []);
    if (!source.length || !settings) {
      return { min: fallbackMin, max: fallbackMax, yearCounts: null, hasCatalog: false };
    }
    const artistList = Array.isArray(settings.artists) ? settings.artists : [];
    const artistSet = artistList.length > 0
      ? new Set(artistList.map((a) => normalizeArtistKey(a)).filter(Boolean))
      : null;
    const genre = settings.genre || 'all';
    const exSet = !artistSet && genre === 'all' && Array.isArray(settings.excludeGenres) && settings.excludeGenres.length > 0
      ? new Set(settings.excludeGenres)
      : null;

    const yearCounts = new Map();
    let minY = Infinity;
    let maxY = -Infinity;
    for (const s of source) {
      if (artistSet) {
        if (!songMatchesSelectedArtists(s, artistSet)) continue;
      } else if (genre !== 'all' && s.genre !== genre) {
        continue;
      } else if (exSet && exSet.has(s.genre)) {
        continue;
      }
      const y = Number(s.year);
      if (Number.isInteger(y) && y >= 1900 && y <= 2100) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        yearCounts.set(y, (yearCounts.get(y) || 0) + 1);
      }
    }
    return {
      min: Number.isFinite(minY) ? minY : fallbackMin,
      max: Number.isFinite(maxY) ? maxY : fallbackMax,
      yearCounts,
      hasCatalog: true
    };
  }

  function countPartyTracksInRange(pool, from, to) {
    if (!pool?.hasCatalog || !pool.yearCounts) return null;
    let total = 0;
    for (const [y, cnt] of pool.yearCounts.entries()) {
      if (y >= from && y <= to) total += cnt;
    }
    return total;
  }

  function getPartyEraDisplayState(settings = room?.settings, overrideYears = null) {
    const pool = computePartyYearPool(settings);
    const { min, max } = pool;
    let from = min;
    let to = max;
    if (overrideYears && Number.isFinite(overrideYears.from) && Number.isFinite(overrideYears.to)) {
      from = Math.min(max, Math.max(min, Math.round(overrideYears.from)));
      to = Math.min(max, Math.max(min, Math.round(overrideYears.to)));
    } else if (settings && settings.yearFrom != null && settings.yearTo != null) {
      from = Math.min(max, Math.max(min, Math.round(Number(settings.yearFrom))));
      to = Math.min(max, Math.max(min, Math.round(Number(settings.yearTo))));
    }
    if (from > to) [from, to] = [to, from];
    const isFiltered = from > min || to < max;
    const count = countPartyTracksInRange(pool, from, to);
    const isEmpty = typeof count === 'number' && count === 0;
    const span = Math.max(0, max - min);
    const fromPct = span > 0 ? ((from - min) / span) * 100 : 0;
    const toPct = span > 0 ? ((to - min) / span) * 100 : 100;
    return { pool, min, max, span, from, to, isFiltered, count, isEmpty, fromPct, toPct };
  }

  function syncPartyEraCardUI(overrideYears = null) {
    if (!stagePanel || !room) return;
    const isHost = room.hostId === room.youId;
    const d = getDict();
    const info = getPartyEraDisplayState(room.settings, overrideYears);
    const sec = stagePanel.querySelector('#partyEraSection');
    const cntEl = stagePanel.querySelector('#partyYearCount');
    const rstBtn = stagePanel.querySelector('#partyYearResetBtn');
    const fInp = stagePanel.querySelector('#partyYearFromInput');
    const tInp = stagePanel.querySelector('#partyYearToInput');
    const wrap = stagePanel.querySelector('#partyYearSliderWrap');
    const fSl = stagePanel.querySelector('#partyYearFromSlider');
    const tSl = stagePanel.querySelector('#partyYearToSlider');
    const disabled = !isHost || info.span <= 0;

    if (sec) {
      sec.classList.toggle('is-filtered', info.isFiltered && !info.isEmpty);
      sec.classList.toggle('is-empty', info.isEmpty);
    }
    if (cntEl) {
      cntEl.textContent = typeof info.count === 'number' ? d.yearTracksCount(info.count) : '';
      cntEl.classList.toggle('is-empty', info.isEmpty);
    }
    if (rstBtn) {
      rstBtn.hidden = !isHost || !info.isFiltered;
    }
    if (wrap) {
      wrap.style.setProperty('--from-pct', `${info.fromPct.toFixed(2)}%`);
      wrap.style.setProperty('--to-pct', `${info.toPct.toFixed(2)}%`);
      wrap.classList.toggle('is-disabled', disabled);
    }
    if (fSl) {
      fSl.min = String(info.min);
      fSl.max = String(info.max);
      fSl.value = String(info.from);
      fSl.disabled = disabled;
      fSl.classList.toggle('is-top', info.from >= info.max - 1 && info.from >= info.to);
    }
    if (tSl) {
      tSl.min = String(info.min);
      tSl.max = String(info.max);
      tSl.value = String(info.to);
      tSl.disabled = disabled;
    }
    if (fInp) {
      if (document.activeElement !== fInp) fInp.value = String(info.from);
      fInp.disabled = disabled;
    }
    if (tInp) {
      if (document.activeElement !== tInp) tInp.value = String(info.to);
      tInp.disabled = disabled;
    }
  }

  function renderPartyExcludeChipsHtml(isHost) {
    const lang = getState().uiLang;
    const excluded = new Set(room?.settings?.excludeGenres || []);
    const allExcludable = GENRES.filter((g) => g.id !== 'all');
    const atMax = excluded.size >= allExcludable.length - 1;
    return allExcludable.map((g) => {
      const isEx = excluded.has(g.id);
      const disabled = !isHost || (!isEx && atMax);
      return `<button type="button" class="exclude-genre-chip${isEx ? ' is-excluded' : ''}" data-party-ex-genre="${g.id}" aria-pressed="${isEx}" ${disabled ? 'disabled' : ''}>${isEx ? '✕ ' : ''}${esc(getLabel(g, lang))}</button>`;
    }).join('');
  }

  function patchLobbyLive() {
    if (!stagePanel || !room) return;
    const sb = stagePanel.querySelector('#partyScoreboardList');
    if (sb) sb.innerHTML = renderPlayersListHtml({ showHostControls: room.hostId === room.youId });
    const cnt = stagePanel.querySelector('#partyPlayersCount');
    if (cnt) cnt.textContent = String(room.players.length);
    const specBtn = stagePanel.querySelector('#partySpectateToggleBtn');
    const me = room.players.find((p) => p.id === room.youId);
    if (specBtn && me) {
      const d = getDict();
      specBtn.classList.toggle('is-active', Boolean(me.spectating));
      specBtn.setAttribute('aria-pressed', String(Boolean(me.spectating)));
      specBtn.innerHTML = `${icon('eye', 12)}<span>${esc(me.spectating ? d.partySpectatingBtn : d.partySpectateBtn)}</span>`;
    }
    const startBtn = stagePanel.querySelector('#partyStartBtn');
    if (startBtn) {
      const hasActive = room.players.some((p) => !p.spectating);
      startBtn.disabled = !hasActive;
    }
    if (room.settings) {
      const isHost = room.hostId === room.youId;
      const isGauntlet = room.settings.mode === 'gauntlet';
      const hasArtists = Boolean(room.settings.artists?.length);
      const d = getDict();

      stagePanel.querySelectorAll('[data-party-mode]').forEach((btn) => {
        const active = btn.dataset.partyMode === (isGauntlet ? 'gauntlet' : 'classic');
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
        btn.disabled = !isHost;
      });

      const grid = stagePanel.querySelector('#partySettingsGrid');
      if (grid) grid.classList.toggle('is-two-col', !isGauntlet);

      const gSel = stagePanel.querySelector('#partyGenreSel');
      const timerSel = stagePanel.querySelector('#partyTimerSel');
      const dCell = stagePanel.querySelector('#partyDiffCell');
      const dSel = stagePanel.querySelector('#partyDiffSel');
      const rCell = stagePanel.querySelector('#partyRoundsCell');
      const rSel = stagePanel.querySelector('#partyRoundsSel');
      const sCell = stagePanel.querySelector('#partySetsCell');
      const sSel = stagePanel.querySelector('#partySetsSel');
      const eBtn = stagePanel.querySelector('#partyEasySearchBtn');
      const byBtn = stagePanel.querySelector('#partyBonusYearBtn');
      const exSec = stagePanel.querySelector('#partyExcludeSection');
      const exGrid = stagePanel.querySelector('#partyExcludeGrid');
      const exToggle = stagePanel.querySelector('#partyExcludeToggleBtn');
      const exSummary = stagePanel.querySelector('#partyExcludeSummary');
      const artSec = stagePanel.querySelector('#partyArtistsSection');
      const artChips = stagePanel.querySelector('#partyArtistsChips');
      const artPickBtn = stagePanel.querySelector('#partyPickArtistsBtn');
      const artClearBtn = stagePanel.querySelector('#partyClearArtistsBtn');

      if (gSel) {
        if (gSel.value !== room.settings.genre) gSel.value = room.settings.genre;
        gSel.disabled = !isHost || hasArtists;
      }
      if (!draggingPartyEra) {
        draftPartyYears = null;
        syncPartyEraCardUI();
      }
      if (timerSel) {
        const tVal = String(room.settings.stageDurationSec || 25);
        if (timerSel.value !== tVal) timerSel.value = tVal;
        timerSel.disabled = !isHost;
      }
      if (dCell) dCell.hidden = isGauntlet;
      if (dSel && Number(dSel.value) !== room.settings.difficulty) dSel.value = String(room.settings.difficulty);
      if (rCell) rCell.hidden = isGauntlet;
      const classicRounds = room.settings.classicRounds || room.settings.totalRounds || 5;
      if (rSel && Number(rSel.value) !== classicRounds) rSel.value = String(classicRounds);
      if (sCell) sCell.hidden = !isGauntlet;
      const setsVal = room.settings.gauntletSets || 1;
      if (sSel && Number(sSel.value) !== setsVal) sSel.value = String(setsVal);
      if (eBtn) {
        eBtn.setAttribute('aria-checked', String(room.settings.easySearch !== false));
        eBtn.disabled = !isHost;
      }
      if (byBtn) {
        byBtn.setAttribute('aria-checked', String(room.settings.bonusYear !== false));
        byBtn.disabled = !isHost;
      }

      if (artSec) artSec.hidden = !isHost && !hasArtists;
      if (artChips) {
        artChips.hidden = !hasArtists;
        artChips.innerHTML = renderPartyArtistsChipsHtml(isHost);
      }
      if (artPickBtn) artPickBtn.textContent = hasArtists ? d.partyEditArtists : d.partyPickArtists;
      if (artClearBtn) artClearBtn.hidden = !hasArtists;

      const excludedList = room.settings.excludeGenres || [];
      const showEx = room.settings.genre === 'all' && !hasArtists && (isHost || excludedList.length > 0);
      const exOpen = Boolean(showEx && (lobbyExcludeOpen || (!isHost && excludedList.length > 0)));
      if (exSec) exSec.hidden = !showEx;
      if (exToggle) {
        exToggle.setAttribute('aria-expanded', String(exOpen));
        exToggle.classList.toggle('has-excluded', excludedList.length > 0);
      }
      if (exSummary) {
        if (excludedList.length === 0) {
          exSummary.textContent = d.excludeNone;
        } else if (excludedList.length === 1) {
          const meta = GENRES.find((g) => g.id === excludedList[0]);
          exSummary.textContent = `− ${meta ? getLabel(meta, getState().uiLang) : excludedList[0]}`;
        } else {
          exSummary.textContent = `− ${d.excludeCount(excludedList.length)}`;
        }
      }
      if (exGrid) {
        exGrid.hidden = !exOpen;
        if (exOpen) exGrid.innerHTML = renderPartyExcludeChipsHtml(isHost);
      }
    }
  }

  async function copyInviteLink(btnEl) {
    if (!room) return;
    const d = getDict();
    const inviteUrl = `${window.location.origin}/?party=${encodeURIComponent(room.code)}`;
    await copyText(inviteUrl);
    if (btnEl && btnEl.isConnected) {
      const orig = btnEl.dataset.origText || d.partyCopyInvite;
      btnEl.dataset.origText = orig;
      btnEl.textContent = d.partyInviteCopied;
      setTimeout(() => {
        if (btnEl.isConnected) btnEl.textContent = orig;
      }, 2000);
    }
  }

  async function submitGuess(song) {
    if (!session || !room || !song) return null;
    const out = await apiPost(`/api/party/${encodeURIComponent(session.code)}/guess`, {
      playerId: session.playerId,
      token: session.token,
      songId: song.id
    });
    if (out?.state) handleRoomState(out.state);
    return out;
  }

  async function submitYearGuess({ year = null, skip = false } = {}) {
    if (!session || !room) return null;
    const out = await apiPost(`/api/party/${encodeURIComponent(session.code)}/year-guess`, {
      playerId: session.playerId,
      token: session.token,
      year,
      skip: Boolean(skip)
    });
    if (out?.state) handleRoomState(out.state);
    return out;
  }

  async function voteSkip() {
    if (!session || !room) return null;
    audio.unlockOnGesture();
    const out = await apiPost(`/api/party/${encodeURIComponent(session.code)}/skip`, {
      playerId: session.playerId,
      token: session.token
    });
    if (out?.state) handleRoomState(out.state);
    return out;
  }

  async function hostNext() {
    if (!session || !room) return null;
    audio.unlockOnGesture();
    const out = await apiPost(`/api/party/${encodeURIComponent(session.code)}/next`, {
      playerId: session.playerId,
      token: session.token
    });
    if (out?.state) handleRoomState(out.state);
    return out;
  }

  async function hostRematch() {
    if (!session || !room) return null;
    audio.unlockOnGesture();
    const out = await apiPost(`/api/party/${encodeURIComponent(session.code)}/rematch`, {
      playerId: session.playerId,
      token: session.token
    });
    if (out?.state) handleRoomState(out.state);
    return out;
  }

  async function kickPlayer(targetPlayerId) {
    if (!session || !room || !targetPlayerId) return null;
    clearPendingHostAction();
    const out = await apiPost(`/api/party/${encodeURIComponent(session.code)}/kick`, {
      playerId: session.playerId,
      token: session.token,
      targetPlayerId
    });
    if (out?.state) handleRoomState(out.state);
    return out;
  }

  async function transferHost(targetPlayerId) {
    if (!session || !room || !targetPlayerId) return null;
    clearPendingHostAction();
    const out = await apiPost(`/api/party/${encodeURIComponent(session.code)}/transfer-host`, {
      playerId: session.playerId,
      token: session.token,
      targetPlayerId
    });
    if (out?.state) handleRoomState(out.state);
    return out;
  }

  async function toggleSpectate() {
    if (!session || !room) return null;
    const me = room.players.find((p) => p.id === room.youId);
    const nextSpec = !me?.spectating;
    const out = await apiPost(`/api/party/${encodeURIComponent(session.code)}/spectate`, {
      playerId: session.playerId,
      token: session.token,
      spectating: nextSpec
    });
    if (out?.state) handleRoomState(out.state);
    return out;
  }

  function handleHostActionClick(e) {
    if (!room || room.hostId !== room.youId) return;
    const kickBtn = e.target.closest('[data-party-kick]');
    const hostBtn = e.target.closest('[data-party-make-host]');
    if (!kickBtn && !hostBtn) return;
    e.preventDefault();
    e.stopPropagation();

    const kind = kickBtn ? 'kick' : 'host';
    const targetId = kickBtn ? kickBtn.dataset.partyKick : hostBtn.dataset.partyMakeHost;
    if (!targetId) return;

    if (pendingHostAction && pendingHostAction.kind === kind && pendingHostAction.targetId === targetId) {
      clearPendingHostAction();
      if (kind === 'kick') kickPlayer(targetId).catch(() => {});
      else transferHost(targetId).catch(() => {});
      return;
    }

    clearPendingHostAction();
    const timer = setTimeout(() => {
      pendingHostAction = null;
      if (room?.status === 'lobby') patchLobbyLive();
      else renderScoreboards();
    }, 3500);
    pendingHostAction = { kind, targetId, timer };
    if (room?.status === 'lobby') patchLobbyLive();
    else renderScoreboards();
  }

  railBoard?.addEventListener('click', handleHostActionClick);
  inlineBoard?.addEventListener('click', handleHostActionClick);
  endBoard?.addEventListener('click', handleHostActionClick);

  function render() {
    if (!active || !stagePanel) return;
    const d = getDict();
    const appState = getState();
    const lang = appState.uiLang;

    // During an active match, #partyStagePanel stays hidden and scoreboards update cleanly
    if (session && room && room.status !== 'lobby') {
      stagePanel.hidden = true;
      renderScoreboards();
      return;
    }

    stagePanel.hidden = false;

    // 1A. Dedicated Invite Join View (when opened via an invite link — no Create Room button)
    if ((!session || !room) && inviteMode && prefillCode) {
      stagePanel.innerHTML = `
        <div class="party-stage-head">
          <h2 class="party-stage-title">${icon('users', 18)}<span>${esc(d.partyInviteTitle)}</span></h2>
          <button id="partyBackSoloBtn" type="button" class="party-back-btn">${esc(d.partyBackSolo)}</button>
        </div>
        <div class="party-code-card party-invite-code-card">
          <div>
            <div class="party-code-lbl">${esc(d.partyRoomCode)}</div>
            <div class="party-code-val">${esc(prefillCode)}</div>
          </div>
          <span class="party-invite-pill">LIVE</span>
        </div>
        <p class="modal-sub" style="margin-bottom:14px">${esc(d.partyInviteSub)}</p>
        <div class="party-field">
          <label class="modal-field-label" for="partyNickInput">${esc(d.partyNameLabel)}</label>
          <input id="partyNickInput" class="modal-input" type="text" maxlength="20" value="${esc(nickname)}" placeholder="${esc(d.partyNamePlaceholder)}" autocomplete="off" />
        </div>
        <div class="party-entry-actions">
          <button id="partyJoinBtn" type="button" class="result-btn result-btn--primary" style="width:100%">${esc(d.partyJoinRoomBtn)}</button>
        </div>
        <div id="partyEntryErr" class="party-err" ${entryNotice ? '' : 'hidden'}>${esc(entryNotice)}</div>`;

      const nickInput = stagePanel.querySelector('#partyNickInput');
      const errEl = stagePanel.querySelector('#partyEntryErr');
      const joinBtn = stagePanel.querySelector('#partyJoinBtn');

      stagePanel.querySelector('#partyBackSoloBtn').addEventListener('click', () => close());
      nickInput.addEventListener('input', () => { nickname = nickInput.value; });

      const showErr = (msg) => {
        errEl.textContent = msg;
        errEl.hidden = false;
      };

      const doInviteJoin = async () => {
        audio.unlockOnGesture();
        saveNick(nickInput.value);
        joinBtn.disabled = true;
        joinBtn.textContent = d.partyJoiningBtn;
        errEl.hidden = true;
        try {
          const joined = await apiPost(`/api/party/${encodeURIComponent(prefillCode)}/join`, { name: nickname });
          session = { code: joined.code, playerId: joined.playerId, token: joined.token };
          savePartySession(session);
          lastVersion = 0;
          prefillCode = '';
          inviteMode = false;
          entryNotice = '';
          connectTransport();
          handleRoomState(joined.state);
        } catch (err) {
          if (joinBtn.isConnected) {
            joinBtn.disabled = false;
            joinBtn.textContent = d.partyJoinRoomBtn;
          }
          showErr(err.message);
        }
      };

      joinBtn.addEventListener('click', doInviteJoin);
      nickInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doInviteJoin(); });
      nickInput.focus();
      return;
    }

    // 1B. Normal Inline Main-Stage Entry View (Create or Join)
    if (!session || !room) {
      stagePanel.innerHTML = `
        <div class="party-stage-head">
          <h2 class="party-stage-title">${icon('users', 18)}<span>${esc(d.partyTitle)}</span></h2>
          <button id="partyBackSoloBtn" type="button" class="party-back-btn">${esc(d.partyBackSolo)}</button>
        </div>
        <p class="modal-sub" style="margin-bottom:14px">${esc(d.partySub)}</p>
        <div class="party-field">
          <label class="modal-field-label" for="partyNickInput">${esc(d.partyNameLabel)}</label>
          <input id="partyNickInput" class="modal-input" type="text" maxlength="20" value="${esc(nickname)}" placeholder="${esc(d.partyNamePlaceholder)}" autocomplete="off" />
        </div>
        <div class="party-entry-actions">
          <button id="partyCreateBtn" type="button" class="result-btn result-btn--primary" style="width:100%">${esc(d.partyCreateBtn)}</button>
        </div>
        <div class="party-or-divider"><span>${esc(d.partyJoinLabel)}</span></div>
        <div class="party-join-row">
          <input id="partyCodeInput" class="modal-input party-code-input" type="text" maxlength="6" value="${esc(prefillCode)}" placeholder="ABCDEF" autocomplete="off" />
          <button id="partyJoinBtn" type="button" class="result-btn result-btn--secondary">${esc(d.partyJoinBtn)}</button>
        </div>
        <div id="partyEntryErr" class="party-err" ${entryNotice ? '' : 'hidden'}>${esc(entryNotice)}</div>`;

      const nickInput = stagePanel.querySelector('#partyNickInput');
      const codeInput = stagePanel.querySelector('#partyCodeInput');
      const errEl = stagePanel.querySelector('#partyEntryErr');
      const createBtn = stagePanel.querySelector('#partyCreateBtn');
      const joinBtn = stagePanel.querySelector('#partyJoinBtn');

      stagePanel.querySelector('#partyBackSoloBtn').addEventListener('click', () => close());
      nickInput.addEventListener('input', () => { nickname = nickInput.value; });

      const showErr = (msg) => {
        errEl.textContent = msg;
        errEl.hidden = false;
      };

      createBtn.addEventListener('click', async () => {
        audio.unlockOnGesture();
        saveNick(nickInput.value);
        createBtn.disabled = true;
        errEl.hidden = true;
        try {
          const cur = getState();
          const created = await apiPost('/api/party/create', {
            name: nickname,
            settings: {
              mode: 'classic',
              genre: cur.genre,
              era: cur.era || 'any',
              yearFrom: cur.yearFrom ?? null,
              yearTo: cur.yearTo ?? null,
              stageDurationSec: 25,
              difficulty: cur.difficulty,
              totalRounds: 5,
              classicRounds: 5,
              gauntletSets: 1,
              artists: cur.selectedArtists || [],
              excludeGenres: cur.excludedGenres || [],
              easySearch: Boolean(cur.easySearch),
              bonusYear: Boolean(cur.bonusYearEnabled)
            }
          });
          session = { code: created.code, playerId: created.playerId, token: created.token };
          savePartySession(session);
          lastVersion = created.state?.version || 0;
          room = created.state;
          entryNotice = '';
          connectTransport();
          render();
          onSyncState?.(room, { statusChanged: true, audioReady: false, wsConnected });
        } catch (err) {
          if (createBtn.isConnected) createBtn.disabled = false;
          showErr(err.message);
        }
      });

      const doJoin = async () => {
        audio.unlockOnGesture();
        saveNick(nickInput.value);
        const code = codeInput.value.trim().toUpperCase();
        if (code.length !== 6) {
          showErr('Enter a 6-character room code');
          return;
        }
        joinBtn.disabled = true;
        errEl.hidden = true;
        try {
          const joined = await apiPost(`/api/party/${encodeURIComponent(code)}/join`, { name: nickname });
          session = { code: joined.code, playerId: joined.playerId, token: joined.token };
          savePartySession(session);
          lastVersion = 0;
          prefillCode = '';
          entryNotice = '';
          connectTransport();
          handleRoomState(joined.state);
        } catch (err) {
          if (joinBtn.isConnected) joinBtn.disabled = false;
          showErr(err.message);
        }
      };

      joinBtn.addEventListener('click', doJoin);
      codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });
      if (prefillCode) nickInput.focus();
      return;
    }

    // 2. Inline Main-Stage Lobby View
    const isHost = room.hostId === room.youId;
    const isGauntlet = room.settings.mode === 'gauntlet';
    const hasArtists = Boolean(room.settings.artists?.length);
    const classicRounds = room.settings.classicRounds || (isGauntlet ? 5 : room.settings.totalRounds) || 5;
    const gauntletSets = room.settings.gauntletSets || 1;
    const genreOpts = GENRES.map((g) => `<option value="${g.id}" ${g.id === room.settings.genre ? 'selected' : ''}>${esc(getLabel(g, lang))}</option>`).join('');
    const eraInfo = getPartyEraDisplayState(room.settings, draftPartyYears);
    const eraDisabled = !isHost || eraInfo.span <= 0;
    const eraCountTxt = typeof eraInfo.count === 'number' ? d.yearTracksCount(eraInfo.count) : '';
    const timerVal = room.settings.stageDurationSec || 25;
    const diffOpts = DIFFICULTIES.map((df) => `<option value="${df.id}" ${df.id === room.settings.difficulty ? 'selected' : ''}>${esc(getLabel(df, lang))}</option>`).join('');

    const excludedList = room.settings.excludeGenres || [];
    const showEx = room.settings.genre === 'all' && !hasArtists && (isHost || excludedList.length > 0);
    const exOpen = Boolean(showEx && (lobbyExcludeOpen || (!isHost && excludedList.length > 0)));
    const exSummaryTxt = excludedList.length === 0
      ? d.excludeNone
      : (excludedList.length === 1
        ? `− ${getLabel(GENRES.find((g) => g.id === excludedList[0]), lang) || excludedList[0]}`
        : `− ${d.excludeCount(excludedList.length)}`);

    stagePanel.innerHTML = `
      <div class="party-stage-head">
        <h2 class="party-stage-title">${icon('users', 18)}<span>${esc(d.partyTitle)}</span></h2>
        <button id="partyBackSoloBtn" type="button" class="party-back-btn">${esc(d.partyBackSolo)}</button>
      </div>
      <div class="party-code-card">
        <div>
          <div class="party-code-lbl">${esc(d.partyRoomCode)}</div>
          <div class="party-code-val">${esc(room.code)}</div>
        </div>
        <button id="partyCopyInviteBtn" type="button" class="party-mini-btn">${esc(d.partyCopyInvite)}</button>
      </div>
      <div class="party-mode-seg" role="group" aria-label="${esc(d.partyModeLabel)}">
        <button type="button" class="party-mode-seg-btn${!isGauntlet ? ' is-active' : ''}" data-party-mode="classic" aria-pressed="${!isGauntlet}" ${isHost ? '' : 'disabled'}>${esc(d.partyModeClassic)}</button>
        <button type="button" class="party-mode-seg-btn${isGauntlet ? ' is-active' : ''}" data-party-mode="gauntlet" aria-pressed="${isGauntlet}" ${isHost ? '' : 'disabled'}>${esc(d.partyModeGauntlet)}</button>
      </div>
      <div id="partySettingsGrid" class="party-settings-grid${!isGauntlet ? ' is-two-col' : ''}">
        <label class="party-setting-cell">
          <span>${esc(d.genreLabel)}</span>
          <select id="partyGenreSel" class="modal-select" ${isHost && !hasArtists ? '' : 'disabled'}>${genreOpts}</select>
        </label>
        <label id="partyDiffCell" class="party-setting-cell" ${isGauntlet ? 'hidden' : ''}>
          <span>${esc(d.difficultyLabel)}</span>
          <select id="partyDiffSel" class="modal-select" ${isHost ? '' : 'disabled'}>${diffOpts}</select>
        </label>
        <label id="partyRoundsCell" class="party-setting-cell" ${isGauntlet ? 'hidden' : ''}>
          <span>${esc(d.partyRoundsLabel)}</span>
          <select id="partyRoundsSel" class="modal-select" ${isHost ? '' : 'disabled'}>
            <option value="5" ${classicRounds === 5 ? 'selected' : ''}>5</option>
            <option value="10" ${classicRounds === 10 ? 'selected' : ''}>10</option>
            <option value="15" ${classicRounds === 15 ? 'selected' : ''}>15</option>
            <option value="20" ${classicRounds === 20 ? 'selected' : ''}>20</option>
          </select>
        </label>
        <label id="partySetsCell" class="party-setting-cell" ${isGauntlet ? '' : 'hidden'}>
          <span>${esc(d.partySetsLabel)}</span>
          <select id="partySetsSel" class="modal-select" ${isHost ? '' : 'disabled'}>
            <option value="1" ${gauntletSets === 1 ? 'selected' : ''}>${esc(d.partySet1)}</option>
            <option value="2" ${gauntletSets === 2 ? 'selected' : ''}>${esc(d.partySet2)}</option>
          </select>
        </label>
        <label class="party-setting-cell">
          <span>${esc(d.partyTimerLabel)}</span>
          <select id="partyTimerSel" class="modal-select" ${isHost ? '' : 'disabled'}>
            <option value="15" ${timerVal === 15 ? 'selected' : ''}>15s</option>
            <option value="25" ${timerVal === 25 ? 'selected' : ''}>25s</option>
            <option value="35" ${timerVal === 35 ? 'selected' : ''}>35s</option>
          </select>
        </label>
      </div>
      <div id="partyEraSection" class="party-era-section${eraInfo.isEmpty ? ' is-empty' : (eraInfo.isFiltered ? ' is-filtered' : '')}">
        <div class="party-era-head">
          <span class="party-era-title-wrap">
            <span class="party-era-lbl">${icon('calendar', 14)}<span>${esc(d.eraLabel)}</span></span>
            <span id="partyYearCount" class="year-range-count${eraInfo.isEmpty ? ' is-empty' : ''}">${esc(eraCountTxt)}</span>
          </span>
          <span class="party-era-right">
            ${isHost ? `<button id="partyYearResetBtn" type="button" class="year-reset-btn" ${eraInfo.isFiltered ? '' : 'hidden'}>${esc(d.yearReset)}</button>` : ''}
            <span class="party-era-inputs">
              <input id="partyYearFromInput" class="year-num-input" type="text" inputmode="numeric" maxlength="4" value="${eraInfo.from}" aria-label="${esc(d.yearFromAria)}" ${eraDisabled ? 'disabled' : ''} />
              <span class="year-range-dash" aria-hidden="true">–</span>
              <input id="partyYearToInput" class="year-num-input" type="text" inputmode="numeric" maxlength="4" value="${eraInfo.to}" aria-label="${esc(d.yearToAria)}" ${eraDisabled ? 'disabled' : ''} />
            </span>
          </span>
        </div>
        <div id="partyYearSliderWrap" class="year-range-slider${eraDisabled ? ' is-disabled' : ''}" style="--from-pct: ${eraInfo.fromPct.toFixed(2)}%; --to-pct: ${eraInfo.toPct.toFixed(2)}%;">
          <div class="year-range-track">
            <div class="year-range-fill"></div>
          </div>
          <input id="partyYearFromSlider" class="year-range-thumb year-range-thumb--from${eraInfo.from >= eraInfo.max - 1 && eraInfo.from >= eraInfo.to ? ' is-top' : ''}" type="range" min="${eraInfo.min}" max="${eraInfo.max}" step="1" value="${eraInfo.from}" aria-label="${esc(d.yearFromAria)}" ${eraDisabled ? 'disabled' : ''} />
          <input id="partyYearToSlider" class="year-range-thumb year-range-thumb--to" type="range" min="${eraInfo.min}" max="${eraInfo.max}" step="1" value="${eraInfo.to}" aria-label="${esc(d.yearToAria)}" ${eraDisabled ? 'disabled' : ''} />
        </div>
      </div>
      <div id="partyArtistsSection" class="party-artists-section" ${!isHost && !hasArtists ? 'hidden' : ''}>
        <div class="party-artists-head">
          <span class="party-artists-lbl">${icon('mic', 14)}<span>${esc(d.artistsLabel)}</span></span>
          ${isHost ? `
            <div class="party-artists-actions">
              <button id="partyClearArtistsBtn" type="button" class="party-mini-btn party-mini-btn--ghost" ${hasArtists ? '' : 'hidden'}>${esc(d.artistClearAll)}</button>
              <button id="partyPickArtistsBtn" type="button" class="party-mini-btn">${esc(hasArtists ? d.partyEditArtists : d.partyPickArtists)}</button>
            </div>` : ''}
        </div>
        <div id="partyArtistsChips" class="party-artists-chips" ${hasArtists ? '' : 'hidden'}>${renderPartyArtistsChipsHtml(isHost)}</div>
      </div>
      <div class="party-toggle-row">
        <span class="party-toggle-lbl">${icon('search', 14)}<span>${esc(d.easySearchLabel)}</span></span>
        <button id="partyEasySearchBtn" type="button" class="switch-btn" role="switch" aria-checked="${room.settings.easySearch !== false}" ${isHost ? '' : 'disabled'}></button>
      </div>
      <div class="party-toggle-row">
        <span class="party-toggle-lbl">${icon('calendar', 14)}<span>${esc(d.bonusYearOptionLabel)}</span></span>
        <button id="partyBonusYearBtn" type="button" class="switch-btn" role="switch" aria-checked="${room.settings.bonusYear !== false}" ${isHost ? '' : 'disabled'}></button>
      </div>
      <div id="partyExcludeSection" class="party-exclude-section" ${showEx ? '' : 'hidden'}>
        <button id="partyExcludeToggleBtn" type="button" class="party-exclude-head${excludedList.length > 0 ? ' has-excluded' : ''}" aria-expanded="${exOpen}" ${isHost ? '' : 'disabled'}>
          <span class="party-exclude-lbl">${icon('ban', 14)}<span>${esc(d.excludeGenresLabel)}</span></span>
          <span class="party-exclude-right">
            <span id="partyExcludeSummary" class="party-exclude-summary">${esc(exSummaryTxt)}</span>
            ${isHost ? '<svg class="party-exclude-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>' : ''}
          </span>
        </button>
        <div id="partyExcludeGrid" class="party-exclude-grid" ${exOpen ? '' : 'hidden'}>${renderPartyExcludeChipsHtml(isHost)}</div>
      </div>
      <div class="party-players-head-row">
        <div class="party-section-title" style="margin:0">${esc(d.partyPlayersHeading)} (<span id="partyPlayersCount">${room.players.length}</span>)</div>
        <button id="partySpectateToggleBtn" type="button" class="party-mini-btn party-spec-toggle${room.players.find((p) => p.id === room.youId)?.spectating ? ' is-active' : ''}" aria-pressed="${Boolean(room.players.find((p) => p.id === room.youId)?.spectating)}">
          ${icon('eye', 12)}<span>${esc(room.players.find((p) => p.id === room.youId)?.spectating ? d.partySpectatingBtn : d.partySpectateBtn)}</span>
        </button>
      </div>
      <div id="partyScoreboardList" class="party-scoreboard">${renderPlayersListHtml({ showHostControls: isHost })}</div>
      <div id="partyLobbyErr" class="party-err" hidden></div>
      <div class="party-footer-actions">
        <button id="partyLeaveBtn" type="button" class="result-btn result-btn--secondary">${esc(d.partyLeaveBtn)}</button>
        ${isHost
          ? `<button id="partyStartBtn" type="button" class="result-btn result-btn--primary" ${room.players.some((p) => !p.spectating) ? '' : 'disabled'}>${esc(d.partyStartBtn)}</button>`
          : `<span class="party-wait-txt">${esc(d.partyWaitingHost)}</span>`}
      </div>`;

    stagePanel.querySelector('#partyBackSoloBtn').addEventListener('click', () => close());
    stagePanel.querySelector('#partyScoreboardList')?.addEventListener('click', handleHostActionClick);
    stagePanel.querySelector('#partySpectateToggleBtn')?.addEventListener('click', async () => {
      try {
        await toggleSpectate();
      } catch (err) {
        const le = stagePanel.querySelector('#partyLobbyErr');
        if (le) {
          le.textContent = err.message;
          le.hidden = false;
        }
      }
    });

    const copyBtn = stagePanel.querySelector('#partyCopyInviteBtn');
    copyBtn.addEventListener('click', () => copyInviteLink(copyBtn));

    const lobbyErr = stagePanel.querySelector('#partyLobbyErr');

    if (isHost) {
      const easyBtn = stagePanel.querySelector('#partyEasySearchBtn');
      const bonusYearBtn = stagePanel.querySelector('#partyBonusYearBtn');
      const exToggle = stagePanel.querySelector('#partyExcludeToggleBtn');
      const exGrid = stagePanel.querySelector('#partyExcludeGrid');
      const artChips = stagePanel.querySelector('#partyArtistsChips');
      const artPickBtn = stagePanel.querySelector('#partyPickArtistsBtn');
      const artClearBtn = stagePanel.querySelector('#partyClearArtistsBtn');
      const pushSettings = async ({
        overrideMode = null,
        overrideEasy = null,
        overrideBonusYear = null,
        overrideExclude = null,
        overrideArtists = null,
        overrideYearFrom = undefined,
        overrideYearTo = undefined
      } = {}) => {
        try {
          if (lobbyErr) lobbyErr.hidden = true;
          const nextMode = overrideMode || room.settings.mode || 'classic';
          const nextGenre = stagePanel.querySelector('#partyGenreSel').value;
          const nextEasy = typeof overrideEasy === 'boolean'
            ? overrideEasy
            : (easyBtn?.getAttribute('aria-checked') === 'true');
          const nextBonusYear = typeof overrideBonusYear === 'boolean'
            ? overrideBonusYear
            : (bonusYearBtn?.getAttribute('aria-checked') === 'true');
          const nextExclude = Array.isArray(overrideExclude)
            ? overrideExclude
            : (room.settings.excludeGenres || []);
          const nextArtists = Array.isArray(overrideArtists)
            ? overrideArtists
            : (room.settings.artists || []);
          const nextClassicRounds = Number(stagePanel.querySelector('#partyRoundsSel')?.value) || room.settings.classicRounds || 5;
          const nextGauntletSets = Number(stagePanel.querySelector('#partySetsSel')?.value) || room.settings.gauntletSets || 1;

          const nextPool = computePartyYearPool({
            genre: nextGenre,
            excludeGenres: nextExclude,
            artists: nextArtists
          });
          let nextYearFrom = overrideYearFrom !== undefined ? overrideYearFrom : (room.settings.yearFrom ?? null);
          let nextYearTo = overrideYearTo !== undefined ? overrideYearTo : (room.settings.yearTo ?? null);
          if (nextYearFrom !== null && nextYearTo !== null) {
            let f = Math.min(nextPool.max, Math.max(nextPool.min, Math.round(Number(nextYearFrom))));
            let tt = Math.min(nextPool.max, Math.max(nextPool.min, Math.round(Number(nextYearTo))));
            if (f > tt) [f, tt] = [tt, f];
            const matching = countPartyTracksInRange(nextPool, f, tt);
            if (overrideYearFrom === undefined && overrideYearTo === undefined && typeof matching === 'number' && matching === 0) {
              nextYearFrom = null;
              nextYearTo = null;
            } else if (f <= nextPool.min && tt >= nextPool.max) {
              nextYearFrom = null;
              nextYearTo = null;
            } else {
              nextYearFrom = f;
              nextYearTo = tt;
            }
          } else {
            nextYearFrom = null;
            nextYearTo = null;
          }

          draftPartyYears = null;
          const res = await apiPost(`/api/party/${encodeURIComponent(room.code)}/settings`, {
            playerId: session.playerId,
            token: session.token,
            settings: {
              mode: nextMode,
              genre: nextGenre,
              yearFrom: nextYearFrom,
              yearTo: nextYearTo,
              stageDurationSec: Number(stagePanel.querySelector('#partyTimerSel')?.value) || 25,
              difficulty: Number(stagePanel.querySelector('#partyDiffSel').value),
              classicRounds: nextClassicRounds,
              gauntletSets: nextGauntletSets,
              totalRounds: nextMode === 'gauntlet' ? nextGauntletSets * 5 : nextClassicRounds,
              easySearch: nextEasy,
              bonusYear: nextBonusYear,
              excludeGenres: nextExclude,
              artists: nextArtists
            }
          });
          if (res?.state) handleRoomState(res.state);
        } catch (err) {
          if (lobbyErr) {
            lobbyErr.textContent = err.message;
            lobbyErr.hidden = false;
          }
        }
      };

      stagePanel.querySelectorAll('[data-party-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const nextMode = btn.dataset.partyMode;
          if (nextMode !== (room.settings.mode || 'classic')) {
            pushSettings({ overrideMode: nextMode });
          }
        });
      });

      stagePanel.querySelector('#partyGenreSel').addEventListener('change', () => pushSettings());
      stagePanel.querySelector('#partyTimerSel')?.addEventListener('change', () => pushSettings());
      stagePanel.querySelector('#partyDiffSel').addEventListener('change', () => pushSettings());
      stagePanel.querySelector('#partyRoundsSel').addEventListener('change', () => pushSettings());
      stagePanel.querySelector('#partySetsSel')?.addEventListener('change', () => pushSettings());

      // Host interactive Dual-Handle Year Range Slider
      const pWrap = stagePanel.querySelector('#partyYearSliderWrap');
      const pFromSl = stagePanel.querySelector('#partyYearFromSlider');
      const pToSl = stagePanel.querySelector('#partyYearToSlider');
      const pFromInp = stagePanel.querySelector('#partyYearFromInput');
      const pToInp = stagePanel.querySelector('#partyYearToInput');
      const pResetBtn = stagePanel.querySelector('#partyYearResetBtn');

      const commitPartyYears = (rawFrom, rawTo) => {
        draggingPartyEra = false;
        const pool = computePartyYearPool(room.settings);
        if (rawFrom === null || rawTo === null) {
          draftPartyYears = null;
          if (lobbyErr) lobbyErr.hidden = true;
          pushSettings({ overrideYearFrom: null, overrideYearTo: null });
          return;
        }
        let f = Math.min(pool.max, Math.max(pool.min, Math.round(Number(rawFrom) || pool.min)));
        let tt = Math.min(pool.max, Math.max(pool.min, Math.round(Number(rawTo) || pool.max)));
        if (f > tt) [f, tt] = [tt, f];
        const matching = countPartyTracksInRange(pool, f, tt);
        if (typeof matching === 'number' && matching === 0) {
          draftPartyYears = { from: f, to: tt };
          syncPartyEraCardUI(draftPartyYears);
          if (lobbyErr) {
            lobbyErr.textContent = getDict().partyYearEmptyErr;
            lobbyErr.hidden = false;
          }
          return;
        }
        if (lobbyErr) lobbyErr.hidden = true;
        if (f <= pool.min && tt >= pool.max) {
          pushSettings({ overrideYearFrom: null, overrideYearTo: null });
        } else {
          pushSettings({ overrideYearFrom: f, overrideYearTo: tt });
        }
      };

      if (pFromSl && pToSl) {
        const readPair = () => [Number(pFromSl.value), Number(pToSl.value)];

        pFromSl.addEventListener('input', () => {
          draggingPartyEra = true;
          let [f, tt] = readPair();
          if (f > tt) {
            f = tt;
            pFromSl.value = String(f);
          }
          pFromSl.classList.add('is-top');
          pToSl.classList.remove('is-top');
          draftPartyYears = { from: f, to: tt };
          syncPartyEraCardUI(draftPartyYears);
        });

        pToSl.addEventListener('input', () => {
          draggingPartyEra = true;
          let [f, tt] = readPair();
          if (tt < f) {
            tt = f;
            pToSl.value = String(tt);
          }
          pToSl.classList.add('is-top');
          pFromSl.classList.remove('is-top');
          draftPartyYears = { from: f, to: tt };
          syncPartyEraCardUI(draftPartyYears);
        });

        pFromSl.addEventListener('change', () => {
          const [f, tt] = readPair();
          commitPartyYears(f, tt);
        });
        pToSl.addEventListener('change', () => {
          const [f, tt] = readPair();
          commitPartyYears(f, tt);
        });
        const releaseDragGuard = () => {
          setTimeout(() => { draggingPartyEra = false; }, 0);
        };
        pFromSl.addEventListener('pointerup', releaseDragGuard);
        pFromSl.addEventListener('pointercancel', releaseDragGuard);
        pToSl.addEventListener('pointerup', releaseDragGuard);
        pToSl.addEventListener('pointercancel', releaseDragGuard);

        pWrap?.addEventListener('pointerdown', (e) => {
          if (pFromSl.disabled) return;
          if (e.target === pFromSl || e.target === pToSl) return;
          const rect = pWrap.getBoundingClientRect();
          if (rect.width <= 0) return;
          const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
          const pool = computePartyYearPool(room.settings);
          const targetYear = Math.round(pool.min + frac * (pool.max - pool.min));
          let [f, tt] = readPair();
          const distF = Math.abs(targetYear - f);
          const distT = Math.abs(targetYear - tt);
          if (distF < distT || (distF === distT && targetYear < f)) {
            f = Math.min(targetYear, tt);
            pFromSl.classList.add('is-top');
            pToSl.classList.remove('is-top');
          } else {
            tt = Math.max(targetYear, f);
            pToSl.classList.add('is-top');
            pFromSl.classList.remove('is-top');
          }
          draftPartyYears = { from: f, to: tt };
          syncPartyEraCardUI(draftPartyYears);
          commitPartyYears(f, tt);
        });

        const commitPartyInputs = (side) => {
          const cur = getPartyEraDisplayState(room.settings, draftPartyYears);
          const rawF = parseInt(String(pFromInp?.value || '').trim(), 10);
          const rawT = parseInt(String(pToInp?.value || '').trim(), 10);
          let f = Number.isFinite(rawF) ? Math.min(cur.max, Math.max(cur.min, rawF)) : cur.from;
          let tt = Number.isFinite(rawT) ? Math.min(cur.max, Math.max(cur.min, rawT)) : cur.to;
          if (f > tt) {
            if (side === 'from') tt = f;
            else f = tt;
          }
          if (pFromInp) pFromInp.value = String(f);
          if (pToInp) pToInp.value = String(tt);
          commitPartyYears(f, tt);
        };

        for (const [inp, side] of [[pFromInp, 'from'], [pToInp, 'to']]) {
          if (!inp) continue;
          inp.addEventListener('focus', () => inp.select());
          inp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              inp.blur();
            } else if (e.key === 'Escape') {
              draftPartyYears = null;
              syncPartyEraCardUI();
              inp.blur();
            }
          });
          inp.addEventListener('blur', () => commitPartyInputs(side));
        }

        pResetBtn?.addEventListener('click', () => commitPartyYears(null, null));
      }
      easyBtn?.addEventListener('click', () => {
        const nextVal = easyBtn.getAttribute('aria-checked') !== 'true';
        easyBtn.setAttribute('aria-checked', String(nextVal));
        pushSettings({ overrideEasy: nextVal });
      });
      bonusYearBtn?.addEventListener('click', () => {
        const nextVal = bonusYearBtn.getAttribute('aria-checked') !== 'true';
        bonusYearBtn.setAttribute('aria-checked', String(nextVal));
        pushSettings({ overrideBonusYear: nextVal });
      });
      artPickBtn?.addEventListener('click', () => {
        openArtistPicker?.(room.settings.artists || [], (picked) => {
          pushSettings({ overrideArtists: picked });
        });
      });
      artClearBtn?.addEventListener('click', () => {
        pushSettings({ overrideArtists: [] });
      });
      artChips?.addEventListener('click', (e) => {
        const rmBtn = e.target.closest('[data-party-rm-artist]');
        if (!rmBtn) return;
        const target = rmBtn.dataset.partyRmArtist;
        const nextArtists = (room.settings.artists || []).filter((a) => a !== target);
        pushSettings({ overrideArtists: nextArtists });
      });
      exToggle?.addEventListener('click', () => {
        lobbyExcludeOpen = !lobbyExcludeOpen;
        patchLobbyLive();
      });
      exGrid?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-party-ex-genre]');
        if (!btn || btn.disabled) return;
        const gid = btn.dataset.partyExGenre;
        const curEx = [...(room.settings.excludeGenres || [])];
        const idx = curEx.indexOf(gid);
        const maxEx = GENRES.filter((g) => g.id !== 'all').length - 1;
        if (idx >= 0) curEx.splice(idx, 1);
        else if (curEx.length < maxEx) curEx.push(gid);
        else return;
        pushSettings({ overrideExclude: curEx });
      });

      const startBtn = stagePanel.querySelector('#partyStartBtn');
      startBtn.addEventListener('click', async () => {
        const curEra = getPartyEraDisplayState(room.settings, draftPartyYears);
        if (curEra.isEmpty) {
          if (lobbyErr) {
            lobbyErr.textContent = getDict().partyYearEmptyErr;
            lobbyErr.hidden = false;
          }
          return;
        }
        audio.unlockOnGesture();
        startBtn.disabled = true;
        if (lobbyErr) lobbyErr.hidden = true;
        try {
          const res = await apiPost(`/api/party/${encodeURIComponent(room.code)}/start`, {
            playerId: session.playerId,
            token: session.token
          });
          if (res?.state) handleRoomState(res.state);
        } catch (err) {
          if (startBtn.isConnected) startBtn.disabled = false;
          if (lobbyErr) {
            lobbyErr.textContent = err.message || 'Could not start match';
            lobbyErr.hidden = false;
          }
        }
      });
    }

    stagePanel.querySelector('#partyLeaveBtn').addEventListener('click', () => leaveToEntry());
  }

  // Mobile Safari / Chrome fast wake-up recovery when returning from Messenger/Discord
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !active || !session) return;
    audio.ensureContext();
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      wsReconnectDelay = 900;
      connectTransport();
    }
    fetch(`/api/party/${encodeURIComponent(session.code)}/state?playerId=${encodeURIComponent(session.playerId)}&token=${encodeURIComponent(session.token)}`)
      .then((res) => {
        if (res.status === 404 || res.status === 401) {
          clearPartySession();
          return null;
        }
        return res.ok ? res.json() : null;
      })
      .then((data) => {
        if (data?.state) handleRoomState(data.state);
      })
      .catch(() => {});
  });

  return {
    open,
    close,
    leaveToEntry,
    tryResumeSession,
    isOpen,
    isInMatch,
    getRoom,
    isAudioReady,
    submitGuess,
    submitYearGuess,
    voteSkip,
    hostNext,
    hostRematch,
    kickPlayer,
    transferHost,
    toggleSpectate,
    copyInviteLink,
    render
  };
}
