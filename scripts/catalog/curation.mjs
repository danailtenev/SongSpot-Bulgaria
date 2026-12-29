/**
 * Day-to-day curation, single-track add, report triage, quarantine rescue,
 * and readiness diagnostics for the Songspot AIO Catalog Toolkit.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CURRENT_YEAR,
  DEFAULT_CACHE_DIR,
  DEFAULT_CATALOG_PATH,
  loadPreset,
  resolvePresetFilePath,
  ROOT_DIR
} from './config.mjs';
import {
  backupCatalog,
  DEFAULT_MAX_BACKUPS,
  installSigintHandler,
  listCatalogBackups,
  readCatalog,
  writeCatalogAtomic
} from './http.mjs';
import {
  calibrateDifficulties,
  enrichYoutubeForTracks,
  mergeIntoCatalog,
  normalizeCyrillicForTracks,
  syncReleaseYearsForTracks
} from './pipeline.mjs';
import {
  fetchDeezerTrackById,
  parseDeezerTrackId,
  searchDeezerTracks
} from './providers/deezer.mjs';
import {
  fetchItunesTrackById,
  parseItunesTrackId,
  searchItunesTracks
} from './providers/itunes.mjs';
import {
  createYoutubeClient,
  fetchYoutubeVideoById,
  isYtDlpAvailable,
  parseYoutubeVideoId,
  extractYoutubeIdsFromText
} from './providers/youtube.mjs';
import {
  eraFromYear,
  nk,
  normBg,
  splitArtistsNorm,
  translit
} from './text.mjs';
import { validateCatalogOffline } from '../validate_catalog.mjs';

export function rebuildSearchAliases(song) {
  const parts = [
    song.artist,
    song.artistLatin,
    song.apiArtist,
    song.title,
    song.titleLatin,
    song.album,
    translit(song.album || '')
  ];
  const seen = new Set();
  const out = [];
  for (const raw of parts) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.join(' ');
}

function extractPlausibleYearFromYoutubeMeta(ytMeta, minYear = 1955) {
  if (!ytMeta) return null;
  const candidates = [];
  for (const rawDate of [ytMeta.releasedOn, ytMeta.publishDate]) {
    const y = Number(String(rawDate || '').slice(0, 4));
    if (Number.isInteger(y) && y >= minYear && y <= CURRENT_YEAR) {
      candidates.push(y);
    }
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

/**
 * Search and filter tracks inside a catalog using bilingual phonetic matching.
 */
export function searchCatalogTracks(songs, {
  query = '',
  genre = null,
  artist = '',
  yearFrom = null,
  yearTo = null,
  difficulty = null,
  limit = 25
} = {}) {
  const qRaw = String(query || '').trim().toLowerCase();
  const qNorm = normBg(qRaw);
  const qTokens = qNorm ? qNorm.split(' ').filter(Boolean) : [];
  const artNorm = artist ? nk(artist) : '';
  const genreNorm = genre ? String(genre).toLowerCase() : null;
  const yFrom = Number.isInteger(Number(yearFrom)) && yearFrom !== null && yearFrom !== '' ? Number(yearFrom) : null;
  const yTo = Number.isInteger(Number(yearTo)) && yearTo !== null && yearTo !== '' ? Number(yearTo) : null;
  const diffNum = Number.isInteger(Number(difficulty)) && difficulty !== null && difficulty !== '' ? Number(difficulty) : null;

  const hits = [];
  for (const s of songs) {
    if (genreNorm && s.genre !== genreNorm) continue;
    if (diffNum !== null && s.difficulty !== diffNum) continue;
    if (yFrom !== null && Number(s.year) < yFrom) continue;
    if (yTo !== null && Number(s.year) > yTo) continue;

    if (artNorm) {
      const parts = splitArtistsNorm(`${s.artist || ''}, ${s.artistLatin || ''}, ${s.apiArtist || ''}`);
      const fullNorm = nk(`${s.artist || ''} ${s.artistLatin || ''}`);
      if (!parts.includes(artNorm) && !fullNorm.includes(artNorm)) continue;
    }

    let score = 0;
    if (qRaw) {
      const idLow = String(s.id || '').toLowerCase();
      const ytLow = String(s.youtubeId || '').toLowerCase();
      if (idLow === qRaw || ytLow === qRaw) {
        score = 1000;
      } else {
        const hayRaw = `${s.title || ''} ${s.titleLatin || ''} ${s.artist || ''} ${s.artistLatin || ''} ${s.album || ''} ${s.searchAliases || ''}`.toLowerCase();
        const hayNorm = normBg(hayRaw);
        if (hayRaw.includes(qRaw)) score = 500;
        else if (qTokens.length > 0 && qTokens.every((tok) => hayNorm.includes(tok))) score = 300;
        else continue;
      }
    }
    hits.push({ song: s, score });
  }

  hits.sort((a, b) => (b.score - a.score) || ((Number(b.song.youtubeViews) || 0) - (Number(a.song.youtubeViews) || 0)));
  const max = Number(limit) > 0 ? Number(limit) : hits.length;
  return {
    totalMatches: hits.length,
    tracks: hits.slice(0, max).map((h) => h.song)
  };
}

/**
 * Surgically edits a single track by ID (or exact youtubeId), auto-syncing
 * Latin transliterations, era, searchAliases, YouTube hydration, and calibration.
 */
