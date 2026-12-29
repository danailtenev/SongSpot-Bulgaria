# Songspot BG — Architecture & Developer Guide

**Songspot BG** is a zero-dependency Node.js (`>= 18`, ES Modules) + vanilla browser ES Modules music guessing game where players identify Bulgarian hit songs from progressive audio clips (`0.1s → 0.5s → 2s → 8s → 15s`).

---

## 1. Codebase Overview

Zero external `npm` runtime dependencies (`package.json` uses `"type": "module"`).

### Backend (`src/`)
- **`src/server.js`**: HTTP server (`createAppServer()` factory + direct CLI runner), static SPA host, and WebSocket upgrade router.
  - Loads `data/songs.json` into memory once at startup, computes `CATALOG_MIN_YEAR`/`CATALOG_MAX_YEAR`, and pre-serializes + pre-compresses `/api/catalog` (`Brotli` + `Gzip` + `ETag`).
  - Filters Solo & Party rounds (`selectSong`) by `genre`, inclusive `yearFrom`/`yearTo` bounds (with legacy `era` fallback), `difficulty`, multi-artist `artists[]`, `excludeGenres[]`, `excludeIds[]`, or `challengeId`; generates per-round random `clipSeed` (deterministic for Daily slots and `?c=...&s=...` challenge links).
  - Resolves fresh playable 30s audio preview URLs dynamically from Deezer (`api.deezer.com/track/:id`) with iTunes fallback, proxied through same-origin `/api/audio/:id` with an in-RAM true-LRU cache (`MAX_AUDIO_CACHE`, 1h TTL) and upstream concurrency limiter (`MAX_CONCURRENT_UPSTREAM = 16`, queue `64`).
  - Serves dynamic server-side OpenGraph / Twitter Card HTML (`buildDynamicOgHtml`) for `/`, `/?party=XXXXXX`, `/?daily=<genre>`, and `/?c=<challenge>`, and injects `theme-christmas` into `<body>` only during the Dec 1 – Jan 5 (`Europe/Sofia`) seasonal window.
  - Exposes `GET /healthz`, anonymous Daily benchmark endpoints (`POST /api/daily/result`, `GET /api/daily/benchmarks`), and full Party lifecycle/moderation endpoints.
  - Applies strict CSP + security headers, reverse-proxy IP detection (`CF-Connecting-IP` + optional `TRUST_PROXY` `X-Forwarded-For`), per-IP sliding-window rate limits, `64 KB` JSON payload caps (`413`), same-origin WebSocket `Origin` validation (`isAllowedWsOrigin`), and `no-store` cache headers on `.html`/`.js`/`.css`.
- **`src/partyRooms.js`**: Real-time multiplayer room engine (`MAX_ROOMS = 150`, `MAX_PLAYERS_PER_ROOM = 16`, 6-character room codes).
  - Supports **Classic** (`5/10/15/20` rounds) and **Gauntlet** (`1×`/`2×` Easy→Impossible) modes, custom `yearFrom`/`yearTo` range filter, stage timers (`15s`/`25s`/`35s`), multi-artist filter, excluded genres, easy search, Bonus Year on win, per-round `clipSeed`, audio loading barrier (`4s` max), synced playback start (`PLAY_LEAD_IN_MS = 450`), and match awards (`fastest_ears`, `hot_streak`, `artist_whisperer`, `time_traveler`, `deep_cut_mvp`, `sniper`).
  - **Server-authoritative per-stage guess limits:** `STAGE_MAX_GUESSES = [2, 3, 3, 3, 3]` (2 guesses on `0.1s`, 3 on `0.5s–15s`). Duplicate wrong guesses do not burn tries; exhausting tries locks input while preserving audio replay/scrubbing.
  - **Server-authoritative Bonus Year (`bonusYear: true` default):** Masks `year`/`era` as `null` on the wire during `year_bonus` until reveal; scores `+200` exact, `+120` ±1 yr, `+60` ±2 yrs.
  - **Host Moderation, Spectating & AFK Auto-Skip:** Host-only `kick` (closes WS `4003`) & `transfer-host` (plus 20s disconnect auto-transfer), `spectate` toggle, and automatic `isAfk` exclusion after 2 consecutive non-interactive rounds.
  - **Series Wins & Quick Rematch:** Room-persistent `seriesWins` across matches; host `rematch` enforces a 7s podium cooldown (`FINISH_LOBBY_COOLDOWN_MS`) while keeping `seriesWins` and `playedIds`.
