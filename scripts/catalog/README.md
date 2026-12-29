# Songspot AIO Catalog Toolkit

A zero-dependency Node.js (`>= 18`) All-in-One catalog scraper, enricher, calibrator, and validator for **Songspot BG** — designed so both maintainers and open-source contributors can add a single artist, bulk-import a list of artists, maintain metadata, or fork the game for another country/music scene.

## Quick Start

### Interactive Wizard (Recommended for first run)
```bash
npm run catalog
# or
node scripts/catalog.mjs
```
Running with no arguments opens a guided menu to add an artist, import a list, pick your YouTube scraper backend (`yt-dlp` vs Google Cloud YouTube Data API v3), run maintenance passes, or validate `data/songs.json`.

---

## Adding Artists

### 1. Add a Single Artist
```bash
# Preview first with --dry-run (safe — does not touch data/songs.json)
node scripts/catalog.mjs add-artist \
  --name "Графа" \
  --latin "Grafa" \
  --genre pop \
  --anchors "Ако има рай,Давам всичко за теб,Невидим" \
  --cap 25 \
  --dry-run

# Apply for real (automatically backs up data/songs.json into .cache/catalog/backups/)
node scripts/catalog.mjs add-artist \
  --name "Графа" \
  --latin "Grafa" \
  --genre pop \
  --anchors "Ако има рай,Давам всичко за теб,Невидим" \
  --cap 25
```

> **Anchors are optional:** Providing 2–3 known track names (`--anchors`) guarantees zero homonym collisions. If omitted, the interactive wizard shows top Deezer/Apple Music candidates with sample tracks for you to pick; in non-interactive batch mode it auto-resolves using regional validation and logs ambiguous cases to `.cache/catalog/ambiguous_artists.json`.

### 2. Import an Artist List (`.json`, `.csv`, or `.txt`)
See ready-to-copy templates in [`examples/`](examples/):
- [`examples/artists.example.json`](examples/artists.example.json) — full per-artist options (`anchors`, `cap`, `minYear`, `strictRegion`, `aliases`, `deezerId`, `itunesId`, `allowInstrumental`)
- [`examples/artists.example.csv`](examples/artists.example.csv) — spreadsheet-friendly format
- [`examples/artists.example.txt`](examples/artists.example.txt) — minimal `Name | genre | anchor1; anchor2 | cap` (or 1 artist per line with `--genre`)

```bash
node scripts/catalog.mjs import scripts/catalog/examples/artists.example.json --dry-run
node scripts/catalog.mjs import my-artists.csv
node scripts/catalog.mjs import my-artists.txt --genre rock
```

---

## Choosing a YouTube Scraper Backend

Every YouTube lookup uses the same strict verification engine (artist & collective expansions, sequel-number parity, karaoke/reaction/cover filtering, global `youtubeId` deduplication), powered by your choice of two backends:

| Mode | Flag | Requirements | Notes |
| :--- | :--- | :--- | :--- |
| **`auto`** *(default)* | `--yt-provider auto` | `YOUTUBE_API_KEY` and/or `yt-dlp` | Uses Google Cloud API when `YOUTUBE_API_KEY` is set and falls back to `yt-dlp` on quota exhaustion; otherwise uses `yt-dlp`. |
| **`yt-dlp`** | `--yt-provider yt-dlp` | `yt-dlp` binary in `PATH` (`brew install yt-dlp`, `pacman -S yt-dlp`, etc.) | Free, no daily API quota limits, flat search + automatic single-video hydration. |
| **`youtube-api`** | `--yt-provider youtube-api` | Google Cloud YouTube Data API v3 key (`YOUTUBE_API_KEY` or `--youtube-api-key`) | Zero external binaries, batched `videos.list` stats + exact `publishedAt` & Topic `"Released on:"`. Saves cache cleanly if quota is hit. |

---

## Pipeline Stages & Safety Guarantees

By default, `add-artist` and `import` run the full 6-phase pipeline end-to-end:
1. **Resolve** — Lock onto exact Deezer & Apple Music artist IDs.
2. **Fetch** — Pull discographies from Deezer + Apple Music, filter remixes/karaoke/homonyms, deduplicate, and cap per artist.
3. **YouTube** — Match unique official YouTube video IDs, view counts, titles, and publish dates.
4. **Release Years** — Reconcile true original release years across YouTube (`Released on:` / `publishDate` / title), Apple Music, and Deezer + sync `era`.
5. **Normalize** — Restore Bulgarian Cyrillic titles on Latin-spelled BG tracks while preserving `titleLatin` and `searchAliases` (preset-controlled).
6. **Merge, Calibrate & Validate** — Quarantine tracks without a verified unique YouTube ID to `.cache/catalog/unmatched.json` (pass `--allow-missing-youtube` to override), back up `data/songs.json`, recalibrate difficulty tiers (`1..5`), and validate all invariants.

### Standalone Maintenance Subcommands
```bash
# Fill in missing YouTube IDs/views (or --all to refresh)
node scripts/catalog.mjs sync-youtube --yt-provider auto

# Reconcile original release years & eras (add --offline for cache-only)
node scripts/catalog.mjs sync-years --genre pop

# Restore Cyrillic titles on Latin-spelled Bulgarian tracks
node scripts/catalog.mjs normalize --dry-run

# Recalibrate per-genre difficulty tiers (rap/trap fixed cutoffs; 25/25/22/16/12% quantiles)
node scripts/catalog.mjs calibrate

# Optional Spotify Web API popularity sync
SPOTIFY_CLIENT_ID=... SPOTIFY_CLIENT_SECRET=... node scripts/catalog.mjs sync-spotify

# Offline invariant check + optional online dead-preview sweeper
node scripts/catalog.mjs validate --strict
node scripts/catalog.mjs validate --check-previews --daily-next 14
```

You can also skip individual phases during `add-artist` / `import` with `--skip-youtube`, `--skip-years`, `--skip-normalize`, `--skip-calibrate`, `--skip-validate`, or stop early with `--only-phase resolve|fetch|youtube`.

---

## Forking for Another Country / Music Scene

All Bulgaria-specific rules live in [`presets/bg.json`](presets/bg.json) (genres, difficulty rules, excluded artists, regional labels, co-artists, homonym traps, collective aliases, verified year overrides, Cyrillic normalizer rules).

To build a brand-new catalog for another country or genre:
1. Copy `presets/bg.json` to e.g. `my-preset.json` and edit `country`, `idPrefix`, `genres`, `difficultyRules`, and `enableCyrillicNormalization: false` (or pass `--preset generic`).
2. Run against a new catalog file (auto-created if missing):
   ```bash
   node scripts/catalog.mjs import my-artists.json \
     --preset ./my-preset.json \
     --catalog data/my-songs.json
   ```