export async function editCatalogTrack(songs, idOrYt, patch = {}, {
  preset,
  ytProvider = 'auto',
  youtubeApiKey = process.env.YOUTUBE_API_KEY || '',
  ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp',
  hydrateYoutubeFn = fetchYoutubeVideoById,
  noFetch = false,
  skipCalibrate = false
} = {}) {
  const key = String(idOrYt || '').trim();
  const track = songs.find((s) => s.id === key || (s.youtubeId && s.youtubeId === key));
  if (!track) {
    throw new Error(`Track not found: "${key}". Use \`search\` to find exact track IDs.`);
  }

  const touchedGenres = new Set([track.genre]);
  const changes = [];

  if (patch.title !== undefined && String(patch.title).trim()) {
    const nextTitle = String(patch.title).trim();
    if (nextTitle !== track.title) {
      changes.push(`title: "${track.title}" -> "${nextTitle}"`);
      track.title = nextTitle;
      if (patch.titleLatin === undefined) {
        track.titleLatin = translit(nextTitle);
      }
    }
  }
  if (patch.titleLatin !== undefined && String(patch.titleLatin).trim()) {
    const nextLat = String(patch.titleLatin).trim();
    if (nextLat !== track.titleLatin) {
      changes.push(`titleLatin: "${track.titleLatin}" -> "${nextLat}"`);
      track.titleLatin = nextLat;
    }
  }

  if (patch.artist !== undefined && String(patch.artist).trim()) {
    const nextArtist = String(patch.artist).trim();
    if (nextArtist !== track.artist) {
      changes.push(`artist: "${track.artist}" -> "${nextArtist}"`);
      track.artist = nextArtist;
      if (patch.artistLatin === undefined) {
        track.artistLatin = translit(nextArtist);
      }
    }
  }
  if (patch.artistLatin !== undefined && String(patch.artistLatin).trim()) {
    const nextArtLat = String(patch.artistLatin).trim();
    if (nextArtLat !== track.artistLatin) {
      changes.push(`artistLatin: "${track.artistLatin}" -> "${nextArtLat}"`);
      track.artistLatin = nextArtLat;
    }
  }

  if (patch.album !== undefined) {
    const nextAlbum = String(patch.album).trim();
    if (nextAlbum !== (track.album || '')) {
      changes.push(`album: "${track.album || ''}" -> "${nextAlbum}"`);
      track.album = nextAlbum;
    }
  }

  if (patch.genre !== undefined && String(patch.genre).trim()) {
    const nextGenre = String(patch.genre).trim().toLowerCase();
    if (preset?.genres?.length && !preset.genres.includes(nextGenre)) {
      throw new Error(`Unknown genre "${nextGenre}". Allowed: ${preset.genres.join(', ')}`);
    }
    if (nextGenre !== track.genre) {
      changes.push(`genre: ${track.genre} -> ${nextGenre}`);
      track.genre = nextGenre;
      touchedGenres.add(nextGenre);
    }
  }

  let hydratedYt = null;
  if (patch.youtube !== undefined || patch.youtubeId !== undefined) {
    const rawYt = patch.youtube !== undefined ? patch.youtube : patch.youtubeId;
    const vid = parseYoutubeVideoId(rawYt);
    if (!vid) {
      throw new Error(`Invalid YouTube URL or 11-character video ID: "${rawYt}"`);
    }
    const collision = songs.find((s) => s.id !== track.id && s.youtubeId === vid);
    if (collision) {
      throw new Error(`YouTube ID "${vid}" is already used by ${collision.id} (${collision.artist} — ${collision.title}).`);
    }

    if (!noFetch && typeof hydrateYoutubeFn === 'function') {
      hydratedYt = await hydrateYoutubeFn(vid, {
        provider: ytProvider,
        apiKey: youtubeApiKey,
        ytDlpBin
      });
    }

    if (vid !== track.youtubeId) {
      changes.push(`youtubeId: ${track.youtubeId || 'null'} -> ${vid}`);
      track.youtubeId = vid;
    }
    if (hydratedYt && patch.youtubeViews === undefined && Number(hydratedYt.youtubeViews) > 0) {
      if (hydratedYt.youtubeViews !== track.youtubeViews) {
        changes.push(`youtubeViews: ${track.youtubeViews || 0} -> ${hydratedYt.youtubeViews}`);
        track.youtubeViews = hydratedYt.youtubeViews;
      }
    }
    if (hydratedYt && patch.year === undefined) {
      const ytYear = extractPlausibleYearFromYoutubeMeta(hydratedYt, preset?.minYear || 1955);
      if (ytYear && ytYear < Number(track.year || CURRENT_YEAR + 1)) {
        changes.push(`year (from YouTube): ${track.year} -> ${ytYear}`);
        track.year = ytYear;
        track.era = eraFromYear(ytYear);
      }
    }
  }

  if (patch.youtubeViews !== undefined && patch.youtubeViews !== '') {
    const views = Number(patch.youtubeViews);
    if (!Number.isFinite(views) || views < 0) {
      throw new Error(`Invalid youtubeViews value: "${patch.youtubeViews}"`);
    }
    const cleanViews = Math.round(views);
    if (cleanViews !== track.youtubeViews) {
      changes.push(`youtubeViews: ${track.youtubeViews || 0} -> ${cleanViews}`);
      track.youtubeViews = cleanViews;
    }
  }

  if (patch.year !== undefined && patch.year !== '') {
    const yr = Number(patch.year);
    const minY = preset?.minYear || 1950;
    if (!Number.isInteger(yr) || yr < minY || yr > CURRENT_YEAR) {
      throw new Error(`Invalid year "${patch.year}". Expected integer in ${minY}..${CURRENT_YEAR}.`);
    }
    if (yr !== track.year) {
      changes.push(`year: ${track.year} -> ${yr}`);
      track.year = yr;
      track.era = eraFromYear(yr);
    }
  }

  track.era = eraFromYear(track.year);
  track.searchAliases = rebuildSearchAliases(track);

  if (!skipCalibrate && changes.length > 0) {
    calibrateDifficulties(songs, { preset, genres: [...touchedGenres] });
  }

  return { track, changes, hydratedYt, touchedGenres: [...touchedGenres] };
}

