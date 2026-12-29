#!/usr/bin/env node
/**
 * Songspot AIO Catalog Toolkit (Zero-Dependency Node.js ESM)
 *
 * Run with no arguments for an interactive wizard (`npm run catalog`),
 * or pass a subcommand for scriptable CLI usage (`node scripts/catalog.mjs --help`).
 */
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_CACHE_DIR,
  DEFAULT_CATALOG_PATH,
  listBuiltInPresets,
  loadPreset,
  resolvePresetFilePath,
  ROOT_DIR
} from './catalog/config.mjs';
import {
  addSingleTrack,
  editCatalogTrack,
  removeCatalogTracks,
  reviewUnmatchedSession,
  runDoctor,
  searchCatalogTracks,
  triageReportsSession
} from './catalog/curation.mjs';
import { loadDotEnv } from './catalog/env.mjs';
import {
  backupCatalog,
  DEFAULT_MAX_BACKUPS,
  installSigintHandler,
  listCatalogBackups,
  readCatalog,
  restoreCatalogBackup,
  writeCatalogAtomic
} from './catalog/http.mjs';
import {
  calibrateDifficulties,
  enrichYoutubeForTracks,
  normalizeCyrillicForTracks,
  runAddPipeline,
  syncReleaseYearsForTracks
} from './catalog/pipeline.mjs';
import { syncSpotifyPopularity } from './catalog/providers/spotify.mjs';
import { createYoutubeClient } from './catalog/providers/youtube.mjs';
import { loadArtistSeedsFile, normalizeArtistSeed } from './catalog/seeds.mjs';
import { buildInteractiveTrackPicker, runInteractiveWizard } from './catalog/wizard.mjs';
import { printIssueGroup, runPreviewSweep, validateCatalogOffline } from './validate_catalog.mjs';

function printHelp() {
  console.log(`
Songspot AIO Catalog Toolkit — Add artists/tracks, curate metadata, triage reports & validate catalogs.

Usage:
  node scripts/catalog.mjs                         Launch interactive grouped wizard
  node scripts/catalog.mjs <command> [options]     Run a specific subcommand

Add Commands:
  add-artist        Add a single artist end-to-end (resolve -> fetch -> yt -> years -> normalize -> merge)
  add-track         Add a single track via Deezer/Apple URL or --artist + --title search
  import <file>     Import a list of artists from JSON, CSV, or TXT end-to-end

Curate & Triage Commands:
  search [query]    Search/filter existing catalog tracks (Cyrillic, Latin, ID, genre, artist, year)
  edit <id>         Surgically update a track (--title, --artist, --genre, --year, --youtube, --views)
  remove            Remove track(s) by --id or artist by --artist (add --exclude to update preset)
  triage-reports    Interactive review of data/reports.jsonl (archives handled entries)
  review-unmatched  Interactive rescue of quarantined tracks in .cache/catalog/unmatched.json

Maintenance Commands:
  sync-youtube      Match missing YouTube IDs/views (or --all to refresh) on existing catalog
  sync-years        Reconcile true original release years & eras (YouTube + Apple Music + Deezer)
  normalize         Restore Bulgarian Cyrillic titles on Latin-spelled tracks (keeps titleLatin)
  calibrate         Recalibrate per-genre difficulty tiers (1..5) and era sync
  sync-spotify      Optional Spotify Web API popularity sync (requires SPOTIFY_CLIENT_ID/SECRET)
  validate          Run catalog invariant checks (& optional --check-previews dead-link sweep)

Safety & Diagnostic Commands:
  backups           List timestamped backups in .cache/catalog/backups/
  rollback [name]   Restore latest (or named) backup safely (backs up current catalog first)
  doctor            Check Node version, .env, yt-dlp, API keys, preset, catalog health & cache
  presets           List available regional presets

Key Options:
  --name <name>             Artist display name (add-artist)
  --artist <name>           Artist name (add-track, search, edit, remove)
  --title <title>           Track title (add-track, edit)
  --url <url>               Deezer or Apple Music track URL (add-track)
  --youtube <url|id>        Pin YouTube URL or 11-char ID (add-track, edit; auto-hydrates views & date)
  --views <N>               Override youtubeViews (edit)
  --year <YYYY>             Override release year (add-track, edit)
  --genre <genre>           Genre filter or target (pop, rap, trap, popfolk, rock, estrada, alt, folk)
  --id <trackId>            Track ID or YouTube ID (edit, remove)
  --exclude                 With remove --artist: also append artist to excludedArtists in active preset
  --no-fetch                Skip network hydration when pinning a YouTube URL/ID
  --yes                     Auto-pick top match in non-interactive mode (add-track)
  --yt-provider <mode>      auto (default) | yt-dlp | youtube-api
  --youtube-api-key <key>   Google Cloud YouTube Data API v3 key (or .env / env YOUTUBE_API_KEY)
  --yt-dlp-bin <path>       Custom yt-dlp binary path (or .env / env YT_DLP_BIN)
  --catalog <path>          Path to songs.json (default: data/songs.json)
  --preset <name|path>      Regional preset name or JSON file (default: bg; "generic" for neutral)
  --cache-dir <dir>         Cache & backup directory (default: .cache/catalog)
  --keep-backups <N>        Max backups to keep per catalog (default: 20)
  --concurrency <N>         Parallel workers (default: 4)
  --dry-run                 Preview changes without writing files
  --refresh                 Ignore cached resolution / YouTube lookup entries
  --strict                  With validate: treat warnings as errors
  --check-previews          With validate: run online Deezer/iTunes dead-preview sweep
  --help, -h                Show this help

Examples:
  npm run catalog
  node scripts/catalog.mjs doctor
  node scripts/catalog.mjs add-track --url "https://www.deezer.com/track/1488711212" --genre rap --dry-run
  node scripts/catalog.mjs add-track --artist "Графа" --title "Невидим" --genre pop
  node scripts/catalog.mjs search "бяла роза"
  node scripts/catalog.mjs edit bg-dz-1488711212 --youtube "https://youtu.be/3ecFR1dc3AA" --year 2021
  node scripts/catalog.mjs remove --id bg-dz-1488711212 --dry-run
  node scripts/catalog.mjs triage-reports
  node scripts/catalog.mjs review-unmatched
  node scripts/catalog.mjs backups
  node scripts/catalog.mjs rollback latest
`.trim());
}

