# Songspot AIO Catalog Toolkit

A zero-dependency Node.js (`>= 18`) All-in-One catalog scraper, editor, report triager, enricher, calibrator, and validator for **Songspot BG** — designed so both maintainers and open-source contributors can add single songs or artists, bulk-import lists, edit/remove tracks, triage player reports, rescue unmatched tracks, or fork the game for another music scene.

> **Automatic `.env` loading:** If a `.env` file exists in the project root, `scripts/catalog.mjs` loads `YOUTUBE_API_KEY`, `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, and `YT_DLP_BIN` automatically without overriding variables already exported in your shell.

## Quick Start

### Interactive Grouped Wizard (Recommended)
```bash
npm run catalog
# or
node scripts/catalog.mjs
```
Running with no arguments opens a grouped interactive menu (**Add**, **Curate & Triage**, **Maintenance**, **Safety & Diagnostics**) that loops back to the menu after each task until you exit (`0`).

### Check Your Setup (`doctor`)
```bash
node scripts/catalog.mjs doctor
```
Verifies Node.js version, `.env` loading, `yt-dlp`, `YOUTUBE_API_KEY`, Spotify API credentials, active preset, catalog invariants, pending user reports, quarantined tracks, and backup/cache usage.

---

## Adding Songs & Artists

### 1. Add a Single Track (`add-track`)
Great for fulfilling a single *Suggest a Song* request without scraping an artist's entire discography:
```bash
# By Deezer or Apple Music URL (preview first with --dry-run)
node scripts/catalog.mjs add-track \
  --url "https://www.deezer.com/track/1488711212" \
  --genre rap --dry-run

# By artist + title search (opens an interactive top-5 picker in TTY; pass --yes to auto-pick)
node scripts/catalog.mjs add-track \
  --artist "Графа" --title "Невидим" --genre pop

# Pin a specific YouTube link (auto-hydrates view count & original release date; add --no-fetch if offline)
node scripts/catalog.mjs add-track \
  --url "https://www.deezer.com/track/1488711212" \
  --genre rap --youtube "https://youtu.be/3ecFR1dc3AA"
```

### 2. Add a Single Artist (`add-artist`)
```bash
# Preview first with --dry-run (safe — does not touch data/songs.json)
node scripts/catalog.mjs add-artist \
  --name "Графа" --latin "Grafa" --genre pop \
  --anchors "Ако има рай,Давам всичко за теб,Невидим" \
  --cap 25 --dry-run

# Apply for real (automatically backs up data/songs.json into .cache/catalog/backups/)
node scripts/catalog.mjs add-artist \
  --name "Графа" --latin "Grafa" --genre pop \
  --anchors "Ако има рай,Давам всичко за теб,Невидим" \
  --cap 25
```

> **Anchors are optional:** Providing 2–3 known track names (`--anchors`) guarantees zero homonym collisions. If omitted, the interactive wizard shows top Deezer/Apple Music candidates with sample tracks for you to pick; in non-interactive batch mode it auto-resolves using regional validation and logs ambiguous cases to `.cache/catalog/ambiguous_artists.json`.

### 3. Import an Artist List (`import` — `.json`, `.csv`, or `.txt`)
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

## Curating, Triaging & Rescuing Tracks

### Search & Inspect (`search`)
```bash
node scripts/catalog.mjs search "бяла роза"
node scripts/catalog.mjs search --artist "Графа" --genre pop --limit 15
node scripts/catalog.mjs search --year-from 1990 --year-to 1999 --difficulty 1
```

### Edit a Single Track (`edit`)
Auto-syncs `titleLatin`, `artistLatin`, `era`, `searchAliases`, enforces global `youtubeId` uniqueness, auto-hydrates YouTube views & earlier release dates from pasted YouTube URLs (unless `--no-fetch` is passed), backs up, and recalibrates touched genres:
```bash
node scripts/catalog.mjs edit bg-dz-1488711212 \
  --youtube "https://youtu.be/3ecFR1dc3AA" \
  --year 2021 --dry-run
```

### Remove Tracks or Artists (`remove`)
Strictly modifies `data/songs.json` by default—presets are **never** edited unless `--exclude` is explicitly passed:
```bash
node scripts/catalog.mjs remove --id bg-dz-1488711212 --dry-run
node scripts/catalog.mjs remove --artist "Example Artist" --dry-run
node scripts/catalog.mjs remove --artist "Example Artist" --exclude
```

### Interactive Report Triage (`triage-reports`)
Walks through pending player flags in `data/reports.jsonl` (`wrong_youtube`, `wrong_date`, `wrong_genre`, `wrong_artist`, `wrong_views`). Automatically detects YouTube URLs pasted inside player notes for 1-key apply, supports re-searching YouTube, editing metadata, removing tracks, or dismissing, then archives handled items into `data/reports.processed.jsonl` and saves/recalibrates safely on exit or `Ctrl+C`:
```bash
node scripts/catalog.mjs triage-reports
node scripts/catalog.mjs triage-reports --file data/reports.jsonl --dry-run
```

### Rescue Quarantined Tracks (`review-unmatched`)
Walks through `.cache/catalog/unmatched.json` so you can paste a YouTube URL/ID (auto-hydrated), run a custom YouTube search, drop permanently, or skip—merging rescued tracks cleanly into `data/songs.json`:
```bash
node scripts/catalog.mjs review-unmatched
```

---

## Backups, Rollback & Safety Guarantees

- Every write backs up `data/songs.json` to `.cache/catalog/backups/` and automatically prunes older backups beyond `--keep-backups` (default `20`).
- Long-running enrichment jobs show live TTY progress + ETA and flush all dirty caches cleanly on `Ctrl+C`.
- Rollback itself saves a safety backup of your current catalog before restoring:
```bash
node scripts/catalog.mjs backups
node scripts/catalog.mjs rollback latest --dry-run
node scripts/catalog.mjs rollback latest
```

---

## Choosing a YouTube Scraper Backend

| Mode | Flag | Requirements | Notes |
| :--- | :--- | :--- | :--- |
| **`auto`** *(default)* | `--yt-provider auto` | `YOUTUBE_API_KEY` and/or `yt-dlp` | Uses Google Cloud API when `YOUTUBE_API_KEY` is set and falls back to `yt-dlp` on quota exhaustion; otherwise uses `yt-dlp`. |
| **`yt-dlp`** | `--yt-provider yt-dlp` | `yt-dlp` binary in `PATH` (`brew install yt-dlp`, `pacman -S yt-dlp`, etc.) | Free, no daily API quota limits, flat search + automatic single-video hydration. |
| **`youtube-api`** | `--yt-provider youtube-api` | Google Cloud YouTube Data API v3 key (`.env`, `YOUTUBE_API_KEY`, or `--youtube-api-key`) | Zero external binaries, batched `videos.list` stats + exact `publishedAt` & Topic `"Released on:"`. Saves cache cleanly if quota is hit. |

---

## Standalone Maintenance Subcommands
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

All Bulgaria-specific rules live in [`presets/bg.json`](presets/bg.json). To build a catalog for another country or genre:
1. Copy `presets/bg.json` to e.g. `my-preset.json` and edit `country`, `idPrefix`, `genres`, `difficultyRules`, and `enableCyrillicNormalization: false` (or pass `--preset generic`).
2. Run against a new catalog file (auto-created if missing):
   ```bash
   node scripts/catalog.mjs import my-artists.json \
     --preset ./my-preset.json \
     --catalog data/my-songs.json
   ```
