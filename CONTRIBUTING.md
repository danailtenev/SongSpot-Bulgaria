# Contributing to Songspot BG

Thanks for your interest in contributing! Whether you want to add Bulgarian hits to the catalog, fix track metadata, improve gameplay, or fork the engine for another music scene, this guide covers the workflow and checks.

---

## Local Development Setup

Requires **Node.js ≥ 18** (zero external `npm` runtime dependencies):

```bash
npm run dev       # starts server with --watch on http://127.0.0.1:3000
npm run check     # syntax-check every JS/MJS module
npm test          # run the zero-dependency node:test suite
npm run validate:catalog -- --strict
```

---

## Adding or Fixing Songs in `data/songs.json`

The easiest and safest way to add an artist or batch of tracks is the built-in **All-in-One Catalog Toolkit** (see [`scripts/catalog/README.md`](scripts/catalog/README.md)):

```bash
# Interactive grouped wizard (add songs/artists, edit/remove, triage reports, rescue unmatched, rollback, doctor)
npm run catalog

# Quick readiness check (Node, .env, yt-dlp/API key, preset, catalog health)
node scripts/catalog.mjs doctor

# Add a single track directly via Deezer/Apple Music URL (dry-run preview first)
node scripts/catalog.mjs add-track --url "https://www.deezer.com/track/1488711212" --genre rap --dry-run

# Or add a single artist directly with a dry-run preview first
node scripts/catalog.mjs add-artist \
  --name "Графа" --latin "Grafa" --genre pop \
  --anchors "Ако има рай,Невидим" --cap 25 --dry-run
```

### Catalog PR Checklist
Before opening a PR that modifies `data/songs.json`:
1. Run `npm run calibrate:catalog` if you added tracks or updated `youtubeViews`.
2. Run `npm run validate:catalog -- --strict` and confirm **0 errors and 0 warnings**:
   - Every track has a unique `id` and unique 11-character `youtubeId`.
   - Every track has a playable `deezerId` or `itunesId`.
   - `era` matches `year` (`<2000` `classic`, `2000–2009` `2000s`, `2010–2019` `2010s`, `>=2020` `2020s`).
   - True original release years are preferred (YouTube publish date / `"Released on:"` over compilation re-upload dates).
   - `titleLatin` and `artistLatin` are populated cleanly (use ALL-CAPS digraphs for ALL-CAPS words, e.g. `ЦЕНТЪРА` → `TSENTARA`).
   - Difficulty tiers are strictly monotonic per genre (`rap`/`trap` fixed cutoffs; other genres `25/25/22/16/12%` quantiles).

---

## Frontend & Backend Code Guidelines

- **Zero external runtime dependencies:** Keep the app pure Node.js standard library (`node:*`, backend under `src/`) + vanilla browser ES Modules (`public/js/`).
- **Formatting:** Follow `.editorconfig` (2-space indent, UTF-8, LF line endings).
- **Bump `?v=` cache-busting query strings:** Whenever you modify `public/styles.css`, `public/styles/*.css`, or any file in `public/js/*.js`, bump its `?v=N` version string across `public/index.html` and the importing ES modules.
- **Icons:** Use uniform monochrome stroke SVGs from `public/js/icons.js` in the DOM (reserve OS emojis for plain-text clipboard share scorecards only).
- **Internationalization (i18n):** UI languages live in per-locale ES modules under `public/js/i18n/` (`en.js`, `bg.js`) registered in `public/js/i18n.js`, and `#langPopover` is rendered dynamically by `public/js/langSwitcher.js`.
  - When adding new user-facing copy, add the key to every locale file under `public/js/i18n/`.
  - **Adding a new UI language:** copy `public/js/i18n/en.js` to `public/js/i18n/<code>.js`, translate `label`, `shortLabel`, `badge`, `genres`, `eras`, `difficulties`, and `strings`, register it in `LOCALES` inside `public/js/i18n.js`, and run `npm test` (`tests/i18n.test.mjs` verifies 100% key/taxonomy/HTML binding parity). Forks with a single script (e.g., Latin-only catalogs) can keep one entry in `SCRIPT_MODES` to auto-hide the title-script toggle.
- **Tests & CI:** Run `npm run check`, `npm run validate:catalog -- --strict`, and `npm test` before submitting your PR. See [`ARCHITECTURE.md`](ARCHITECTURE.md) for a full system overview.