const VALUE_FLAGS = new Set([
  'name', 'genre', 'latin', 'anchors', 'cap', 'min-year', 'aliases',
  'deezer-id', 'itunes-id', 'yt-provider', 'youtube-api-key', 'yt-dlp-bin',
  'catalog', 'preset', 'cache-dir', 'concurrency', 'only-phase',
  'daily-next', 'limit', 'delay-ms', 'checkpoint', 'out', 'max-print', 'file',
  'artist', 'title', 'title-latin', 'artist-latin', 'album', 'url',
  'youtube', 'views', 'year', 'year-from', 'year-to', 'difficulty',
  'id', 'keep-backups', 'reports', 'processed', 'unmatched'
]);

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') {
      flags.help = true;
      continue;
    }
    if (!raw.startsWith('--')) {
      positionals.push(raw);
      continue;
    }
    const stripped = raw.slice(2);
    const eqIdx = stripped.indexOf('=');
    if (eqIdx >= 0) {
      const k = stripped.slice(0, eqIdx);
      flags[k] = stripped.slice(eqIdx + 1);
      continue;
    }
    if (VALUE_FLAGS.has(stripped) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[stripped] = argv[++i];
    } else {
      flags[stripped] = true;
    }
  }

  return {
    command: positionals[0] || null,
    args: positionals.slice(1),
    flags
  };
}

async function handleAddTrack({
  catalogPath,
  cacheDir,
  preset,
  url,
  deezerId,
  itunesId,
  artist,
  title,
  genre,
  year,
  youtube,
  ytProvider,
  youtubeApiKey,
  ytDlpBin,
  noFetch,
  skipYoutube,
  skipYears,
  skipNormalize,
  skipCalibrate,
  skipValidate,
  allowMissingYoutube,
  dryRun,
  maxBackups,
  yes = false,
  pickTrack = null
}) {
  const existingSongs = await readCatalog(catalogPath, { createIfMissing: true });
  let localRl = null;
  let picker = pickTrack;
  if (!picker && !yes && process.stdin.isTTY) {
    localRl = readline.createInterface({ input, output });
    picker = buildInteractiveTrackPicker(localRl);
  }

  try {
    const res = await addSingleTrack(existingSongs, {
      url,
      deezerId,
      itunesId,
      artist,
      title,
      genre,
      year,
      youtube,
      preset,
      cacheDir,
      ytProvider,
      youtubeApiKey,
      ytDlpBin,
      noFetch,
      skipYoutube,
      skipYears,
      skipNormalize,
      skipCalibrate,
      allowMissingYoutube,
      pickTrack: picker
    });

    if (res.cancelled) {
      console.log('Cancelled.');
      return;
    }
    if (res.skippedDupes.length > 0) {
      console.log(`Skipped (${res.skippedDupes[0]._skipReason}): ${res.stagedTrack.artist} — ${res.stagedTrack.title}`);
      return;
    }
    if (res.quarantined.length > 0 && res.added.length === 0) {
      console.log('Track quarantined to unmatched.json because no unique YouTube match was found. Pass --youtube <url> or --allow-missing-youtube.');
      return;
    }

    const addedTrack = res.added[0];
    if (!skipValidate) {
      const val = validateCatalogOffline(res.merged);
      console.log(`  Validation check: ${val.errors.length} error(s), ${val.warnings.length} warning(s).`);
    }

    if (dryRun) {
      console.log(`\n[DRY RUN] Would add: [${addedTrack.genre} D${addedTrack.difficulty} ${addedTrack.year}] ${addedTrack.artist} — ${addedTrack.title} (${addedTrack.id}, yt=${addedTrack.youtubeId || 'NONE'}, views=${(addedTrack.youtubeViews || 0).toLocaleString('en-US')})`);
      return;
    }

    const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
    if (backupPath) console.log(`  Backup saved -> ${backupPath}`);
    await writeCatalogAtomic(catalogPath, res.merged);
    console.log(`\n✅ Added [${addedTrack.genre} D${addedTrack.difficulty} ${addedTrack.year}] ${addedTrack.artist} — ${addedTrack.title} (${addedTrack.id}) -> ${catalogPath} (total: ${res.merged.length})`);
  } finally {
    localRl?.close();
  }
}

