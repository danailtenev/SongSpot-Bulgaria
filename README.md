# Songspot BG 🇧🇬🎵

[![CI](https://github.com/danailtenev/SongSpot-Bulgaria/actions/workflows/ci.yml/badge.svg)](https://github.com/danailtenev/SongSpot-Bulgaria/actions/workflows/ci.yml)
![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-19df70?style=flat-square&logo=node.js&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-19df70?style=flat-square)
![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

A **zero-dependency** Bulgarian music guessing game inspired by [Songspot](https://songspot.net/) — **can you name the Bulgarian hit song from just 0.1 seconds of audio?**

Play solo, take on the deterministic Daily 5-Song Challenge with anonymous global benchmarks, filter down to your favorite artists or eras, or spin up a live multiplayer Party Room over WebSockets.

<p align="center">
  <img src="docs/screenshots/desktop-solo.png" alt="Songspot BG" width="880" />
</p>

---

## Features

- **5,274 Curated Bulgarian Hits (`1955–2026`)** across **8 genres** (`Pop`, `Rap`, `Trap`, `Pop-Folk`, `Rock`, `Estrada`, `Indie / Alt`, and `Folk`), with 100% YouTube coverage, dual-handle **Era / Year Range Slider**, **Exclude Genres**, **Multi-Artist Mode**, and **5 Difficulty Tiers** (`Easy` → `Impossible`) with dynamic neon palettes.
- **Sample-Accurate `0.1s → 0.5s → 2s → 8s → 15s` Web Audio Slicing + Random Mid-Track Drops:**
  - Uses `AudioContext` + `decodeAudioData` with seeded mid-track RMS onset detection (always guaranteeing ≥ `15s` remaining and snapping past silent dips) plus anti-click fade envelopes.
- **Smart Cyrillic + Latin ("Shlyokavitsa") + Typo-Tolerant Search:**
  - Search effortlessly in Cyrillic (`"Телефонна любов"`, `"Щурците"`, `"Бяла роза"`), Latin/shlyokavitsa (`"Telefonna lyubov"`, `"6turcite"`, `"bqla roza"`, `"baro puri"`), album titles, or fast typos under time pressure (`"азси"`, `"криксо"`, `"пресалава"`).
- **Daily 5-Song Challenge + Anonymous Global Benchmarks:**
  - Deterministic daily 5-track gauntlet (`Easy → Impossible`, global and per-genre, `Europe/Sofia` calendar) with streaks, shareable scorecards, and privacy-first global solve rate / percentile benchmarks (zero cookies, zero stored IPs, zero PII).
- **Live Multiplayer Party Rooms (Zero-Dependency WebSockets):**
  - Synchronized real-time rooms (up to 16 players) with Classic & Easy→Impossible Gauntlet modes, server-enforced per-stage guess limits (`2` on `0.1s`, `3` on `0.5s–15s`), post-win Bonus Year mini-challenge, host controls (Kick, Transfer Host), Spectator mode, AFK auto-skip, room Series Wins, one-click Quick Rematch, match superlative awards, and automatic session recovery on reload.
- **Bilingual UI & Script Toggle:**
  - Switch between **English** and **Български** UI, and toggle song/artist/album display between **Кирилица** and **Latin**.
- **Seeded Friend Challenge Links:**
  - Share `?c=<songId>&d=<difficulty>&s=<seed>` links after any round so friends hear the exact same slice of the track.
- **All-in-One Modular Catalog Toolkit (`scripts/catalog.mjs`):**
  - Interactive wizard + CLI for adding single artists, importing JSON/CSV/TXT lists, enriching via `yt-dlp` or Google Cloud YouTube Data API v3, syncing original release years, calibrating difficulty tiers, and validating catalog invariants.

---

## Quick Start

### Run with Node.js (Recommended)
Requires **Node.js ≥ 18** — zero `npm install` needed:

```bash
git clone https://github.com/danailtenev/SongSpot-Bulgaria.git
cd SongSpot-Bulgaria
npm start
```

Open **http://localhost:3000** in your browser. For auto-reload during development, run `npm run dev`.

### Run with Docker Compose
```bash
docker compose up -d
```

Health check endpoint: `GET http://localhost:3000/healthz`

---

## Configuration & Self-Hosting

All environment variables are optional — see [`.env.example`](.env.example) for defaults:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP/WebSocket listening port. |
| `HOST` | `127.0.0.1` *(or `0.0.0.0` when `PORT` is set)* | Bind address. |
| `DATA_DIR` | `./data` | Writable directory for runtime `stats.json` and `reports.jsonl` (handy for Docker volumes). |
| `SONGS_PATH` | `./data/songs.json` | Path to the track catalog JSON file. |
| `MAX_AUDIO_CACHE` | `1000` | Max 30s audio preview clips cached in RAM (`~500 KB` each; lower to `150–250` on small VPS instances). |
| `DAILY_EPOCH` | `2026-12-12` | `YYYY-MM-DD` date corresponding to Daily #1 (`Europe/Sofia`). |
| `TRUST_PROXY` | `false` | Set to `true` behind Nginx/Caddy/Traefik so rate-limiting reads `X-Forwarded-For` (`CF-Connecting-IP` is handled automatically). |

### Reverse Proxy Notes (WebSockets)
Party Rooms use WebSockets at `/api/party/:code/ws` (with automatic SSE/polling fallback). When deploying behind Nginx, enable WebSocket upgrades and disable proxy buffering:

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_buffering off;
}
```

### Private Anonymous Stats
`GET /api/stats` (and `npm run stats`) shows anonymous aggregate counters and strictly returns `404` for any proxied or public internet request (accessible only from `localhost` or Tailscale `100.64.0.0/10`).

---

## Managing the Catalog & Forking for Another Country

Songspot BG ships with an **All-in-One Catalog Toolkit** documented in [`scripts/catalog/README.md`](scripts/catalog/README.md):

```bash
npm run catalog                  # Interactive wizard menu
npm run validate:catalog         # Offline catalog invariants check
npm run check                    # Syntax check all JS/MJS modules
npm test                         # Run zero-dependency node:test suite
```

Want to build **Songspot for another country or genre** (e.g. Greek, Serbian, Japanese, 90s Rock)?
1. Copy [`scripts/catalog/presets/bg.json`](scripts/catalog/presets/bg.json) to a new preset JSON (change `country`, `genres`, `difficultyRules`, `enableCyrillicNormalization: false`).
2. Run `node scripts/catalog.mjs import my-artists.json --preset ./my-preset.json --catalog data/my-songs.json`.
3. Update genre labels and copy in [`public/js/i18n.js`](public/js/i18n.js) and start the server with `SONGS_PATH=data/my-songs.json npm start`.

---

## Documentation & Contributing

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — System design, API reference, catalog schema, and conventions
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — How to submit song PRs, code changes, and run checks
- [`SECURITY.md`](SECURITY.md) — Vulnerability reporting & zero-PII privacy guarantees
- [`scripts/catalog/README.md`](scripts/catalog/README.md) — AIO Catalog Toolkit CLI & seed templates

---

## Credits & Legal Notice

- Inspired by [Songspot](https://songspot.net/).
- **License:** The source code in this repository is licensed under the [MIT License](LICENSE).
- **Audio & Metadata Disclaimer:** Songspot BG does **not** store or distribute copyrighted audio files. Short 30-second audio previews and cover art are fetched dynamically at runtime from public Deezer / Apple Music endpoints, and all music metadata, artwork, and previews remain the property of their respective artists, labels, and rights holders.