/**
 * Removes track(s) by ID or artist name from the catalog.
 * Only modifies `excludedArtists` in `presetPath` when `excludeArtist === true`.
 */
export async function removeCatalogTracks(songs, {
  id = null,
  artist = null,
  preset,
  presetPath = null,
  excludeArtist = false,
  dryRun = false,
  skipCalibrate = false
} = {}) {
  if (!id && !artist) {
    throw new Error('Provide either --id <trackId> or --artist "<name>" to remove.');
  }

  const targetIds = new Set(
    Array.isArray(id) ? id.map((x) => String(x).trim()).filter(Boolean) : (id ? [String(id).trim()] : [])
  );
  const artNorm = artist ? nk(artist) : '';

  const removed = [];
  const kept = [];
  for (const s of songs) {
    let hit = false;
    if (targetIds.size > 0 && (targetIds.has(s.id) || (s.youtubeId && targetIds.has(s.youtubeId)))) {
      hit = true;
    }
    if (!hit && artNorm) {
      const parts = splitArtistsNorm(`${s.artist || ''}, ${s.artistLatin || ''}, ${s.apiArtist || ''}`);
      if (parts.includes(artNorm)) hit = true;
    }
    if (hit) removed.push(s);
    else kept.push(s);
  }

  const touchedGenres = [...new Set(removed.map((s) => s.genre))];
  if (!skipCalibrate && removed.length > 0) {
    calibrateDifficulties(kept, { preset, genres: touchedGenres });
  }

  let excludedAdded = [];
  if (excludeArtist && artist && presetPath) {
    const rawPreset = JSON.parse(await fs.readFile(presetPath, 'utf8'));
    const current = Array.isArray(rawPreset.excludedArtists) ? rawPreset.excludedArtists : [];
    const curLow = new Set(current.map((x) => String(x).toLowerCase()));
    const candidates = [String(artist).trim().toLowerCase(), translit(String(artist).trim()).toLowerCase()]
      .filter((x, idx, arr) => x && arr.indexOf(x) === idx);
    for (const c of candidates) {
      if (!curLow.has(c)) {
        current.push(c);
        curLow.add(c);
        excludedAdded.push(c);
      }
    }
    if (excludedAdded.length > 0 && !dryRun) {
      rawPreset.excludedArtists = current;
      const tmp = `${presetPath}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(rawPreset, null, 2) + '\n', 'utf8');
      await fs.rename(tmp, presetPath);
    }
  }

  return { kept, removed, touchedGenres, excludedAdded };
}

/**
 * Adds a single track from a Deezer/Apple Music URL or ID, or via artist + title search.
 */
export async function addSingleTrack(existingSongs, {
  url = '',
  deezerId = null,
  itunesId = null,
  artist = '',
  title = '',
  genre,
  year = null,
  youtube = null,
  preset,
  cacheDir = DEFAULT_CACHE_DIR,
  ytProvider = 'auto',
  youtubeApiKey = process.env.YOUTUBE_API_KEY || '',
  ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp',
  noFetch = false,
  skipYoutube = false,
  skipYears = false,
  skipNormalize = false,
  skipCalibrate = false,
  allowMissingYoutube = false,
  pickTrack = null,
  fetchDeezerByIdFn = fetchDeezerTrackById,
  fetchItunesByIdFn = fetchItunesTrackById,
  searchDeezerFn = searchDeezerTracks,
  searchItunesFn = searchItunesTracks,
  hydrateYoutubeFn = fetchYoutubeVideoById,
  log = console.log
} = {}) {
  const cleanGenre = String(genre || '').trim().toLowerCase();
  if (!cleanGenre || (preset?.genres?.length && !preset.genres.includes(cleanGenre))) {
    throw new Error(`Valid --genre is required (${(preset?.genres || []).join(', ')}).`);
  }

  const dzId = parseDeezerTrackId(deezerId || (String(url).includes('deezer') ? url : ''));
  const itId = parseItunesTrackId(itunesId || (String(url).includes('apple.com') ? url : ''));
  let picked = null;

  if (dzId) {
    picked = await fetchDeezerByIdFn(dzId, { minYear: preset.minYear, currentYear: CURRENT_YEAR });
    if (!picked) throw new Error(`Deezer track ${dzId} could not be fetched.`);
  } else if (itId) {
    picked = await fetchItunesByIdFn(itId, { country: preset.country || 'BG', minYear: preset.minYear, currentYear: CURRENT_YEAR });
    if (!picked) throw new Error(`Apple Music track ${itId} could not be fetched.`);
  } else {
    const qArtist = String(artist || '').trim();
    const qTitle = String(title || '').trim();
    if (!qArtist && !qTitle) {
      throw new Error('Provide --url <deezer|apple-url>, --deezer-id, --itunes-id, or --artist + --title.');
    }
    const [dzHits, itHits] = await Promise.all([
      searchDeezerFn(qArtist, qTitle, { limit: 6 }),
      searchItunesFn(qArtist, qTitle, { country: preset.country || 'BG', limit: 6 })
    ]);
    const combined = [...dzHits, ...itHits].filter((c) => c.hasPreview !== false);
    if (combined.length === 0) {
      throw new Error(`No playable Deezer or Apple Music tracks found for "${qArtist} ${qTitle}".`);
    }
    const targetArtN = nk(qArtist);
    const targetTitleN = nk(qTitle);
    combined.sort((a, b) => {
      const scoreOf = (c) => {
        let s = c.source === 'deezer' ? 20 : 10;
        const an = nk(c.apiArtist || '');
        const tn = nk(c.title || '');
        if (targetTitleN && tn === targetTitleN) s += 80;
        else if (targetTitleN && tn.includes(targetTitleN)) s += 40;
        if (targetArtN && an.includes(targetArtN)) s += 50;
        return s + Math.min(20, (c.rank || 0) / 50000);
      };
      return scoreOf(b) - scoreOf(a);
    });

    const top = combined.slice(0, 5);
    if (typeof pickTrack === 'function' && top.length > 1) {
      picked = await pickTrack(top);
      if (!picked) return { cancelled: true, merged: existingSongs, added: [], skippedDupes: [], quarantined: [] };
    } else {
      picked = top[0];
    }

    // Hydrate Deezer search hit to get exact release_date & full contributors
    if (picked.source === 'deezer' && picked.deezerId && !picked.year) {
      const hydrated = await fetchDeezerByIdFn(picked.deezerId, { minYear: preset.minYear, currentYear: CURRENT_YEAR });
      if (hydrated) picked = hydrated;
    }
  }

  const displayArtist = String(artist || '').trim() || picked.contribs?.join(', ') || picked.apiArtist;
  const displayTitle = picked.title || String(title || '').trim();
  const trackYear = Number.isInteger(Number(year)) && year !== null && year !== ''
    ? Number(year)
    : (Number.isInteger(picked.year) ? picked.year : CURRENT_YEAR);

  const stagedTrack = {
    id: picked.source === 'deezer'
      ? `${preset.idPrefix}-dz-${picked.deezerId}`
      : `${preset.idPrefix}-it-${picked.itunesId}`,
    source: picked.source,
    itunesId: picked.itunesId || null,
    deezerId: picked.deezerId || null,
    title: displayTitle,
    titleLatin: translit(displayTitle),
    apiTitle: picked.rawTitle || displayTitle,
    artist: displayArtist,
    artistLatin: translit(displayArtist),
    apiArtist: picked.apiArtist || displayArtist,
    album: picked.album || '',
    year: trackYear,
    era: eraFromYear(trackYear),
    genre: cleanGenre,
    difficulty: 3,
    previewUrl: picked.source === 'itunes' ? (picked.previewUrl || null) : null,
    coverUrl: picked.coverUrl || '',
    listenUrl: picked.listenUrl || '',
    searchAliases: '',
    youtubeId: null,
    youtubeViews: 0
  };
  stagedTrack.searchAliases = rebuildSearchAliases(stagedTrack);

  // Pin explicit --youtube URL/ID or run auto-matching
  if (youtube) {
    const vid = parseYoutubeVideoId(youtube);
    if (!vid) throw new Error(`Invalid --youtube URL or 11-character ID: "${youtube}"`);
    stagedTrack.youtubeId = vid;
    if (!noFetch && typeof hydrateYoutubeFn === 'function') {
      const meta = await hydrateYoutubeFn(vid, { provider: ytProvider, apiKey: youtubeApiKey, ytDlpBin });
      if (meta) {
        stagedTrack.youtubeViews = Number(meta.youtubeViews) || 0;
        if (meta.ytTitle) stagedTrack._ytTitle = meta.ytTitle;
        if (meta.publishDate) stagedTrack._ytPublishDate = meta.publishDate;
        if (meta.releasedOn) stagedTrack._ytReleasedOn = meta.releasedOn;
        if (!year) {
          const ytY = extractPlausibleYearFromYoutubeMeta(meta, preset.minYear);
          if (ytY && ytY < stagedTrack.year) {
            stagedTrack.year = ytY;
            stagedTrack.era = eraFromYear(ytY);
          }
        }
      }
    }
  } else if (!skipYoutube) {
    const ytClient = await createYoutubeClient({
      provider: ytProvider,
      apiKey: youtubeApiKey,
      ytDlpBin,
      preset,
      log
    });
    const usedVideoIds = new Set(existingSongs.map((s) => s.youtubeId).filter(Boolean));
    await enrichYoutubeForTracks([stagedTrack], {
      usedVideoIds,
      ytClient,
      cacheDir,
      refresh: true,
      concurrency: 1,
      log
    });
  }

  if (!skipYears && !year) {
    await syncReleaseYearsForTracks([stagedTrack], { cacheDir, preset, offline: noFetch, log });
  }
  if (!skipNormalize) {
    await normalizeCyrillicForTracks([stagedTrack], { cacheDir, preset, log });
  }
  stagedTrack.searchAliases = rebuildSearchAliases(stagedTrack);

  const res = await mergeIntoCatalog(existingSongs, [stagedTrack], {
    preset,
    allowMissingYoutube: allowMissingYoutube || skipYoutube,
    skipCalibrate,
    cacheDir,
    log
  });
  return { cancelled: false, stagedTrack, ...res };
}

async function readJsonlFile(filePath) {
  let raw = '';
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Ignore malformed lines
    }
  }
  return rows;
}

async function writeJsonlAtomic(filePath, rows) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  const body = rows.length > 0 ? rows.map((r) => JSON.stringify(r)).join('\n') + '\n' : '';
  await fs.writeFile(tmp, body, 'utf8');
  await fs.rename(tmp, filePath);
}

/**
 * Interactive report triage over `data/reports.jsonl`.
 * Saves progress cleanly on exit or Ctrl+C, archiving processed reports to `reports.processed.jsonl`.
 */
export async function triageReportsSession({
  catalogPath = DEFAULT_CATALOG_PATH,
  reportsPath = path.join(ROOT_DIR, 'data', 'reports.jsonl'),
  processedPath = null,
  cacheDir = DEFAULT_CACHE_DIR,
  preset,
  ytProvider = 'auto',
  youtubeApiKey = process.env.YOUTUBE_API_KEY || '',
  ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp',
  noFetch = false,
  dryRun = false,
  maxBackups = DEFAULT_MAX_BACKUPS,
  ask,
  hydrateYoutubeFn = fetchYoutubeVideoById,
  createYtClientFn = createYoutubeClient,
  log = console.log
}) {
  const procPath = processedPath || path.join(path.dirname(reportsPath), 'reports.processed.jsonl');
  const reports = await readJsonlFile(reportsPath);
  if (reports.length === 0) {
    log(`No pending user reports in ${reportsPath}.`);
    return { processedCount: 0, remainingCount: 0, modifiedCount: 0 };
  }

  let songs = await readCatalog(catalogPath);
  const processed = [];
  const remaining = [];
  const touchedGenres = new Set();
  let catalogDirty = false;
  let modifiedCount = 0;

  const commitSession = async () => {
    if (dryRun) return;
    if (catalogDirty) {
      calibrateDifficulties(songs, { preset, genres: [...touchedGenres] });
      const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
      if (backupPath) log(`  Backup saved -> ${backupPath}`);
      await writeCatalogAtomic(catalogPath, songs);
      catalogDirty = false;
    }
    if (processed.length > 0) {
      const existingProc = await readJsonlFile(procPath);
      await writeJsonlAtomic(procPath, [...existingProc, ...processed]);
      await writeJsonlAtomic(reportsPath, remaining);
    }
  };

  const uninstallSigint = installSigintHandler(commitSession);
  let ytClient = null;
  let stopped = false;

  try {
    log(`\nLoaded ${reports.length} pending report(s) from ${reportsPath}.`);
    for (let i = 0; i < reports.length; i++) {
      if (stopped) {
        remaining.push(reports[i]);
        continue;
      }
      const rep = reports[i];
      const track = songs.find((s) => s.id === rep.songId);
      const noteYtIds = extractYoutubeIdsFromText(rep.note || '');
      const suggestedYt = noteYtIds[0] || null;

      log(`\n--- Report ${i + 1}/${reports.length} [${rep.reason || 'unknown'}] ---`);
      log(`  Reported: ${rep.artist || '?'} — ${rep.title || '?'} (${rep.songId || '?'})`);
      if (rep.note) log(`  User note: "${rep.note}"`);
      if (track) {
        log(`  Current:  [${track.genre} D${track.difficulty} ${track.year}] ${track.artist} — ${track.title}`);
        log(`            YT: https://youtu.be/${track.youtubeId || 'NONE'} (${(track.youtubeViews || 0).toLocaleString('en-US')} views)`);
      } else {
        log('  Current:  (track no longer exists in catalog)');
      }

      const opts = [];
      if (track && suggestedYt) opts.push(`a) Apply user's YT link (${suggestedYt})`);
      if (track) {
        opts.push('y) Set YouTube URL/ID', 'r) Re-search YouTube', 'd) Edit year', 'g) Edit genre', 't) Edit artist/title', 'x) Remove track');
      }
      opts.push('m) Mark resolved (dismiss)', 's) Skip (keep pending)', 'q) Save & quit');
      log(`  Actions:  ${opts.join(' | ')}`);

      const ans = String((await ask('Choose action [s]: ')) || 's').trim().toLowerCase();

      if (ans === 'q') {
        remaining.push(rep);
        stopped = true;
        continue;
      }
      if (ans === '' || ans === 's') {
        remaining.push(rep);
        continue;
      }
      if (ans === 'm') {
        processed.push({ ...rep, resolvedAt: new Date().toISOString(), resolution: 'dismissed' });
        continue;
      }
      if (!track) {
        processed.push({ ...rep, resolvedAt: new Date().toISOString(), resolution: 'missing_track' });
        continue;
      }

      try {
        if (ans === 'a' && suggestedYt) {
          const res = await editCatalogTrack(songs, track.id, { youtube: suggestedYt }, {
            preset, ytProvider, youtubeApiKey, ytDlpBin, hydrateYoutubeFn, noFetch, skipCalibrate: true
          });
          res.touchedGenres.forEach((g) => touchedGenres.add(g));
          catalogDirty = true;
          modifiedCount++;
          processed.push({ ...rep, resolvedAt: new Date().toISOString(), resolution: `youtube:${suggestedYt}` });
          log(`  Updated: ${res.changes.join(', ') || 'no diff'}`);
        } else if (ans === 'y') {
          const rawUrl = String((await ask('Paste YouTube URL or 11-char ID: ')) || '').trim();
          if (!rawUrl) {
            remaining.push(rep);
            continue;
          }
          const res = await editCatalogTrack(songs, track.id, { youtube: rawUrl }, {
            preset, ytProvider, youtubeApiKey, ytDlpBin, hydrateYoutubeFn, noFetch, skipCalibrate: true
          });
          res.touchedGenres.forEach((g) => touchedGenres.add(g));
          catalogDirty = true;
          modifiedCount++;
          processed.push({ ...rep, resolvedAt: new Date().toISOString(), resolution: `youtube:${res.track.youtubeId}` });
          log(`  Updated: ${res.changes.join(', ') || 'no diff'}`);
        } else if (ans === 'r') {
          if (!ytClient) {
            ytClient = await createYtClientFn({ provider: ytProvider, apiKey: youtubeApiKey, ytDlpBin, preset, log });
          }
          const used = new Set(songs.filter((s) => s.id !== track.id).map((s) => s.youtubeId).filter(Boolean));
          const found = await ytClient.lookupSong(track, { usedVideoIds: used });
          if (found?.youtubeId) {
            const res = await editCatalogTrack(songs, track.id, { youtube: found.youtubeId, youtubeViews: found.youtubeViews }, {
              preset, noFetch: true, skipCalibrate: true
            });
            res.touchedGenres.forEach((g) => touchedGenres.add(g));
            catalogDirty = true;
            modifiedCount++;
            processed.push({ ...rep, resolvedAt: new Date().toISOString(), resolution: `research:${found.youtubeId}` });
            log(`  Re-matched YT: https://youtu.be/${found.youtubeId} (${(found.youtubeViews || 0).toLocaleString('en-US')} views)`);
          } else {
            log('  No verified YouTube match found; keeping report pending.');
            remaining.push(rep);
          }
        } else if (ans === 'd') {
          const rawY = String((await ask(`New release year (${preset.minYear}..${CURRENT_YEAR}): `)) || '').trim();
          const res = await editCatalogTrack(songs, track.id, { year: rawY }, { preset, skipCalibrate: true });
          res.touchedGenres.forEach((g) => touchedGenres.add(g));
          catalogDirty = true;
          modifiedCount++;
          processed.push({ ...rep, resolvedAt: new Date().toISOString(), resolution: `year:${res.track.year}` });
          log(`  Updated: ${res.changes.join(', ') || 'no diff'}`);
        } else if (ans === 'g') {
          const rawG = String((await ask(`New genre [${preset.genres.join(', ')}]: `)) || '').trim().toLowerCase();
          const res = await editCatalogTrack(songs, track.id, { genre: rawG }, { preset, skipCalibrate: true });
          res.touchedGenres.forEach((g) => touchedGenres.add(g));
          catalogDirty = true;
          modifiedCount++;
          processed.push({ ...rep, resolvedAt: new Date().toISOString(), resolution: `genre:${res.track.genre}` });
          log(`  Updated: ${res.changes.join(', ') || 'no diff'}`);
        } else if (ans === 't') {
          const rawA = String((await ask(`Artist (blank to keep "${track.artist}"): `)) || '').trim();
          const rawT = String((await ask(`Title (blank to keep "${track.title}"): `)) || '').trim();
          const patch = {};
          if (rawA) patch.artist = rawA;
          if (rawT) patch.title = rawT;
          const res = await editCatalogTrack(songs, track.id, patch, { preset, skipCalibrate: true });
          res.touchedGenres.forEach((g) => touchedGenres.add(g));
          catalogDirty = true;
          modifiedCount++;
          processed.push({ ...rep, resolvedAt: new Date().toISOString(), resolution: 'edited_meta' });
          log(`  Updated: ${res.changes.join(', ') || 'no diff'}`);
        } else if (ans === 'x') {
          const rem = await removeCatalogTracks(songs, { id: track.id, preset, skipCalibrate: true });
          songs = rem.kept;
          rem.touchedGenres.forEach((g) => touchedGenres.add(g));
          catalogDirty = true;
          modifiedCount++;
          processed.push({ ...rep, resolvedAt: new Date().toISOString(), resolution: 'removed_track' });
          log(`  Removed track ${track.id}.`);
        } else {
          remaining.push(rep);
        }
      } catch (err) {
        log(`  ⚠️  ${err.message} (keeping report pending)`);
        remaining.push(rep);
      }
    }

    await commitSession();
    if (dryRun) {
      log(`\n[DRY RUN] Triage preview: ${processed.length} handled (${modifiedCount} catalog edits), ${remaining.length} remaining. No files written.`);
    } else {
      log(`\n✅ Triage complete: ${processed.length} archived -> ${procPath} (${modifiedCount} catalog edit(s)), ${remaining.length} pending.`);
    }
    return { processedCount: processed.length, remainingCount: remaining.length, modifiedCount };
  } finally {
    uninstallSigint();
  }
}