async function handleSearch({ catalogPath, query, genre, artist, yearFrom, yearTo, difficulty, limit }) {
  const songs = await readCatalog(catalogPath);
  const { totalMatches, tracks } = searchCatalogTracks(songs, {
    query, genre, artist, yearFrom, yearTo, difficulty, limit: limit || 25
  });
  console.log(`\nFound ${totalMatches} matching track(s)${totalMatches > tracks.length ? ` (showing top ${tracks.length})` : ''}:`);
  for (const s of tracks) {
    const views = (Number(s.youtubeViews) || 0).toLocaleString('en-US');
    console.log(`  ${s.id.padEnd(20)} [${s.genre.padEnd(7)} D${s.difficulty} ${s.year}] ${s.artist} — ${s.title}  (yt:${s.youtubeId || 'NONE'} · ${views} views)`);
  }
}

async function handleEdit({
  catalogPath,
  cacheDir,
  preset,
  id,
  patch,
  ytProvider,
  youtubeApiKey,
  ytDlpBin,
  noFetch,
  skipCalibrate,
  dryRun,
  maxBackups
}) {
  const songs = await readCatalog(catalogPath);
  const { track, changes } = await editCatalogTrack(songs, id, patch, {
    preset,
    ytProvider,
    youtubeApiKey,
    ytDlpBin,
    noFetch,
    skipCalibrate
  });

  if (changes.length === 0) {
    console.log(`No changes detected for ${track.id} (${track.artist} — ${track.title}).`);
    return;
  }

  console.log(`\nTrack ${track.id} (${track.artist} — ${track.title}):`);
  for (const ch of changes) console.log(`  • ${ch}`);
  console.log(`  Difficulty now: D${track.difficulty} (${track.genre} · ${track.year} / ${track.era})`);

  if (dryRun) {
    console.log('\n[DRY RUN] No changes written.');
    return;
  }

  const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
  if (backupPath) console.log(`  Backup saved -> ${backupPath}`);
  await writeCatalogAtomic(catalogPath, songs);
  console.log(`✅ Saved edit to ${catalogPath}`);
}

async function handleRemove({
  catalogPath,
  cacheDir,
  preset,
  presetSpec,
  id,
  artist,
  excludeArtist,
  skipCalibrate,
  dryRun,
  maxBackups
}) {
  const songs = await readCatalog(catalogPath);
  const presetPath = excludeArtist ? resolvePresetFilePath(presetSpec) : null;
  const { kept, removed, excludedAdded } = await removeCatalogTracks(songs, {
    id,
    artist,
    preset,
    presetPath,
    excludeArtist,
    dryRun,
    skipCalibrate
  });

  if (removed.length === 0 && excludedAdded.length === 0) {
    console.log('No matching tracks found to remove.');
    return;
  }

  console.log(`\nMatched ${removed.length} track(s) for removal:`);
  for (const s of removed.slice(0, 25)) {
    console.log(`  - ${s.id} [${s.genre} D${s.difficulty} ${s.year}] ${s.artist} — ${s.title}`);
  }
  if (removed.length > 25) console.log(`  ... and ${removed.length - 25} more`);
  if (excludedAdded.length > 0) {
    console.log(`  Preset excludedArtists additions: ${excludedAdded.join(', ')}`);
  }

  if (dryRun) {
    console.log(`\n[DRY RUN] Would remove ${removed.length} track(s) (new total: ${kept.length}). No changes written.`);
    return;
  }

  if (removed.length > 0) {
    const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
    if (backupPath) console.log(`  Backup saved -> ${backupPath}`);
    await writeCatalogAtomic(catalogPath, kept);
    console.log(`✅ Removed ${removed.length} track(s) -> ${catalogPath} (new total: ${kept.length})`);
  }
}

