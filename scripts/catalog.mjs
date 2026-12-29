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
  ROOT_DIR
} from './catalog/config.mjs';
import { backupCatalog, readCatalog, writeCatalogAtomic } from './catalog/http.mjs';
import {
  calibrateDifficulties,
  enrichYoutubeForTracks,
  normalizeCyrillicForTracks,
  runAddPipeline,
  syncReleaseYearsForTracks
} from './catalog/pipeline.mjs';
import { syncSpotifyPopularity } from './catalog/providers/spotify.mjs';
import { createYoutubeClient, isYtDlpAvailable } from './catalog/providers/youtube.mjs';
import { loadArtistSeedsFile, normalizeArtistSeed } from './catalog/seeds.mjs';
import { printIssueGroup, runPreviewSweep, validateCatalogOffline } from './validate_catalog.mjs';

function printHelp() {
  console.log(`
Songspot AIO Catalog Toolkit — Add artists, import lists, enrich metadata & validate catalogs.

Usage:
  node scripts/catalog.mjs                         Launch interactive wizard menu
  node scripts/catalog.mjs <command> [options]     Run a specific subcommand

Commands:
  add-artist      Add a single artist end-to-end (resolve -> fetch -> yt -> years -> normalize -> merge -> calibrate -> validate)
  import <file>   Import a list of artists from JSON, CSV, or TXT end-to-end
  sync-youtube    Match missing YouTube IDs/views (or --all to refresh) on existing catalog
  sync-years      Reconcile true original release years & eras (YouTube + Apple Music + Deezer)
  normalize       Restore Bulgarian Cyrillic titles on Latin-spelled tracks (keeps titleLatin)
  calibrate       Recalibrate per-genre difficulty tiers (1..5) and era sync
  sync-spotify    Optional Spotify Web API popularity sync (requires SPOTIFY_CLIENT_ID/SECRET)
  validate        Run catalog invariant checks (& optional --check-previews dead-link sweep)
  presets         List available regional presets

Single-Artist Options (add-artist):
  --name <name>             Artist display name (required), e.g. "Графа"
  --genre <genre>           Target genre (required), e.g. pop, rap, trap, popfolk, rock, estrada, alt, folk
  --latin <name>            Latin display name (defaults to auto-transliterated name)
  --anchors <list>          Comma/semicolon-separated anchor song titles (optional; prevents homonyms)
  --cap <N>                 Max tracks to keep for this artist (default: preset defaultCap)
  --min-year <YYYY>         Earliest plausible career debut year
  --aliases <text>          Extra search aliases (space-separated)
  --strict-region           Require regional label/script/co-artist validation
  --allow-instrumental      Allow instrumental tracks (useful for folk/orchestral artists)
  --deezer-id <ID>          Explicit Deezer artist ID (skips resolution)
  --itunes-id <ID>          Explicit Apple Music artist ID (skips resolution)

YouTube Provider Options:
  --yt-provider <mode>      auto (default) | yt-dlp | youtube-api
  --youtube-api-key <key>   Google Cloud YouTube Data API v3 key (or env YOUTUBE_API_KEY)
  --yt-dlp-bin <path>       Custom yt-dlp binary path (or env YT_DLP_BIN)

Global & Pipeline Options:
  --catalog <path>          Path to songs.json (default: data/songs.json; created if missing)
  --preset <name|path>      Regional preset name or JSON file (default: bg; use "generic" for neutral)
  --cache-dir <dir>         Cache & backup directory (default: .cache/catalog or SONGSPOT_CACHE_DIR)
  --concurrency <N>         Parallel workers (default: 4)
  --dry-run                 Preview changes without modifying catalog file
  --refresh                 Ignore cached resolution / YouTube lookup entries
  --allow-missing-youtube   Merge tracks even without a verified unique YouTube ID
  --skip-youtube            Skip YouTube enrichment phase
  --skip-years              Skip release year reconciliation phase
  --skip-normalize          Skip Cyrillic title normalization phase
  --skip-calibrate          Skip difficulty calibration phase
  --skip-validate           Skip post-merge invariant validation
  --only-phase <phase>      Stop after one phase: resolve | fetch | youtube
  --offline                 Do not make network calls during sync-years (cache-only)
  --all                     With sync-youtube: re-fetch all tracks instead of only missing ones
  --blend-difficulty        With sync-spotify: also re-tier non-fixed genres with 60/40 YT+Spotify blend
  --strict                  With validate: treat warnings as errors
  --check-previews          With validate: run online Deezer/iTunes dead-preview sweep
  --daily-next <N>          With validate --check-previews: sweep next N Sofia Daily packs
  --resume                  With validate --check-previews: resume from checkpoint
  --out <path>              With validate: write JSON report to path
  --help, -h                Show this help

Examples:
  npm run catalog
  node scripts/catalog.mjs add-artist --name "Графа" --latin "Grafa" --genre pop --anchors "Ако има рай,Невидим" --dry-run
  node scripts/catalog.mjs import scripts/catalog/examples/artists.example.json --yt-provider yt-dlp
  YOUTUBE_API_KEY=... node scripts/catalog.mjs import my-artists.csv --yt-provider youtube-api
  node scripts/catalog.mjs sync-youtube --only-missing --yt-provider auto
  node scripts/catalog.mjs validate --strict
`.trim());
}