- **`src/wsLite.js`**: Zero-dependency RFC 6455 WebSocket server (validates `Sec-WebSocket-Version: 13`, enforces client-to-server frame masking, handles fragmented text frames, ping/pong, close codes `1002`/`1009`) designed to stream cleanly through reverse proxies and tunnels without buffering.
- **`src/visitorStats.js`**: Privacy-first anonymous aggregate analytics (`data/stats.json`). Uses an ephemeral in-RAM HMAC-SHA256 salt (wiped at midnight `Europe/Sofia` and on restart) for daily unique counts and Daily benchmark deduplication. Stores **zero** IPs, cookies, or PII. `/api/stats` returns `404` for non-localhost/non-Tailscale or proxied traffic.

### Frontend (`public/`)
- **`public/index.html`, `public/styles.css`, `public/styles/modals-party.css`, `public/styles/christmas.css`**: 3-column desktop spotlight layout + responsive mobile slide-out drawer, per-difficulty `--accent-rgb` theming, dual-handle Era/Year range sliders, enlarged invisible mobile hitbox (`.bonus-year-slider-hit`) for the Bonus Year slider, and `touch-action: manipulation` rapid-tap guard.
- **`public/js/app.js`**: Main game coordinator — Solo rounds, Exclude Genres, keyboard shortcuts (`Space`, `Enter`, `Esc`), friend challenge links (`?c=...&d=...&s=...`), and Party HUD integration.
- **`public/js/utils.js`**: Shared pure helpers (`escapeHtml`, `copyTextToClipboard`, case-aware `transliterateBgToLatin`, `formatCompactViews`, `buildSpotifyUrl`, `isChristmasSeasonInSofia`, artist/track matching) reused by `app.js`, `partyClient.js`, and feature modules.
- **`public/js/bonusYear.js`**: Unified Solo & Party Bonus Year controller (shared slider form & verdict builders, custom pointer-capture enlarged hitbox, multiplayer guess breakdown chips).
- **`public/js/dailyMode.js`**: Daily 5-song gauntlet loader, tier prefetching, anonymous global `#dailyBenchmarkCard`, and Daily tier progress bar.
- **`public/js/yearSlider.js`**: Dual-handle Era/Year Range Slider math, era-preset mapping, dynamic pool clamping, and rail + drawer widget sync.
- **`public/js/timeline.js`**: Piecewise-linear stage timeline math, playback sweep, and interactive pointer/touch/keyboard scrubbing.
- **`public/js/artistModal.js` & `public/js/statsModal.js`**: Multi-Artist picker modal and Stats/History modal controllers.
- **`public/js/partyClient.js`**: Inline main-stage Party UI, `sessionStorage` reload/tab-suspension recovery (`songspot_bg_party_session_v1`, 2h TTL) + `visibilitychange` fast reconnect, live WS + SSE + polling fallback, clock-offset sync, host 2-tap confirm controls, and podium recap.
- **`public/js/audioEngine.js`**: Web Audio API (`AudioContext` + `decodeAudioData`) engine with always-on seeded **Random Drop / Mid-Track RMS onset detection** (guaranteeing ≥ `15.25s` remaining and skipping silent dips), anti-click fade envelopes, HTMLAudio fallback, prefetching keyed by `songId + difficulty + clipSeed`, and subtle final-3s Party countdown tick.
- **`public/js/searchEngine.js`**: Bilingual Cyrillic + Latin phonetic ("shlyokavitsa") fuzzy search + bounded Damerau–Levenshtein typo-tolerant Pass 2 (runs only when Pass 1 returns `< 3` hits; exact Pass 1 hits always rank strictly ahead).
- **`public/js/i18n.js` + `public/js/i18n/*.js`**: Modular i18n registry (`LOCALES`, `SCRIPT_MODES`, `DEFAULT_LANG`, `getDict`, `getLabel`, safe default-locale fallbacks) backed by per-language ES modules (`public/js/i18n/en.js`, `public/js/i18n/bg.js`).
- **`public/js/langSwitcher.js`**: Dedicated language & title-script popover controller — renders `#langPopover` dynamically from `LOCALES` / `SCRIPT_MODES`, auto-hides the script section when `<= 1` script mode is configured, and syncs corner/rail badges and `[data-i18n]` labels.
- **`public/js/statsStore.js`**: `localStorage` persistence for Solo stats, Recent Rounds history, Daily pack progress, and shareable text grids.
- **`public/js/icons.js`**: Shared monochrome 24×24 Feather/Lucide-style stroke SVG glyph helper (used across the entire DOM instead of OS emojis).
- **`public/js/confetti.js` & `public/js/snow.js`**: Lightweight canvas animations (`prefers-reduced-motion` aware).
- **`public/manifest.json` & `public/sw.js`**: Minimal PWA shell (caches only `/icons/*` and `/manifest.json` so code updates apply immediately).