async function handleTriageReports({
  catalogPath,
  reportsPath,
  processedPath,
  cacheDir,
  preset,
  ytProvider,
  youtubeApiKey,
  ytDlpBin,
  noFetch,
  dryRun,
  maxBackups,
  ask = null
}) {
  let localRl = null;
  let askFn = ask;
  if (!askFn) {
    localRl = readline.createInterface({ input, output });
    askFn = (q) => localRl.question(q);
  }
  try {
    await triageReportsSession({
      catalogPath,
      reportsPath: reportsPath || path.join(ROOT_DIR, 'data', 'reports.jsonl'),
      processedPath,
      cacheDir,
      preset,
      ytProvider,
      youtubeApiKey,
      ytDlpBin,
      noFetch,
      dryRun,
      maxBackups,
      ask: askFn
    });
  } finally {
    localRl?.close();
  }
}

async function handleReviewUnmatched({
  catalogPath,
  unmatchedPath,
  cacheDir,
  preset,
  ytProvider,
  youtubeApiKey,
  ytDlpBin,
  noFetch,
  dryRun,
  maxBackups,
  ask = null
}) {
  let localRl = null;
  let askFn = ask;
  if (!askFn) {
    localRl = readline.createInterface({ input, output });
    askFn = (q) => localRl.question(q);
  }
  try {
    await reviewUnmatchedSession({
      catalogPath,
      unmatchedPath,
      cacheDir,
      preset,
      ytProvider,
      youtubeApiKey,
      ytDlpBin,
      noFetch,
      dryRun,
      maxBackups,
      ask: askFn
    });
  } finally {
    localRl?.close();
  }
}

async function handleBackups({ catalogPath, cacheDir }) {
  const backups = await listCatalogBackups(catalogPath, cacheDir, { includeTrackCount: true });
  if (backups.length === 0) {
    console.log(`No backups found in ${path.join(cacheDir, 'backups')}.`);
    return;
  }
  console.log(`\nCatalog backups (${backups.length}, newest first):`);
  backups.forEach((b, idx) => {
    const kb = (b.sizeBytes / 1024).toFixed(0).padStart(5);
    const cnt = b.trackCount !== null ? `${b.trackCount} tracks` : '? tracks';
    console.log(`  ${String(idx + 1).padStart(2)}) ${b.name}  (${cnt} · ${kb} KB)`);
  });
}

async function handleRollback({ catalogPath, cacheDir, target, dryRun, maxBackups }) {
  if (dryRun) {
    const backups = await listCatalogBackups(catalogPath, cacheDir, { includeTrackCount: true });
    const chosen = (!target || target === 'latest') ? backups[0] : backups.find((b) => b.name === target);
    if (!chosen) throw new Error(`Backup not found: ${target || 'latest'}`);
    console.log(`[DRY RUN] Would restore ${chosen.name} (${chosen.trackCount ?? '?'} tracks) -> ${catalogPath}`);
    return;
  }
  const res = await restoreCatalogBackup(catalogPath, target || 'latest', cacheDir, { maxBackups });
  if (res.safetyBackupPath) console.log(`  Safety backup of previous catalog -> ${res.safetyBackupPath}`);
  console.log(`✅ Restored ${res.trackCount} track(s) from ${path.basename(res.restoredFrom)} -> ${catalogPath}`);
}

async function handleDoctor({ catalogPath, cacheDir, preset: presetSpec, ytDlpBin, youtubeApiKey }) {
  const info = await runDoctor({
    rootDir: ROOT_DIR,
    catalogPath,
    cacheDir,
    presetSpec,
    ytDlpBin,
    youtubeApiKey
  });

  const mark = (ok) => (ok ? '✅' : '❌');
  const warnMark = (ok) => (ok ? '✅' : '⚠️ ');
  const mb = (info.cacheBytes / (1024 * 1024)).toFixed(2);

  console.log('\nSongspot AIO Catalog Toolkit — Doctor');
  console.log('-------------------------------------');
  console.log(`  ${mark(info.nodeOk)} Node.js:            v${info.nodeVersion} (requires >= 18)`);
  console.log(`  ${info.envExists ? '✅' : 'ℹ️ '} .env file:          ${info.envExists ? 'detected & auto-loaded' : 'not present (using shell env)'}`);
  console.log(`  ${warnMark(info.ytDlpOk)} yt-dlp binary:      ${info.ytDlpOk ? 'installed & runnable' : 'not found in PATH'}`);
  console.log(`  ${warnMark(info.hasYtApi)} YouTube Data API:   ${info.hasYtApi ? 'YOUTUBE_API_KEY configured' : 'not set (optional if yt-dlp is installed)'}`);
  console.log(`  ${info.hasSpotify ? '✅' : 'ℹ️ '} Spotify Web API:    ${info.hasSpotify ? 'configured' : 'not set (optional)'}`);
  console.log(`  ${mark(info.preset.ok)} Active preset:      ${info.preset.ok ? `${info.preset.id} (${info.preset.genres} genres, ${info.preset.excludedArtists} excluded)` : info.preset.error}`);
  console.log(`  ${mark(info.catalog.ok)} Catalog invariants: ${info.catalog.exists ? `${info.catalog.tracks} tracks · ${info.catalog.errors} error(s) · ${info.catalog.warnings} warning(s)` : info.catalog.error}`);
  console.log(`  ℹ️  Backups / Cache:    ${info.backupsCount} backup(s) · ${info.cacheFiles} cache file(s) (${mb} MB)`);
  console.log(`  ℹ️  Queues:             ${info.pendingReports} pending report(s) · ${info.unmatchedCount} quarantined unmatched track(s)`);
  console.log(`\nOverall status: ${info.ok ? '✅ Ready' : '⚠️  Needs attention'}`);
  if (!info.ok) process.exitCode = 1;
}