const VALUE_FLAGS = new Set([
  'name', 'genre', 'latin', 'anchors', 'cap', 'min-year', 'aliases',
  'deezer-id', 'itunes-id', 'yt-provider', 'youtube-api-key', 'yt-dlp-bin',
  'catalog', 'preset', 'cache-dir', 'concurrency', 'only-phase',
  'daily-next', 'limit', 'delay-ms', 'checkpoint', 'out', 'max-print', 'file'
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

function buildInteractiveCandidatePicker(rl) {
  return async function pickCandidate(providerLabel, seed, candidates) {
    console.log(`\nMultiple/unanchored ${providerLabel} matches for "${seed.display}" (${seed.genre}):`);
    candidates.forEach((c, idx) => {
      const sampleStr = (c.samples || []).slice(0, 3).join(', ');
      console.log(`  ${idx + 1}) [${c.id}] ${c.name}${sampleStr ? ` — e.g. ${sampleStr}` : ''}`);
    });
    console.log('  0) Skip / none of these');
    const ans = (await rl.question(`Pick match [1-${candidates.length}, or 0 to skip] (default 1): `)).trim();
    if (ans === '0') return null;
    const idx = ans === '' ? 0 : Number(ans) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length) {
      return candidates[idx];
    }
    return candidates[0];
  };
}

async function promptYoutubeProvider(rl, defaults) {
  const hasKey = Boolean(defaults.youtubeApiKey);
  const hasYtDlp = await isYtDlpAvailable(defaults.ytDlpBin);
  console.log('\nChoose YouTube scraper backend:');
  console.log(`  1) Auto (recommended) — ${hasKey ? 'Google Cloud API -> yt-dlp fallback' : (hasYtDlp ? 'yt-dlp' : 'configure below')}`);
  console.log(`  2) yt-dlp CLI binary ${hasYtDlp ? '(installed)' : '(NOT found in PATH)'}`);
  console.log(`  3) Google Cloud YouTube Data API v3 ${hasKey ? '(YOUTUBE_API_KEY detected)' : '(will prompt for key)'}`);
  const choice = (await rl.question('Select [1-3] (default 1): ')).trim();

  if (choice === '2') {
    return { ytProvider: 'yt-dlp', youtubeApiKey: defaults.youtubeApiKey };
  }
  if (choice === '3') {
    let key = defaults.youtubeApiKey;
    if (!key) {
      key = (await rl.question('Enter Google Cloud YouTube Data API v3 key: ')).trim();
    }
    return { ytProvider: 'youtube-api', youtubeApiKey: key };
  }
  if (!hasKey && !hasYtDlp) {
    const key = (await rl.question('yt-dlp not found. Enter YOUTUBE_API_KEY (or leave blank to cancel): ')).trim();
    if (key) return { ytProvider: 'youtube-api', youtubeApiKey: key };
  }
  return { ytProvider: 'auto', youtubeApiKey: defaults.youtubeApiKey };
}

async function runInteractiveWizard(baseOpts) {
  const rl = readline.createInterface({ input, output });
  try {
    const preset = await loadPreset(baseOpts.preset);
    console.log('\n=================================================');
    console.log('       Songspot AIO Catalog Toolkit');
    console.log('=================================================');
    console.log(`Preset:  ${preset.id} (${preset.name})`);
    console.log(`Catalog: ${path.relative(ROOT_DIR, baseOpts.catalogPath) || baseOpts.catalogPath}`);
    console.log(`Cache:   ${path.relative(ROOT_DIR, baseOpts.cacheDir) || baseOpts.cacheDir}\n`);

    console.log('What would you like to do?');
    console.log('  1) Add a single artist (end-to-end)');
    console.log('  2) Import an artist list (JSON / CSV / TXT)');
    console.log('  3) Sync YouTube IDs & views on existing catalog');
    console.log('  4) Sync original release years & eras');
    console.log('  5) Normalize Cyrillic titles (Latin -> Cyrillic)');
    console.log('  6) Calibrate per-genre difficulty tiers (1..5)');
    console.log('  7) Sync Spotify popularity (optional, requires Spotify API creds)');
    console.log('  8) Validate catalog (& optional dead-preview sweep)');
    console.log('  0) Exit\n');

    const pick = (await rl.question('Select option [0-8]: ')).trim();
    if (!pick || pick === '0') {
      console.log('Bye!');
      return;
    }

    const pickCandidate = buildInteractiveCandidatePicker(rl);

    if (pick === '1') {
      const name = (await rl.question('\nArtist display name (e.g. Графа or DARA): ')).trim();
      if (!name) throw new Error('Artist name is required.');
      const genre = (await rl.question(`Genre [${preset.genres.join(', ')}]: `)).trim().toLowerCase();
      const latin = (await rl.question('Latin name (leave blank for auto-transliteration): ')).trim();
      const anchorsRaw = (await rl.question('Anchor song titles, comma-separated (optional — leave blank for interactive picker): ')).trim();
      const capRaw = (await rl.question(`Max tracks cap (default ${preset.defaultCap}): `)).trim();
      const strictRaw = (await rl.question('Enable strict regional homonym filter? [y/N]: ')).trim().toLowerCase();
      const dryRaw = (await rl.question('Run as dry-run preview first? [Y/n]: ')).trim().toLowerCase();
      const ytCfg = await promptYoutubeProvider(rl, baseOpts);

      const seed = normalizeArtistSeed(
        {
          name,
          latin: latin || undefined,
          genre,
          anchors: anchorsRaw ? anchorsRaw.split(/[,;]/).map((s) => s.trim()).filter(Boolean) : [],
          cap: capRaw ? Number(capRaw) : undefined,
          strictRegion: strictRaw === 'y' || strictRaw === 'yes'
        },
        { preset }
      );

      await runAddPipeline([seed], {
        ...baseOpts,
        ...ytCfg,
        preset,
        dryRun: dryRaw !== 'n' && dryRaw !== 'no',
        pickCandidate
      });
      return;
    }

    if (pick === '2') {
      console.log('\nSupported formats: .json, .csv, .txt (see scripts/catalog/examples/)');
      const filePath = (await rl.question('Path to artist list file: ')).trim();
      if (!filePath) throw new Error('File path is required.');
      const defaultGenre = (await rl.question(`Default genre if omitted in file [${preset.genres.join(', ')}] (optional): `)).trim().toLowerCase() || null;
      const dryRaw = (await rl.question('Run as dry-run preview first? [Y/n]: ')).trim().toLowerCase();
      const ytCfg = await promptYoutubeProvider(rl, baseOpts);

      const seeds = await loadArtistSeedsFile(filePath, { defaultGenre, preset });
      console.log(`\nLoaded ${seeds.length} artist seed(s) from ${filePath}.`);
      await runAddPipeline(seeds, {
        ...baseOpts,
        ...ytCfg,
        preset,
        dryRun: dryRaw !== 'n' && dryRaw !== 'no',
        pickCandidate
      });
      return;
    }

    if (pick === '3') {
      const scope = (await rl.question('\nSync only tracks missing YouTube ID/views [1] or refresh ALL [2] (default 1): ')).trim();
      const genre = (await rl.question(`Restrict to one genre [${preset.genres.join(', ')}] (leave blank for all): `)).trim().toLowerCase() || null;
      const dryRaw = (await rl.question('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
      const ytCfg = await promptYoutubeProvider(rl, baseOpts);

      await handleSyncYoutube({
        ...baseOpts,
        ...ytCfg,
        preset,
        all: scope === '2',
        genre,
        dryRun: dryRaw === 'y' || dryRaw === 'yes'
      });
      return;
    }

    if (pick === '4') {
      const genre = (await rl.question(`\nRestrict to one genre [${preset.genres.join(', ')}] (leave blank for all): `)).trim().toLowerCase() || null;
      const offlineRaw = (await rl.question('Offline cache-only mode? [y/N]: ')).trim().toLowerCase();
      const dryRaw = (await rl.question('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
      await handleSyncYears({
        ...baseOpts,
        preset,
        genre,
        offline: offlineRaw === 'y' || offlineRaw === 'yes',
        dryRun: dryRaw === 'y' || dryRaw === 'yes'
      });
      return;
    }

    if (pick === '5') {
      const genre = (await rl.question(`\nRestrict to one genre [${preset.genres.join(', ')}] (leave blank for all): `)).trim().toLowerCase() || null;
      const dryRaw = (await rl.question('Run as dry-run preview? [Y/n]: ')).trim().toLowerCase();
      await handleNormalize({
        ...baseOpts,
        preset,
        genre,
        dryRun: dryRaw !== 'n' && dryRaw !== 'no'
      });
      return;
    }

    if (pick === '6') {
      const genre = (await rl.question(`\nRestrict to one genre [${preset.genres.join(', ')}] (leave blank for all): `)).trim().toLowerCase() || null;
      const dryRaw = (await rl.question('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
      await handleCalibrate({
        ...baseOpts,
        preset,
        genre,
        dryRun: dryRaw === 'y' || dryRaw === 'yes'
      });
      return;
    }

    if (pick === '7') {
      const genre = (await rl.question(`\nRestrict to one genre [${preset.genres.join(', ')}] (leave blank for all): `)).trim().toLowerCase() || null;
      const blendRaw = (await rl.question('Also blend Spotify popularity into non-fixed genre difficulties? [y/N]: ')).trim().toLowerCase();
      const dryRaw = (await rl.question('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
      await handleSyncSpotify({
        ...baseOpts,
        preset,
        genre,
        blendDifficulty: blendRaw === 'y' || blendRaw === 'yes',
        dryRun: dryRaw === 'y' || dryRaw === 'yes'
      });
      return;
    }

    if (pick === '8') {
      const sweepRaw = (await rl.question('\nAlso run online Deezer/iTunes dead-preview sweep? [y/N]: ')).trim().toLowerCase();
      const strictRaw = (await rl.question('Strict mode (treat warnings as errors)? [y/N]: ')).trim().toLowerCase();
      let dailyNext = 0;
      if (sweepRaw === 'y' || sweepRaw === 'yes') {
        const dRaw = (await rl.question('Sweep only upcoming N Daily days (0 = entire catalog, e.g. 14): ')).trim();
        dailyNext = Number(dRaw) || 0;
      }
      await handleValidate({
        ...baseOpts,
        preset,
        strict: strictRaw === 'y' || strictRaw === 'yes',
        checkPreviews: sweepRaw === 'y' || sweepRaw === 'yes',
        dailyNext
      });
      return;
    }

    console.log(`Unknown option "${pick}".`);
  } finally {
    rl.close();
  }
}

async function handleSyncYoutube({ catalogPath, cacheDir, preset, ytProvider, youtubeApiKey, ytDlpBin, concurrency, all, genre, refresh, dryRun, skipCalibrate }) {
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

  // Strip internal transient fields
  for (const s of songs) {
    for (const k of Object.keys(s)) {
      if (k.startsWith('_')) delete s[k];
    }
  }

  if (dryRun) {
    console.log(`[DRY RUN] Matched ${res.matched}/${res.total} target tracks. No changes written.`);
    return;
  }

  const backupPath = await backupCatalog(catalogPath, cacheDir);
  if (backupPath) console.log(`Backup saved -> ${backupPath}`);
  await writeCatalogAtomic(catalogPath, songs);
  console.log(`✅ YouTube sync saved (${res.matched}/${res.total} matched) -> ${catalogPath}`);
}

async function handleSyncYears({ catalogPath, cacheDir, preset, genre, offline, dryRun }) {
  const songs = await readCatalog(catalogPath);
  const targets = genre ? songs.filter((s) => s.genre === genre) : songs;
  const { updated } = await syncReleaseYearsForTracks(targets, { cacheDir, preset, offline });

  if (dryRun) {
    console.log(`[DRY RUN] Would update release years on ${updated}/${targets.length} track(s). No changes written.`);
    return;
  }
  if (updated > 0) {
    const backupPath = await backupCatalog(catalogPath, cacheDir);
    if (backupPath) console.log(`Backup saved -> ${backupPath}`);
    await writeCatalogAtomic(catalogPath, songs);
    console.log(`✅ Updated ${updated} release year(s) -> ${catalogPath}`);
  } else {
    console.log('No release year changes needed.');
  }
}

async function handleNormalize({ catalogPath, cacheDir, preset, genre, dryRun }) {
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
    const backupPath = await backupCatalog(catalogPath, cacheDir);
    if (backupPath) console.log(`Backup saved -> ${backupPath}`);
    await writeCatalogAtomic(catalogPath, songs);
    console.log(`✅ Applied ${converted} Cyrillic title conversion(s) -> ${catalogPath}`);
  }
}

async function handleCalibrate({ catalogPath, cacheDir, preset, genre, dryRun }) {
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
  const backupPath = await backupCatalog(catalogPath, cacheDir);
  if (backupPath) console.log(`Backup saved -> ${backupPath}`);
  await writeCatalogAtomic(catalogPath, songs);
  console.log(`✅ Calibrated catalog saved -> ${catalogPath}`);
}

async function handleSyncSpotify({ catalogPath, cacheDir, preset, genre, blendDifficulty, dryRun }) {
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
  const backupPath = await backupCatalog(catalogPath, cacheDir);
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
  const { command, args, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  const baseOpts = {
    catalogPath: flags.catalog ? path.resolve(flags.catalog) : DEFAULT_CATALOG_PATH,
    cacheDir: flags['cache-dir'] ? path.resolve(flags['cache-dir']) : DEFAULT_CACHE_DIR,
    preset: flags.preset || 'bg',
    ytProvider: flags['yt-provider'] || 'auto',
    youtubeApiKey: flags['youtube-api-key'] || process.env.YOUTUBE_API_KEY || '',
    ytDlpBin: flags['yt-dlp-bin'] || process.env.YT_DLP_BIN || 'yt-dlp',
    concurrency: Math.max(1, Math.min(12, Number(flags.concurrency) || 4)),
    dryRun: Boolean(flags['dry-run']),
    refresh: Boolean(flags.refresh),
    allowMissingYoutube: Boolean(flags['allow-missing-youtube']),
    skipYoutube: Boolean(flags['skip-youtube']),
    skipYears: Boolean(flags['skip-years']),
    skipNormalize: Boolean(flags['skip-normalize']),
    skipCalibrate: Boolean(flags['skip-calibrate']),
    skipValidate: Boolean(flags['skip-validate']),
    onlyPhase: typeof flags['only-phase'] === 'string' ? flags['only-phase'] : null
  };

  // No subcommand -> launch interactive menu wizard
  if (!command) {
    await runInteractiveWizard(baseOpts);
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