### Tooling & Tests (`scripts/`, `tests/`)
- **`scripts/catalog.mjs` + `scripts/catalog/`**: Zero-dependency All-in-One catalog toolkit (`wizard.mjs`, `curation.mjs`, `pipeline.mjs`, `env.mjs`, `http.mjs`, `providers/*`, `presets/bg.json`) supporting `add-artist`, `add-track`, `import`, `search`, `edit`, `remove`, `triage-reports`, `review-unmatched`, `sync-youtube` (`yt-dlp` / YouTube Data API v3), `sync-years`, `normalize`, `calibrate`, `sync-spotify`, `validate`, `backups`/`rollback`, and `doctor` (with auto `.env` loading, backup pruning, live progress/ETA, and `Ctrl+C` cache flush).
- **`scripts/validate_catalog.mjs`**: Offline catalog invariant validator + online Deezer/iTunes dead-preview sweeper.
- **`scripts/check.mjs`**: Cross-platform `node --check` runner across all `.js`/`.mjs` files.
- **`scripts/stats.mjs`**: CLI viewer for local/on-disk anonymous stats (honors `DATA_DIR` / `STATS_PATH`).
- **`tests/`**: Zero-dependency, catalog-independent `node:test` suites (`fixtures.mjs`, `core.test.mjs`, `catalog.test.mjs`, `i18n.test.mjs`, `server.test.mjs`, `ws.test.mjs`).

---

## 2. HTTP & WebSocket API

| Method & Path | Purpose |
| :--- | :--- |
| `GET /healthz` | Health check returning `{ ok: true, tracks, uptimeSec }`. |
| `GET /api/catalog` | Pre-compressed (Brotli/Gzip + ETag) public catalog metadata (`total`, `minYear`, `maxYear`, `songs[]`). |
| `POST /api/round` (or `GET`) | Selects a playable track filtered by `genre`, `yearFrom`/`yearTo` (or `era`), `difficulty`, `artists[]`, `excludeGenres[]`, `excludeIds[]`, `challengeId`, and optional `clipSeed`. |
| `GET /api/daily?genre=...` | Returns today's (`Europe/Sofia`) 5 deterministic tracks (`Easy → Impossible`), each with a deterministic `clipSeed`, plus anonymous `benchmarks`. |
| `POST /api/daily/result` | Records a deduplicated, zero-PII aggregate outcome for today's Sofia Daily tier and returns updated benchmarks. |
| `GET /api/daily/benchmarks` | Reads anonymous Daily tier benchmark aggregates for `?date=YYYY-MM-DD&genre=...`. |
| `GET /api/audio/:id` | Same-origin proxied + LRU-cached 30s audio preview for Web Audio decoding. |
| `POST /api/report` | Appends a validated track report to `REPORTS_PATH` (rate-limited). |
| `POST /api/party/create` | Creates a 6-char Party room (`name`, `settings`). |
| `WS /api/party/:code/ws` | Primary real-time Party WebSocket (`playerId`, `token`). |
| `GET /api/party/:code/events` | SSE fallback stream for Party state updates. |
| `GET /api/party/:code/state` | Polling fallback and reload-recovery endpoint. |
| `GET /api/party/:code/audio?t=...` | Round-token-gated audio stream (prevents leaking the active track ID). |
| `POST /api/party/:code/{join,settings,start,rematch,ready,guess,year-guess,skip,next,kick,transfer-host,spectate,leave}` | Party room lifecycle, moderation, and gameplay actions. |
| `GET /api/stats[?format=text]` | Private localhost / Tailscale-only endpoint (returns `404` over proxies/public traffic). |