async function handleSyncYoutube({ catalogPath, cacheDir, preset, ytProvider, youtubeApiKey, ytDlpBin, concurrency, all, genre, refresh, dryRun, skipCalibrate, maxBackups }) {
  const songs = await readCatalog(catalogPath);
  const targets = songs.filter((s) => {
    if (genre && s.genre !== genre) return false;
    if (all) return true;
    return !s.youtubeId || !(Number(s.youtubeViews) > 0);
  });

  if (targets.length === 0) {
    console.log('All target tracks already have verified YouTube IDs and view counts! (Pass --all to force refresh.)');
    return;
  }

  const ytClient = await createYoutubeClient({
    provider: ytProvider,
    apiKey: youtubeApiKey,
    ytDlpBin,
    preset
  });
  const usedVideoIds = new Set(
    songs
      .filter((s) => !targets.includes(s))
      .map((s) => s.youtubeId)
      .filter(Boolean)
  );

  const res = await enrichYoutubeForTracks(targets, {
    usedVideoIds,
    ytClient,
    cacheDir,
    refresh: Boolean(refresh || all),
    concurrency
  });

  if (!skipCalibrate) {
    const touched = genre ? [genre] : null;
    calibrateDifficulties(songs, { preset, genres: touched });
  }

  for (const s of songs) {
    for (const k of Object.keys(s)) {
      if (k.startsWith('_')) delete s[k];
    }
  }

  if (dryRun) {
    console.log(`[DRY RUN] Matched ${res.matched}/${res.total} target tracks. No changes written.`);
    return;
  }

  const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
  if (backupPath) console.log(`Backup saved -> ${backupPath}`);
  await writeCatalogAtomic(catalogPath, songs);
  console.log(`✅ YouTube sync saved (${res.matched}/${res.total} matched) -> ${catalogPath}`);
}

async function handleSyncYears({ catalogPath, cacheDir, preset, genre, offline, dryRun, maxBackups }) {
  const songs = await readCatalog(catalogPath);
  const targets = genre ? songs.filter((s) => s.genre === genre) : songs;
  const { updated } = await syncReleaseYearsForTracks(targets, { cacheDir, preset, offline });

  if (dryRun) {
    console.log(`[DRY RUN] Would update release years on ${updated}/${targets.length} track(s). No changes written.`);
    return;
  }
  if (updated > 0) {
    const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
    if (backupPath) console.log(`Backup saved -> ${backupPath}`);
    await writeCatalogAtomic(catalogPath, songs);
    console.log(`✅ Updated ${updated} release year(s) -> ${catalogPath}`);
  } else {
    console.log('No release year changes needed.');
  }
}

async function handleNormalize({ catalogPath, cacheDir, preset, genre, dryRun, maxBackups }) {
  const songs = await readCatalog(catalogPath);
  const targets = genre ? songs.filter((s) => s.genre === genre) : songs;
  const { converted, changes } = await normalizeCyrillicForTracks(targets, { cacheDir, preset });

  for (const ch of changes.slice(0, 30)) {
    console.log(`  [${ch.source}] ${ch.artist} — ${ch.from}  ==>  ${ch.to}`);
  }
  if (changes.length > 30) console.log(`  ... and ${changes.length - 30} more`);

  if (dryRun) {
    console.log(`[DRY RUN] Would normalize ${converted} title(s). No changes written.`);
    return;
  }
  if (converted > 0) {
    const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
    if (backupPath) console.log(`Backup saved -> ${backupPath}`);
    await writeCatalogAtomic(catalogPath, songs);
    console.log(`✅ Applied ${converted} Cyrillic title conversion(s) -> ${catalogPath}`);
  }
}

