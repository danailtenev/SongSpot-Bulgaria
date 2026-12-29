/**
 * Grouped, looping interactive wizard for the Songspot AIO Catalog Toolkit (`npm run catalog`).
 */
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { loadPreset, ROOT_DIR } from './config.mjs';
import { listCatalogBackups } from './http.mjs';
import { runAddPipeline } from './pipeline.mjs';
import { isYtDlpAvailable } from './providers/youtube.mjs';
import { loadArtistSeedsFile, normalizeArtistSeed } from './seeds.mjs';

export function buildInteractiveCandidatePicker(rl) {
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

export function buildInteractiveTrackPicker(rl) {
  return async function pickTrack(candidates) {
    console.log('\nTop playable matches:');
    candidates.forEach((c, idx) => {
      const yr = c.year ? ` (${c.year})` : '';
      const alb = c.album ? ` · ${c.album}` : '';
      console.log(`  ${idx + 1}) [${c.source}] ${c.apiArtist} — ${c.title}${yr}${alb}`);
    });
    console.log('  0) Cancel');
    const ans = (await rl.question(`Pick track [1-${candidates.length}, or 0 to cancel] (default 1): `)).trim();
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

function printGroupedMenu(preset, baseOpts) {
  console.log('\n=================================================');
  console.log('         Songspot AIO Catalog Toolkit');
  console.log('=================================================');
  console.log(`Preset:  ${preset.id} (${preset.name})`);
  console.log(`Catalog: ${path.relative(ROOT_DIR, baseOpts.catalogPath) || baseOpts.catalogPath}`);
  console.log(`Cache:   ${path.relative(ROOT_DIR, baseOpts.cacheDir) || baseOpts.cacheDir}\n`);

  console.log('  ADD');
  console.log('    1) Add a single artist (end-to-end)');
  console.log('    2) Add a single track (Deezer/Apple URL or search)');
  console.log('    3) Import an artist list (JSON / CSV / TXT)\n');

  console.log('  CURATE & TRIAGE');
  console.log('    4) Search / inspect catalog tracks');
  console.log('    5) Edit a track (title, artist, genre, year, YouTube)');
  console.log('    6) Remove a track or artist');
  console.log('    7) Triage user reports (data/reports.jsonl)');
  console.log('    8) Rescue quarantined tracks (unmatched.json)\n');

  console.log('  MAINTENANCE');
  console.log('    9) Sync YouTube IDs & views');
  console.log('   10) Sync original release years & eras');
  console.log('   11) Normalize Cyrillic titles (Latin -> Cyrillic)');
  console.log('   12) Calibrate per-genre difficulty tiers (1..5)');
  console.log('   13) Sync Spotify popularity (optional)\n');

  console.log('  SAFETY & DIAGNOSTICS');
  console.log('   14) Validate catalog (& optional dead-preview sweep)');
  console.log('   15) List backups / rollback catalog');
  console.log('   16) Run doctor (environment & catalog health check)');
  console.log('    0) Exit\n');
}

export async function runInteractiveWizard(baseOpts, handlers) {
  const rl = readline.createInterface({ input, output });
  const ask = (q) => rl.question(q);
  const pickCandidate = buildInteractiveCandidatePicker(rl);
  const pickTrack = buildInteractiveTrackPicker(rl);

  try {
    const preset = await loadPreset(baseOpts.preset);

    while (true) {
      printGroupedMenu(preset, baseOpts);
      let pick = '';
      try {
        pick = (await ask('Select option [0-16]: ')).trim();
      } catch {
        break;
      }

      if (!pick || pick === '0' || pick.toLowerCase() === 'q' || pick.toLowerCase() === 'exit') {
        console.log('Bye!');
        return;
      }

      try {
        if (pick === '1') {
          const name = (await ask('\nArtist display name (e.g. Графа or DARA): ')).trim();
          if (!name) throw new Error('Artist name is required.');
          const genre = (await ask(`Genre [${preset.genres.join(', ')}]: `)).trim().toLowerCase();
          const latin = (await ask('Latin name (leave blank for auto-transliteration): ')).trim();
          const anchorsRaw = (await ask('Anchor song titles, comma-separated (optional): ')).trim();
          const capRaw = (await ask(`Max tracks cap (default ${preset.defaultCap}): `)).trim();
          const strictRaw = (await ask('Enable strict regional homonym filter? [y/N]: ')).trim().toLowerCase();
          const dryRaw = (await ask('Run as dry-run preview first? [Y/n]: ')).trim().toLowerCase();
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
        } else if (pick === '2') {
          const urlOrBlank = (await ask('\nDeezer/Apple Music track URL or ID (leave blank to search by artist + title): ')).trim();
          let artist = '';
          let title = '';
          if (!urlOrBlank) {
            artist = (await ask('Artist name: ')).trim();
            title = (await ask('Track title: ')).trim();
          }
          const genre = (await ask(`Genre [${preset.genres.join(', ')}]: `)).trim().toLowerCase();
          const youtube = (await ask('Optional YouTube URL or 11-char ID (leave blank to auto-match): ')).trim();
          const yearRaw = (await ask('Optional release year override (leave blank for auto): ')).trim();
          const dryRaw = (await ask('Run as dry-run preview first? [Y/n]: ')).trim().toLowerCase();
          const ytCfg = await promptYoutubeProvider(rl, baseOpts);

          await handlers.handleAddTrack({
            ...baseOpts,
            ...ytCfg,
            preset,
            url: urlOrBlank,
            artist,
            title,
            genre,
            youtube: youtube || null,
            year: yearRaw || null,
            dryRun: dryRaw !== 'n' && dryRaw !== 'no',
            pickTrack
          });
        } else if (pick === '3') {
          console.log('\nSupported formats: .json, .csv, .txt (see scripts/catalog/examples/)');
          const filePath = (await ask('Path to artist list file: ')).trim();
          if (!filePath) throw new Error('File path is required.');
          const defaultGenre = (await ask(`Default genre if omitted [${preset.genres.join(', ')}] (optional): `)).trim().toLowerCase() || null;
          const dryRaw = (await ask('Run as dry-run preview first? [Y/n]: ')).trim().toLowerCase();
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
        } else if (pick === '4') {
          const query = (await ask('\nSearch query (title, artist, album, ID, or YouTube ID — blank for all): ')).trim();
          const genre = (await ask(`Filter by genre [${preset.genres.join(', ')}] (optional): `)).trim().toLowerCase() || null;
          const limitRaw = (await ask('Max results (default 20): ')).trim();
          await handlers.handleSearch({
            ...baseOpts,
            query,
            genre,
            limit: Number(limitRaw) || 20
          });
        } else if (pick === '5') {
          const id = (await ask('\nTrack ID or YouTube ID to edit (use option 4 to search): ')).trim();
          if (!id) throw new Error('Track ID is required.');
          const title = (await ask('New title (blank to keep): ')).trim();
          const artist = (await ask('New artist (blank to keep): ')).trim();
          const genre = (await ask(`New genre [${preset.genres.join(', ')}] (blank to keep): `)).trim().toLowerCase();
          const year = (await ask('New release year (blank to keep): ')).trim();
          const youtube = (await ask('New YouTube URL or 11-char ID (blank to keep): ')).trim();
          const views = (await ask('New YouTube view count (blank to keep / auto-hydrate): ')).trim();
          const dryRaw = (await ask('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
          await handlers.handleEdit({
            ...baseOpts,
            preset,
            id,
            patch: {
              ...(title ? { title } : {}),
              ...(artist ? { artist } : {}),
              ...(genre ? { genre } : {}),
              ...(year ? { year } : {}),
              ...(youtube ? { youtube } : {}),
              ...(views ? { youtubeViews: views } : {})
            },
            dryRun: dryRaw === 'y' || dryRaw === 'yes'
          });
        } else if (pick === '6') {
          const mode = (await ask('\nRemove by [1] Track ID or [2] Artist name (default 1): ')).trim();
          let id = null;
          let artist = null;
          let excludeArtist = false;
          if (mode === '2') {
            artist = (await ask('Artist name to remove from catalog: ')).trim();
            const exRaw = (await ask('Also add artist to excludedArtists in active preset? [y/N]: ')).trim().toLowerCase();
            excludeArtist = exRaw === 'y' || exRaw === 'yes';
          } else {
            id = (await ask('Track ID (or comma-separated IDs): ')).trim();
          }
          const dryRaw = (await ask('Run as dry-run preview first? [Y/n]: ')).trim().toLowerCase();
          await handlers.handleRemove({
            ...baseOpts,
            preset,
            id: id ? id.split(',').map((x) => x.trim()).filter(Boolean) : null,
            artist,
            excludeArtist,
            dryRun: dryRaw !== 'n' && dryRaw !== 'no'
          });
        } else if (pick === '7') {
          const fileRaw = (await ask('\nReports JSONL path (default data/reports.jsonl): ')).trim();
          const dryRaw = (await ask('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
          await handlers.handleTriageReports({
            ...baseOpts,
            preset,
            reportsPath: fileRaw ? path.resolve(fileRaw) : undefined,
            dryRun: dryRaw === 'y' || dryRaw === 'yes',
            ask
          });
        } else if (pick === '8') {
          const dryRaw = (await ask('\nRun as dry-run preview? [y/N]: ')).trim().toLowerCase();
          await handlers.handleReviewUnmatched({
            ...baseOpts,
            preset,
            dryRun: dryRaw === 'y' || dryRaw === 'yes',
            ask
          });
        } else if (pick === '9') {
          const scope = (await ask('\nSync only missing YouTube ID/views [1] or refresh ALL [2] (default 1): ')).trim();
          const genre = (await ask(`Restrict to one genre [${preset.genres.join(', ')}] (optional): `)).trim().toLowerCase() || null;
          const dryRaw = (await ask('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
          const ytCfg = await promptYoutubeProvider(rl, baseOpts);
          await handlers.handleSyncYoutube({
            ...baseOpts,
            ...ytCfg,
            preset,
            all: scope === '2',
            genre,
            dryRun: dryRaw === 'y' || dryRaw === 'yes'
          });
        } else if (pick === '10') {
          const genre = (await ask(`\nRestrict to one genre [${preset.genres.join(', ')}] (optional): `)).trim().toLowerCase() || null;
          const offlineRaw = (await ask('Offline cache-only mode? [y/N]: ')).trim().toLowerCase();
          const dryRaw = (await ask('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
          await handlers.handleSyncYears({
            ...baseOpts,
            preset,
            genre,
            offline: offlineRaw === 'y' || offlineRaw === 'yes',
            dryRun: dryRaw === 'y' || dryRaw === 'yes'
          });
        } else if (pick === '11') {
          const genre = (await ask(`\nRestrict to one genre [${preset.genres.join(', ')}] (optional): `)).trim().toLowerCase() || null;
          const dryRaw = (await ask('Run as dry-run preview? [Y/n]: ')).trim().toLowerCase();
          await handlers.handleNormalize({
            ...baseOpts,
            preset,
            genre,
            dryRun: dryRaw !== 'n' && dryRaw !== 'no'
          });
        } else if (pick === '12') {
          const genre = (await ask(`\nRestrict to one genre [${preset.genres.join(', ')}] (optional): `)).trim().toLowerCase() || null;
          const dryRaw = (await ask('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
          await handlers.handleCalibrate({
            ...baseOpts,
            preset,
            genre,
            dryRun: dryRaw === 'y' || dryRaw === 'yes'
          });
        } else if (pick === '13') {
          const genre = (await ask(`\nRestrict to one genre [${preset.genres.join(', ')}] (optional): `)).trim().toLowerCase() || null;
          const blendRaw = (await ask('Also blend Spotify popularity into non-fixed genre difficulties? [y/N]: ')).trim().toLowerCase();
          const dryRaw = (await ask('Run as dry-run preview? [y/N]: ')).trim().toLowerCase();
          await handlers.handleSyncSpotify({
            ...baseOpts,
            preset,
            genre,
            blendDifficulty: blendRaw === 'y' || blendRaw === 'yes',
            dryRun: dryRaw === 'y' || dryRaw === 'yes'
          });
        } else if (pick === '14') {
          const sweepRaw = (await ask('\nAlso run online Deezer/iTunes dead-preview sweep? [y/N]: ')).trim().toLowerCase();
          const strictRaw = (await ask('Strict mode (treat warnings as errors)? [y/N]: ')).trim().toLowerCase();
          let dailyNext = 0;
          if (sweepRaw === 'y' || sweepRaw === 'yes') {
            const dRaw = (await ask('Sweep only upcoming N Daily days (0 = entire catalog, e.g. 14): ')).trim();
            dailyNext = Number(dRaw) || 0;
          }
          await handlers.handleValidate({
            ...baseOpts,
            preset,
            strict: strictRaw === 'y' || strictRaw === 'yes',
            checkPreviews: sweepRaw === 'y' || sweepRaw === 'yes',
            dailyNext
          });
        } else if (pick === '15') {
          const backups = await listCatalogBackups(baseOpts.catalogPath, baseOpts.cacheDir, { includeTrackCount: true });
          if (backups.length === 0) {
            console.log('\nNo backups found yet.');
          } else {
            console.log(`\nAvailable backups (${backups.length}, newest first):`);
            backups.slice(0, 15).forEach((b, idx) => {
              const kb = (b.sizeBytes / 1024).toFixed(0);
              console.log(`  ${idx + 1}) ${b.name} (${b.trackCount ?? '?'} tracks · ${kb} KB)`);
            });
            const sel = (await ask('\nEnter backup # to restore (or press Enter to return): ')).trim();
            if (sel) {
              const idx = Number(sel) - 1;
              if (Number.isInteger(idx) && idx >= 0 && idx < backups.length) {
                const confirm = (await ask(`Restore "${backups[idx].name}"? Current catalog will be backed up first [y/N]: `)).trim().toLowerCase();
                if (confirm === 'y' || confirm === 'yes') {
                  await handlers.handleRollback({
                    ...baseOpts,
                    target: backups[idx].name
                  });
                }
              }
            }
          }
        } else if (pick === '16') {
          await handlers.handleDoctor(baseOpts);
        } else {
          console.log(`Unknown option "${pick}".`);
        }
      } catch (err) {
        console.error(`\n[catalog error] ${err?.message || err}`);
      }

      try {
        await ask('\nPress Enter to return to the menu...');
      } catch {
        break;
      }
    }
  } finally {
    rl.close();
  }
}