---

## 3. Catalog (`data/songs.json`) Schema & Invariants

Every track in `data/songs.json` follows this schema:

```json
{
  "id": "bg-dz-1488711212",
  "source": "deezer",
  "itunesId": null,
  "deezerId": 1488711212,
  "title": "15 септември",
  "titleLatin": "15 septemvri",
  "apiTitle": "15 септември",
  "artist": "Григовор, Gena",
  "artistLatin": "Grigovor, Gena",
  "apiArtist": "Grigovor",
  "album": "Цех Депресия",
  "year": 2021,
  "era": "2020s",
  "genre": "rap",
  "difficulty": 4,
  "previewUrl": null,
  "coverUrl": "https://cdn-images.dzcdn.net/images/cover/.../1000x1000-000000-80-0-0.jpg",
  "listenUrl": "https://www.deezer.com/track/1488711212",
  "searchAliases": "Григовор, Gena Grigovor ... Цех Депресия Ceh Depresiya",
  "youtubeId": "3ecFR1dc3AA",
  "youtubeViews": 60111
}
```

### Mandatory Invariants (Verified by `npm run validate:catalog -- --strict`)
1. **Uniqueness & 100% YouTube Coverage:** Unique `id` and unique 11-char `youtubeId` on every track.
2. **Playable Audio Source:** Valid `deezerId` (preferred; preview URLs are resolved fresh at runtime so `previewUrl: null` is expected) or `itunesId` / allowed `previewUrl`.
3. **Era ↔ Year Sync:** `<2000` → `classic`, `2000–2009` → `2000s`, `2010–2019` → `2010s`, `>=2020` → `2020s`.
4. **Per-Genre Monotonic Difficulty (`1 = Easy` .. `5 = Impossible`):**
   - **`rap` & `trap` (fixed YouTube view cutoffs):** `D1 >= 3.5M`, `D2 >= 1M`, `D3 >= 250K`, `D4 >= 45K`, `D5 < 45K`.
   - **`popfolk`, `pop`, `rock`, `estrada`, `folk`, `alt`:** Ranked descending by `youtubeViews` into exact **`25% / 25% / 22% / 16% / 12%`** quantile buckets with zero overlap between adjacent tiers.

---

## 4. Key Implementation Conventions

- **Cache Busting:** Because the frontend has no bundler, static asset imports carry explicit `?v=N` query strings in `public/index.html`, `public/js/app.js`, and `public/js/partyClient.js`. Bump the matching `?v=` version whenever modifying frontend CSS or JS files.
- **Party Reload Recovery:** Never send `/leave` from `beforeunload` — doing so deletes a player's seat before a refreshed mobile tab can auto-resume via `sessionStorage`.
- **Audio SFX:** Keep only the subtle final-3s countdown tick in Party Mode (no extra win/miss/podium chimes).
- **Icons:** Use monochrome SVG stroke glyphs from `public/js/icons.js` across the DOM rather than OS emojis (plain-text clipboard share formats may keep emojis).
- **Seasonal Theme:** The Christmas theme and its UI toggles (`#drawerXmasField`, `#railXmasRow`) are automatically enabled only from Dec 1 – Jan 5 (`Europe/Sofia`) and hidden off-season.