/**
 * Interactive rescue workflow for `.cache/catalog/unmatched.json`.
 */
export async function reviewUnmatchedSession({
  catalogPath = DEFAULT_CATALOG_PATH,
  unmatchedPath = null,
  cacheDir = DEFAULT_CACHE_DIR,
  preset,
  ytProvider = 'auto',
  youtubeApiKey = process.env.YOUTUBE_API_KEY || '',
  ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp',
  noFetch = false,
  dryRun = false,
  maxBackups = DEFAULT_MAX_BACKUPS,
  ask,
  hydrateYoutubeFn = fetchYoutubeVideoById,
  createYtClientFn = createYoutubeClient,
  log = console.log
}) {
  const filePath = unmatchedPath || path.join(cacheDir, 'unmatched.json');
  let queue = [];
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    queue = Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err?.code === 'ENOENT') {
      log(`No quarantine file found at ${filePath}.`);
      return { rescuedCount: 0, droppedCount: 0, remainingCount: 0 };
    }
    throw err;
  }

  if (queue.length === 0) {
    log('Quarantine queue (unmatched.json) is empty!');
    return { rescuedCount: 0, droppedCount: 0, remainingCount: 0 };
  }

  const existingSongs = await readCatalog(catalogPath, { createIfMissing: true });
  const usedYt = new Set(existingSongs.map((s) => s.youtubeId).filter(Boolean));
  const rescued = [];
  const remaining = [];
  let droppedCount = 0;
  let ytClient = null;
  let stopped = false;

  const commitSession = async () => {
    if (dryRun) return;
    if (rescued.length > 0) {
      const { merged, added } = await mergeIntoCatalog(existingSongs, rescued, {
        preset,
        allowMissingYoutube: false,
        skipCalibrate: false,
        cacheDir,
        log
      });
      if (added.length > 0) {
        const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
        if (backupPath) log(`  Backup saved -> ${backupPath}`);
        await writeCatalogAtomic(catalogPath, merged);
      }
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(remaining, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, filePath);
  };

  const uninstallSigint = installSigintHandler(commitSession);
  try {
    log(`\nReviewing ${queue.length} quarantined track(s) from ${filePath}...`);
    for (let i = 0; i < queue.length; i++) {
      if (stopped) {
        remaining.push(queue[i]);
        continue;
      }
      const item = { ...queue[i] };
      log(`\n--- Unmatched ${i + 1}/${queue.length} ---`);
      log(`  [${item.genre || '?'} ${item.year || '?'}] ${item.artist} — ${item.title} (${item.id})`);
      if (item.listenUrl) log(`  Source: ${item.listenUrl}`);
      log('  Actions: y) Paste YouTube URL/ID | f) Custom YT search | d) Drop permanently | s) Skip | q) Save & quit');

      const ans = String((await ask('Choose action [s]: ')) || 's').trim().toLowerCase();
      if (ans === 'q') {
        remaining.push(item);
        stopped = true;
        continue;
      }
      if (ans === '' || ans === 's') {
        remaining.push(item);
        continue;
      }
      if (ans === 'd') {
        droppedCount++;
        continue;
      }

      if (ans === 'y') {
        const rawUrl = String((await ask('Paste YouTube URL or 11-char ID: ')) || '').trim();
        const vid = parseYoutubeVideoId(rawUrl);
        if (!vid) {
          log('  ⚠️  Invalid YouTube URL/ID; keeping in queue.');
          remaining.push(item);
          continue;
        }
        if (usedYt.has(vid)) {
          log(`  ⚠️  YouTube ID "${vid}" is already used in catalog; keeping in queue.`);
          remaining.push(item);
          continue;
        }
        item.youtubeId = vid;
        if (!noFetch && typeof hydrateYoutubeFn === 'function') {
          const meta = await hydrateYoutubeFn(vid, { provider: ytProvider, apiKey: youtubeApiKey, ytDlpBin });
          if (meta) {
            item.youtubeViews = Number(meta.youtubeViews) || 0;
            const ytY = extractPlausibleYearFromYoutubeMeta(meta, preset.minYear);
            if (ytY && ytY < Number(item.year || CURRENT_YEAR + 1)) {
              item.year = ytY;
              item.era = eraFromYear(ytY);
            }
          }
        }
        usedYt.add(vid);
        item.searchAliases = rebuildSearchAliases(item);
        rescued.push(item);
        log(`  ✅ Queued for merge: https://youtu.be/${vid} (${(item.youtubeViews || 0).toLocaleString('en-US')} views)`);
      } else if (ans === 'f') {
        const customQ = String((await ask(`Custom search query (default "${item.artist} ${item.title}"): `)) || '').trim();
        if (!ytClient) {
          ytClient = await createYtClientFn({ provider: ytProvider, apiKey: youtubeApiKey, ytDlpBin, preset, log });
        }
        const probeSong = customQ ? { ...item, apiArtist: customQ, apiTitle: '' } : item;
        const found = await ytClient.lookupSong(probeSong, { usedVideoIds: usedYt });
        if (found?.youtubeId && !usedYt.has(found.youtubeId)) {
          item.youtubeId = found.youtubeId;
          item.youtubeViews = Number(found.youtubeViews) || 0;
          const ytY = extractPlausibleYearFromYoutubeMeta(found, preset.minYear);
          if (ytY && ytY < Number(item.year || CURRENT_YEAR + 1)) {
            item.year = ytY;
            item.era = eraFromYear(ytY);
          }
          usedYt.add(found.youtubeId);
          item.searchAliases = rebuildSearchAliases(item);
          rescued.push(item);
          log(`  ✅ Matched & queued: https://youtu.be/${found.youtubeId} (${(item.youtubeViews || 0).toLocaleString('en-US')} views)`);
        } else {
          log('  No verified YouTube match found; keeping in queue.');
          remaining.push(item);
        }
      } else {
        remaining.push(item);
      }
    }

    await commitSession();
    if (dryRun) {
      log(`\n[DRY RUN] Would rescue ${rescued.length}, drop ${droppedCount}, keep ${remaining.length}. No files written.`);
    } else {
      log(`\n✅ Rescue complete: ${rescued.length} merged, ${droppedCount} dropped, ${remaining.length} still quarantined.`);
    }
    return { rescuedCount: rescued.length, droppedCount, remainingCount: remaining.length };
  } finally {
    uninstallSigint();
  }
}