async function handleCalibrate({ catalogPath, cacheDir, preset, genre, dryRun, maxBackups }) {
  const songs = await readCatalog(catalogPath);
  const { clearedDupes, summary } = calibrateDifficulties(songs, {
    preset,
    genres: genre ? [genre] : null
  });

  console.log('\nCalibrated difficulty distribution (D1 / D2 / D3 / D4 / D5):');
  for (const [g, info] of Object.entries(summary).sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${g.padEnd(9)} ${String(info.total).padStart(4)} tracks  [${info.tiers.map((n) => String(n).padStart(3)).join(' / ')}]`);
  }
  if (clearedDupes > 0) {
    console.log(`Cleared ${clearedDupes} duplicate youtubeId collision(s).`);
  }

  if (dryRun) {
    console.log('\n[DRY RUN] No changes written.');
    return;
  }
  const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
  if (backupPath) console.log(`Backup saved -> ${backupPath}`);
  await writeCatalogAtomic(catalogPath, songs);
  console.log(`✅ Calibrated catalog saved -> ${catalogPath}`);
}

async function handleSyncSpotify({ catalogPath, cacheDir, preset, genre, blendDifficulty, dryRun, maxBackups }) {
  const songs = await readCatalog(catalogPath);
  const { matched, total } = await syncSpotifyPopularity(songs, {
    preset,
    genre,
    blendDifficulty
  });

  if (dryRun) {
    console.log(`[DRY RUN] Matched ${matched}/${total} tracks on Spotify. No changes written.`);
    return;
  }
  const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
  if (backupPath) console.log(`Backup saved -> ${backupPath}`);
  await writeCatalogAtomic(catalogPath, songs);
  console.log(`✅ Spotify sync saved (${matched}/${total} matched) -> ${catalogPath}`);
}

async function handleValidate({ catalogPath, cacheDir, strict, checkPreviews, dailyNext, genre, limit, concurrency, delayMs, resume, checkpoint, outPath, maxPrint }) {
  const songs = await readCatalog(catalogPath);
  console.log(`Loaded ${songs.length} track(s) from ${path.relative(ROOT_DIR, catalogPath) || catalogPath}`);

  const offline = validateCatalogOffline(songs);
  console.log('\nPer-genre difficulty distribution (D1 / D2 / D3 / D4 / D5):');
  for (const [g, info] of Object.entries(offline.genreSummary)) {
    console.log(`  ${g.padEnd(9)} ${String(info.total).padStart(4)} tracks  [${info.tiers.map((n) => String(n).padStart(3)).join(' / ')}]`);
  }

  printIssueGroup('ERRORS', offline.errors, maxPrint || 20);
  printIssueGroup('WARNINGS', offline.warnings, maxPrint || 20);
  console.log(`\nOffline validation summary: ${offline.errors.length} error(s), ${offline.warnings.length} warning(s).`);

  let sweepReport = null;
  if (checkPreviews) {
    sweepReport = await runPreviewSweep(songs, {
      genre: genre || null,
      dailyNext: Number(dailyNext) || 0,
      limit: Number(limit) || 0,
      concurrency: Number(concurrency) || 6,
      delayMs: Number(delayMs) || 160,
      resume: Boolean(resume),
      checkpointPath: checkpoint ? path.resolve(checkpoint) : path.join(cacheDir, 'preview_sweep_checkpoint.json'),
      probeItunes: true
    });
    console.log(
      `\nPreview sweep summary: ${sweepReport.playableCount}/${sweepReport.totalTargets} playable · ${sweepReport.dead.length} dead · ${sweepReport.transient.length} transient`
    );
  }

  if (outPath) {
    const fs = await import('node:fs/promises');
    const absOut = path.resolve(outPath);
    await fs.mkdir(path.dirname(absOut), { recursive: true });
    await fs.writeFile(
      absOut,
      JSON.stringify({ generatedAt: new Date().toISOString(), totalTracks: songs.length, offline, previewSweep: sweepReport }, null, 2) + '\n',
      'utf8'
    );
    console.log(`Wrote JSON validation report -> ${absOut}`);
  }

  if (offline.errors.length > 0 || (strict && offline.warnings.length > 0) || (sweepReport && sweepReport.dead.length > 0)) {
    process.exitCode = 1;
  }
}

async function main() {
  // Auto-load .env without overriding already-set shell environment variables
  await loadDotEnv(ROOT_DIR);

  const { command, args, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  const baseOpts = {
    catalogPath: flags.catalog ? path.resolve(flags.catalog) : DEFAULT_CATALOG_PATH,
    cacheDir: flags['cache-dir'] ? path.resolve(flags['cache-dir']) : DEFAULT_CACHE_DIR,
    preset: flags.preset || 'bg',
    presetSpec: flags.preset || 'bg',
    ytProvider: flags['yt-provider'] || 'auto',
    youtubeApiKey: flags['youtube-api-key'] || process.env.YOUTUBE_API_KEY || '',
    ytDlpBin: flags['yt-dlp-bin'] || process.env.YT_DLP_BIN || 'yt-dlp',
    concurrency: Math.max(1, Math.min(12, Number(flags.concurrency) || 4)),
    maxBackups: Math.max(1, Number(flags['keep-backups']) || DEFAULT_MAX_BACKUPS),
    dryRun: Boolean(flags['dry-run']),
    refresh: Boolean(flags.refresh),
    noFetch: Boolean(flags['no-fetch']),
    allowMissingYoutube: Boolean(flags['allow-missing-youtube']),
    skipYoutube: Boolean(flags['skip-youtube']),
    skipYears: Boolean(flags['skip-years']),
    skipNormalize: Boolean(flags['skip-normalize']),
    skipCalibrate: Boolean(flags['skip-calibrate']),
    skipValidate: Boolean(flags['skip-validate']),
    onlyPhase: typeof flags['only-phase'] === 'string' ? flags['only-phase'] : null
  };

  const wizardHandlers = {
    handleAddTrack,
    handleSearch,
    handleEdit,
    handleRemove,
    handleTriageReports,
    handleReviewUnmatched,
    handleSyncYoutube,
    handleSyncYears,
    handleNormalize,
    handleCalibrate,
    handleSyncSpotify,
    handleValidate,
    handleRollback,
    handleDoctor
  };

  if (!command) {
    await runInteractiveWizard(baseOpts, wizardHandlers);
    return;
  }

  if (command === 'doctor') {
    await handleDoctor(baseOpts);
    return;
  }

  if (command === 'backups') {
    await handleBackups(baseOpts);
    return;
  }

  if (command === 'rollback') {
    await handleRollback({ ...baseOpts, target: args[0] || flags.file || 'latest' });
    return;
  }

  if (command === 'search') {
    await handleSearch({
      ...baseOpts,
      query: args.join(' ').trim(),
      genre: typeof flags.genre === 'string' ? flags.genre.toLowerCase() : null,
      artist: typeof flags.artist === 'string' ? flags.artist : '',
      yearFrom: flags['year-from'] ?? null,
      yearTo: flags['year-to'] ?? null,
      difficulty: flags.difficulty ?? null,
      limit: flags.limit ? Number(flags.limit) : 25
    });
    return;
  }

  if (command === 'presets') {
    const builtIn = await listBuiltInPresets();
    const active = await loadPreset(baseOpts.preset);
    console.log(`Built-in presets: ${builtIn.join(', ')} (+ "generic" or any --preset <file.json>)`);
    console.log(`Active preset "${active.id}": ${active.name}`);
    console.log(`  Country: ${active.country} | Min year: ${active.minYear} | Default cap: ${active.defaultCap}`);
    console.log(`  Genres:  ${active.genres.join(', ')}`);
    console.log(`  Fixed-cutoff genres: ${active.difficultyRules.fixedCutoffGenres.join(', ') || 'none'}`);
    console.log(`  Quantiles (D1..D5):  ${active.difficultyRules.quantiles.join('% / ')}%`);
    console.log(`  Excluded artists:    ${active.excludedArtists.length} | Regional labels: ${active.regionalLabels.length}`);
    return;
  }

  const preset = await loadPreset(baseOpts.preset);
  const uninstallSigint = installSigintHandler();

  try {
    if (command === 'add-artist') {
      const name = flags.name || args[0];
      if (!name) {
        throw new Error('Missing artist name. Usage: node scripts/catalog.mjs add-artist --name "Графа" --genre pop');
      }
      const anchors = typeof flags.anchors === 'string'
        ? flags.anchors.split(/[,;]/).map((s) => s.trim()).filter(Boolean)
        : [];
      const seed = normalizeArtistSeed(
        {
          name,
          latin: flags.latin,
          genre: flags.genre,
          anchors,
          cap: flags.cap,
          minYear: flags['min-year'],
          aliases: flags.aliases,
          strictRegion: Boolean(flags['strict-region']),
          allowInstrumental: Boolean(flags['allow-instrumental']),
          deezerId: flags['deezer-id'],
          itunesId: flags['itunes-id']
        },
        { preset }
      );
      await runAddPipeline([seed], { ...baseOpts, preset });
      return;
    }

    if (command === 'add-track') {
      await handleAddTrack({
        ...baseOpts,
        preset,
        url: flags.url || (args[0] && /^https?:\/\//i.test(args[0]) ? args[0] : ''),
        deezerId: flags['deezer-id'] || null,
        itunesId: flags['itunes-id'] || null,
        artist: flags.artist || flags.name || '',
        title: flags.title || '',
        genre: flags.genre,
        year: flags.year ?? null,
        youtube: flags.youtube || null,
        yes: Boolean(flags.yes)
      });
      return;
    }

    if (command === 'import') {
      const filePath = args[0] || flags.file;
      if (!filePath) {
        throw new Error('Missing seed file path. Usage: node scripts/catalog.mjs import artists.json [--genre pop]');
      }
      const seeds = await loadArtistSeedsFile(filePath, {
        defaultGenre: flags.genre || null,
        preset
      });
      console.log(`Loaded ${seeds.length} artist seed(s) from ${filePath}.`);
      await runAddPipeline(seeds, { ...baseOpts, preset });
      return;
    }

    if (command === 'edit') {
      const id = flags.id || args[0];
      if (!id) {
        throw new Error('Missing track ID. Usage: node scripts/catalog.mjs edit <trackId> [--title ...] [--year ...] [--youtube ...]');
      }
      const patch = {};
      if (flags.title !== undefined) patch.title = flags.title;
      if (flags['title-latin'] !== undefined) patch.titleLatin = flags['title-latin'];
      if (flags.artist !== undefined) patch.artist = flags.artist;
      if (flags['artist-latin'] !== undefined) patch.artistLatin = flags['artist-latin'];
      if (flags.album !== undefined) patch.album = flags.album;
      if (flags.genre !== undefined) patch.genre = flags.genre;
      if (flags.year !== undefined) patch.year = flags.year;
      if (flags.youtube !== undefined) patch.youtube = flags.youtube;
      if (flags.views !== undefined) patch.youtubeViews = flags.views;
      await handleEdit({ ...baseOpts, preset, id, patch });
      return;
    }

    if (command === 'remove') {
      const rawId = flags.id || args[0] || null;
      await handleRemove({
        ...baseOpts,
        preset,
        id: rawId ? String(rawId).split(',').map((x) => x.trim()).filter(Boolean) : null,
        artist: typeof flags.artist === 'string' ? flags.artist : null,
        excludeArtist: Boolean(flags.exclude)
      });
      return;
    }

    if (command === 'triage-reports') {
      uninstallSigint(); // triageReportsSession installs its own commit-aware SIGINT handler
      await handleTriageReports({
        ...baseOpts,
        preset,
        reportsPath: flags.reports || flags.file || args[0] ? path.resolve(flags.reports || flags.file || args[0]) : undefined,
        processedPath: flags.processed ? path.resolve(flags.processed) : null
      });
      return;
    }

    if (command === 'review-unmatched') {
      uninstallSigint(); // reviewUnmatchedSession installs its own commit-aware SIGINT handler
      await handleReviewUnmatched({
        ...baseOpts,
        preset,
        unmatchedPath: flags.unmatched || flags.file || args[0] ? path.resolve(flags.unmatched || flags.file || args[0]) : null
      });
      return;
    }

    if (command === 'sync-youtube') {
      await handleSyncYoutube({
        ...baseOpts,
        preset,
        all: Boolean(flags.all),
        genre: typeof flags.genre === 'string' ? flags.genre.toLowerCase() : null
      });
      return;
    }

    if (command === 'sync-years') {
      await handleSyncYears({
        ...baseOpts,
        preset,
        genre: typeof flags.genre === 'string' ? flags.genre.toLowerCase() : null,
        offline: Boolean(flags.offline)
      });
      return;
    }

    if (command === 'normalize') {
      await handleNormalize({
        ...baseOpts,
        preset,
        genre: typeof flags.genre === 'string' ? flags.genre.toLowerCase() : null
      });
      return;
    }

    if (command === 'calibrate') {
      await handleCalibrate({
        ...baseOpts,
        preset,
        genre: typeof flags.genre === 'string' ? flags.genre.toLowerCase() : null
      });
      return;
    }

    if (command === 'sync-spotify') {
      await handleSyncSpotify({
        ...baseOpts,
        preset,
        genre: typeof flags.genre === 'string' ? flags.genre.toLowerCase() : null,
        blendDifficulty: Boolean(flags['blend-difficulty'])
      });
      return;
    }

    if (command === 'validate') {
      await handleValidate({
        ...baseOpts,
        preset,
        strict: Boolean(flags.strict),
        checkPreviews: Boolean(flags['check-previews']),
        dailyNext: flags['daily-next'],
        genre: typeof flags.genre === 'string' ? flags.genre.toLowerCase() : null,
        limit: flags.limit,
        delayMs: flags['delay-ms'],
        resume: Boolean(flags.resume),
        checkpoint: flags.checkpoint,
        outPath: flags.out,
        maxPrint: flags['max-print'] ? Number(flags['max-print']) : 20
      });
      return;
    }

    throw new Error(`Unknown command "${command}". Run \`node scripts/catalog.mjs --help\` to see available commands.`);
  } finally {
    uninstallSigint();
  }
}

const isDirectRun = Boolean(
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`\n[catalog error] ${err?.message || err}`);
    process.exit(1);
  });
}