async function computeDirSizeBytes(dirPath) {
  let total = 0;
  let files = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dirPath, ent.name);
      if (ent.isDirectory()) {
        const sub = await computeDirSizeBytes(full);
        total += sub.bytes;
        files += sub.files;
      } else if (ent.isFile()) {
        const st = await fs.stat(full).catch(() => null);
        if (st) {
          total += st.size;
          files++;
        }
      }
    }
  } catch {
    return { bytes: 0, files: 0 };
  }
  return { bytes: total, files };
}

/**
 * Environment, dependencies, preset, catalog, and cache health check.
 */
export async function runDoctor({
  rootDir = ROOT_DIR,
  catalogPath = DEFAULT_CATALOG_PATH,
  cacheDir = DEFAULT_CACHE_DIR,
  reportsPath = path.join(ROOT_DIR, 'data', 'reports.jsonl'),
  presetSpec = 'bg',
  ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp',
  youtubeApiKey = process.env.YOUTUBE_API_KEY || '',
  spotifyClientId = process.env.SPOTIFY_CLIENT_ID || '',
  spotifyClientSecret = process.env.SPOTIFY_CLIENT_SECRET || '',
  checkYtDlpFn = isYtDlpAvailable
} = {}) {
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]) || 0;
  const envExists = await fs.access(path.join(rootDir, '.env')).then(() => true, () => false);
  const ytDlpOk = await checkYtDlpFn(ytDlpBin);
  const hasYtApi = Boolean(youtubeApiKey);
  const hasSpotify = Boolean(spotifyClientId && spotifyClientSecret);

  let presetInfo = { ok: false, id: presetSpec, error: null };
  try {
    const p = await loadPreset(presetSpec);
    presetInfo = {
      ok: true,
      id: p.id,
      path: resolvePresetFilePath(presetSpec),
      genres: p.genres.length,
      excludedArtists: p.excludedArtists.length
    };
  } catch (err) {
    presetInfo = { ok: false, id: presetSpec, error: err.message };
  }

  let catalogInfo = { ok: false, exists: false, tracks: 0, errors: 0, warnings: 0, error: null };
  try {
    const songs = await readCatalog(catalogPath);
    const val = validateCatalogOffline(songs);
    catalogInfo = {
      ok: val.errors.length === 0,
      exists: true,
      tracks: songs.length,
      errors: val.errors.length,
      warnings: val.warnings.length
    };
  } catch (err) {
    catalogInfo = { ok: false, exists: false, tracks: 0, errors: 0, warnings: 0, error: err.message };
  }

  const backups = await listCatalogBackups(catalogPath, cacheDir);
  const cacheStats = await computeDirSizeBytes(cacheDir);
  const pendingReports = (await readJsonlFile(reportsPath)).length;

  let unmatchedCount = 0;
  try {
    const raw = JSON.parse(await fs.readFile(path.join(cacheDir, 'unmatched.json'), 'utf8'));
    if (Array.isArray(raw)) unmatchedCount = raw.length;
  } catch {}

  const ok = nodeMajor >= 18 && (ytDlpOk || hasYtApi) && presetInfo.ok && catalogInfo.ok;
  return {
    ok,
    nodeVersion: process.versions.node,
    nodeOk: nodeMajor >= 18,
    envExists,
    ytDlpOk,
    hasYtApi,
    hasSpotify,
    preset: presetInfo,
    catalog: catalogInfo,
    backupsCount: backups.length,
    latestBackup: backups[0]?.name || null,
    unmatchedCount,
    pendingReports,
    cacheBytes: cacheStats.bytes,
    cacheFiles: cacheStats.files
  };
}
