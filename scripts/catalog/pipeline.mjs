/**
 * Composable AIO Catalog Pipeline:
 *   resolve -> fetch -> youtube -> sync-years -> normalize-cyrillic -> merge -> calibrate -> validate
 *
 * Every stage can run either end-to-end (for `add-artist` / `import`) or standalone
 * as a maintenance pass on an existing `data/songs.json`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { CURRENT_YEAR } from './config.mjs';
import { backupCatalog, createProgressReporter, JsonCache, readCatalog, runPool, sleep, writeCatalogAtomic } from './http.mjs';
import {
  fetchDeezerAnchorTracksFallback,
  fetchDeezerArtistTracks,
  fetchDeezerTrackDates,
  resolveDeezerArtist
} from './providers/deezer.mjs';
import {
  fetchItunesAnchorTracksFallback,
  fetchItunesArtistTracks,
  resolveItunesArtist,
  searchItunesCatalog
} from './providers/itunes.mjs';
import { createYoutubeClient, YoutubeQuotaError } from './providers/youtube.mjs';
import {
  buildArtistDisplay,
  eraFromYear,
  extractCyrillicCandidatesFromYt,
  hasCyrillic,
  hasLatin,
  isArtistExcluded,
  isLikelyEnglishOrForeign,
  nk,
  sigTokens,
  splitArtistsNorm,
  translit
} from './text.mjs';
import { validateCatalogOffline } from '../validate_catalog.mjs';

const COMPILATION_HINTS = ['best of', 'greatest', 'най-доброто', 'златни', 'collection', 'anthology', 'hits', 'the best'];
const FEAT_CLAUSE_RE = /[(\[](?:feat\.?|ft\.?|with)\s+([^)\]]+)[)\]]/gi;

function buildModernArtistNormSet(preset) {
  const list = preset?.modernArtistsMinYear?.artists || [];
  return new Set(list.map((a) => nk(a)).filter(Boolean));
}

function minPlausibleYearForSong(song, preset, modernSet) {
  const allParts = [];
  for (const field of ['artist', 'artistLatin', 'apiArtist']) {
    for (const p of splitArtistsNorm(song[field] || '')) {
      if (!allParts.includes(p)) allParts.push(p);
    }
  }
  if (allParts.some((p) => modernSet.has(p))) {
    return preset?.modernArtistsMinYear?.defaultMinYear || 2014;
  }
  const genreMin = preset?.genreMinYears?.[song.genre];
  if (Number.isInteger(genreMin)) return genreMin;
  return preset?.minYear || 1955;
}

function extractTitleYear(song, ytTitle, minYear, maxYear) {
  if (!ytTitle) return null;
  const ownYears = new Set((String(song.title || '').match(/\b(19[5-9]\d|20[0-2]\d)\b/g) || []).map(Number));
  const cleanT = String(ytTitle).replace(
    /\b(remake|remaster(?:ed)?|concert|euphoria|live|making|remix|reupload|version|edit|hd|4k)\s*[:\-([\s]*?(19[5-9]\d|20[0-2]\d)/gi,
    ' '
  );
  const years = [];
  for (const m of cleanT.matchAll(/(?<!\d)(19[5-9]\d|20[0-2]\d)(?!\d)/g)) {
    const y = Number(m[1]);
    if (y >= minYear && y <= maxYear && !ownYears.has(y)) years.push(y);
  }
  return years.length > 0 ? Math.min(...years) : null;
}

/**
 * Single source of truth for per-genre difficulty calibration.
 * Guarantees 100% alignment with scripts/validate_catalog.mjs:
 *   - Fixed cutoff genres (e.g. rap, trap): strict YouTube view cutoffs
 *   - All other genres: monotonic 25/25/22/16/12% quantiles sorted descending by youtubeViews
 *   - Automatically clears duplicate youtubeIds and keeps `era` strictly synced to `year`.
 */
export function calibrateDifficulties(songs, { preset, genres = null } = {}) {
  const fixedSet = new Set(preset?.difficultyRules?.fixedCutoffGenres || ['rap', 'trap']);
  const cutoffs = preset?.difficultyRules?.fixedCutoffs || [3_500_000, 1_000_000, 250_000, 45_000];
  const quantiles = preset?.difficultyRules?.quantiles || [25, 25, 22, 16, 12];
  const filterGenres = genres && genres.length > 0 ? new Set(genres) : null;

  // Deduplicate any accidental duplicate youtubeIds (keep track with richer title tokens)
  const owners = new Map();
  for (const s of songs) {
    if (s.youtubeId && (s.youtubeViews || 0) > 0) {
      if (!owners.has(s.youtubeId)) owners.set(s.youtubeId, []);
      owners.get(s.youtubeId).push(s);
    }
  }
  let clearedDupes = 0;
  for (const group of owners.values()) {
    if (group.length <= 1) continue;
    group.sort((a, b) => sigTokens(b.title || '').length - sigTokens(a.title || '').length);
    for (const extra of group.slice(1)) {
      extra.youtubeId = null;
      extra.youtubeViews = 0;
      clearedDupes++;
    }
  }

  // Group by genre & ensure era sync
  const byGenre = new Map();
  for (const s of songs) {
    if (Number.isInteger(s.year)) {
      s.era = eraFromYear(s.year);
    }
    if (!byGenre.has(s.genre)) byGenre.set(s.genre, []);
    byGenre.get(s.genre).push(s);
  }

  const summary = {};
  for (const [genre, list] of byGenre.entries()) {
    if (filterGenres && !filterGenres.has(genre)) continue;

    if (fixedSet.has(genre)) {
      for (const s of list) {
        const v = Number(s.youtubeViews) || 0;
        if (v >= cutoffs[0]) s.difficulty = 1;
        else if (v >= cutoffs[1]) s.difficulty = 2;
        else if (v >= cutoffs[2]) s.difficulty = 3;
        else if (v >= cutoffs[3]) s.difficulty = 4;
        else s.difficulty = 5;
      }
    } else {
      // Sort descending by youtubeViews (fallback to temporary Deezer rank if views==0)
      const sorted = [...list].sort((a, b) => {
        const va = Number(a.youtubeViews) || 0;
        const vb = Number(b.youtubeViews) || 0;
        if (vb !== va) return vb - va;
        return (Number(b._dzRank) || 0) - (Number(a._dzRank) || 0);
      });
      const n = sorted.length;
      const c1 = Math.round((n * quantiles[0]) / 100);
      const c2 = c1 + Math.round((n * quantiles[1]) / 100);
      const c3 = c2 + Math.round((n * quantiles[2]) / 100);
      const c4 = c3 + Math.round((n * quantiles[3]) / 100);

      for (let i = 0; i < n; i++) {
        if (i < c1) sorted[i].difficulty = 1;
        else if (i < c2) sorted[i].difficulty = 2;
        else if (i < c3) sorted[i].difficulty = 3;
        else if (i < c4) sorted[i].difficulty = 4;
        else sorted[i].difficulty = 5;
      }
    }

    const tiers = [1, 2, 3, 4, 5].map((d) => list.filter((s) => s.difficulty === d).length);
    summary[genre] = { total: list.length, tiers };
  }

  return { clearedDupes, summary };
}

/**
 * PHASE 1: Resolve exact Deezer & Apple Music artist IDs for each seed.
 */
export async function resolveArtists(seeds, { cacheDir, preset, refresh = false, pickCandidate = null, log = console.log }) {
  const resolvedCache = await JsonCache.load(path.join(cacheDir, 'resolved_artists.json'), {});
  const ambiguous = [];

  log(`Phase 1/6 — Resolving ${seeds.length} artist(s) on Deezer & Apple Music (${preset.country})...`);

  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i];
    const cached = resolvedCache.get(seed.key);
    const hasExplicit = (seed.deezerIds?.length || 0) > 0 || (seed.itunesIds?.length || 0) > 0;
    if (!refresh && !hasExplicit && cached && ((cached.dzIds?.length || 0) > 0 || (cached.itIds?.length || 0) > 0)) {
      log(`  [${i + 1}/${seeds.length}] ${seed.display} (cached: DZ=${cached.dzIds?.length || 0}, IT=${cached.itIds?.length || 0})`);
      continue;
    }

    const dz = await resolveDeezerArtist(seed, { preset, pickCandidate });
    let it = { ids: [], ambiguous: false };
    if (dz.ids.length === 0 || (seed.itunesIds?.length || 0) > 0) {
      it = await resolveItunesArtist(seed, { preset, pickCandidate });
    }

    const record = {
      key: seed.key,
      display: seed.display,
      latin: seed.latin,
      genre: seed.genre,
      dzIds: dz.ids,
      itIds: it.ids,
      ambiguous: Boolean((dz.ambiguous && it.ids.length === 0) || (dz.ids.length === 0 && it.ids.length === 0))
    };
    resolvedCache.set(seed.key, record);
    await resolvedCache.save({ pretty: true });

    const dzStr = dz.ids.map((x) => `${x.id}:${x.name}(${x.hits})`).join(', ') || 'NONE';
    const itStr = it.ids.map((x) => `${x.id}:${x.name}(${x.hits})`).join(', ') || 'NONE';
    log(`  [${i + 1}/${seeds.length}] [${seed.genre}] ${seed.display} | DZ=[${dzStr}] | IT=[${itStr}]`);

    if (record.ambiguous || (dz.ids.length === 0 && it.ids.length === 0)) {
      ambiguous.push({
        key: seed.key,
        display: seed.display,
        genre: seed.genre,
        reason: dz.ids.length === 0 && it.ids.length === 0 ? 'not_found' : 'ambiguous_auto_resolve',
        dzIds: dz.ids,
        itIds: it.ids
      });
    }
  }

  if (ambiguous.length > 0) {
    const ambPath = path.join(cacheDir, 'ambiguous_artists.json');
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(ambPath, JSON.stringify(ambiguous, null, 2) + '\n', 'utf8');
    log(`  ⚠️  ${ambiguous.length} artist(s) unresolved or ambiguous — logged to ${ambPath}`);
  }

  return { resolvedMap: resolvedCache.data, ambiguous };
}

/**
 * PHASE 2: Dual-source track discovery (Deezer + Apple Music + anchor fallback),
 * filtering, deduplication, and per-artist capping.
 */
export async function fetchTracksForSeeds(seeds, resolvedMap, existingSongs, { cacheDir, preset, log = console.log }) {
  const albumCache = await JsonCache.load(path.join(cacheDir, 'deezer_albums.json'), {});
  const itArtistCache = await JsonCache.load(path.join(cacheDir, 'itunes_artist_catalog.json'), {});

  // Build iTunes date cross-check index from cache
  const itDateByTitle = new Map();
  for (const rows of Object.values(itArtistCache.data || {})) {
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      const nt = nk(r.t || '');
      const na = nk(r.a || '');
      const y = Number(r.y);
      if (nt && na && Number.isInteger(y) && y >= preset.minYear && y <= CURRENT_YEAR) {
        if (!itDateByTitle.has(nt)) itDateByTitle.set(nt, []);
        itDateByTitle.get(nt).push({ na, y });
      }
    }
  }

  const exDz = new Set(existingSongs.map((s) => s.deezerId).filter(Boolean));
  const exIt = new Set(existingSongs.map((s) => s.itunesId).filter(Boolean));
  const exTitleArtist = existingSongs.map((s) => ({
    tks: new Set([nk(s.title || ''), nk(s.apiTitle || '')].filter(Boolean)),
    ab: nk(`${s.artist || ''} ${s.artistLatin || ''} ${s.apiArtist || ''} ${s.searchAliases || ''}`)
  }));

  const staged = [];
  log(`Phase 2/6 — Fetching tracks for ${seeds.length} artist(s)...`);

  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i];
    const rinfo = resolvedMap[seed.key] || {};
    const dzIds = (rinfo.dzIds || []).map((x) => x.id).filter(Boolean);
    const itIds = (rinfo.itIds || []).map((x) => x.id).filter(Boolean);

    const { rawCands: itCands, itRowsByNt } = await fetchItunesArtistTracks(seed, itIds, {
      preset,
      currentYear: CURRENT_YEAR
    });

    const { rawCands: dzCands, seenDzLocal } = await fetchDeezerArtistTracks(seed, dzIds, {
      albumCache,
      itRowsByNt,
      itDateByTitle,
      preset,
      currentYear: CURRENT_YEAR
    });

    let rawCands = [...itCands, ...dzCands];

    if (dzIds.length === 0 && itIds.length === 0) {
      const itFb = await fetchItunesAnchorTracksFallback(seed, { preset, currentYear: CURRENT_YEAR });
      rawCands.push(...itFb);
    }
    if (rawCands.length < 3 && (seed.anchors?.length || 0) > 0) {
      const dzFb = await fetchDeezerAnchorTracksFallback(seed, {
        seenDzLocal,
        preset,
        currentYear: CURRENT_YEAR
      });
      rawCands.push(...dzFb);
    }

    // Intra-artist dedupe: prefer Deezer > non-compilation > highest rank, always keeping earliest year
    const byNt = new Map();
    for (const c of rawCands) {
      const nt = nk(c.title);
      if (!nt) continue;
      const albLow = String(c.album || '').toLowerCase();
      const isComp = COMPILATION_HINTS.some((w) => albLow.includes(w));
      const score = [c.source === 'deezer' ? 0 : 1, isComp ? 1 : 0, -(c.rank || 0)];
      const prev = byNt.get(nt);
      if (!prev) {
        byNt.set(nt, { score, cand: c, minYr: c.year });
      } else {
        const minYr = Math.min(prev.minYr, c.year);
        const better =
          score[0] < prev.score[0] ||
          (score[0] === prev.score[0] && score[1] < prev.score[1]) ||
          (score[0] === prev.score[0] && score[1] === prev.score[1] && score[2] < prev.score[2]);
        byNt.set(nt, better ? { score, cand: c, minYr } : { score: prev.score, cand: prev.cand, minYr });
      }
    }

    const leadToks = nk(`${seed.display} ${seed.latin}`).split(' ').filter((w) => w.length >= 3);
    const artistClean = [];
    for (const [nt, { cand, minYr }] of byNt.entries()) {
      if (cand.deezerId && exDz.has(cand.deezerId)) continue;
      if (cand.itunesId && exIt.has(cand.itunesId)) continue;
      const dup = exTitleArtist.some(
        (ex) => ex.tks.has(nt) && (leadToks.length === 0 || leadToks.some((w) => ex.ab.includes(w)))
      );
      if (dup) continue;
      cand.year = Math.max(seed.minYear, Math.min(CURRENT_YEAR, minYr));
      artistClean.push(cand);
    }

    const exactDispN = nk(seed.display);
    const exactLatN = nk(seed.latin);
    const alreadyInGenre = existingSongs.filter(
      (s) => s.genre === seed.genre && [exactDispN, exactLatN].includes(nk(String(s.artist || '').split(',')[0]))
    ).length;

    const allowNew = Math.max(4, seed.cap - alreadyInGenre);
    artistClean.sort((a, b) => ((b.rank || 0) - (a.rank || 0)) || (a.year - b.year));
    const picked = artistClean.slice(0, allowNew);

    for (const c of picked) {
      const { artist, artistLatin } = buildArtistDisplay(seed, c.contribs);
      const id = c.source === 'deezer'
        ? `${preset.idPrefix}-dz-${c.deezerId}`
        : `${preset.idPrefix}-${c.itunesId}`;
      const titleLatin = translit(c.title);
      const albumStr = c.album || c.title;
      const albumLatin = translit(albumStr);

      const entry = {
        id,
        source: c.source,
        itunesId: c.itunesId,
        deezerId: c.deezerId,
        title: c.title,
        titleLatin,
        apiTitle: c.rawTitle,
        artist,
        artistLatin,
        apiArtist: c.apiArtist,
        album: albumStr,
        year: c.year,
        era: eraFromYear(c.year),
        genre: seed.genre,
        difficulty: 3,
        previewUrl: c.previewUrl,
        coverUrl: c.coverUrl,
        listenUrl: c.listenUrl,
        searchAliases: `${seed.aliases} ${artistLatin} ${titleLatin} ${albumStr} ${albumLatin}`.replace(/\s+/g, ' ').trim(),
        youtubeId: null,
        youtubeViews: 0,
        _dzRank: c.rank || 0
      };

      staged.push(entry);
      if (c.deezerId) exDz.add(c.deezerId);
      if (c.itunesId) exIt.add(c.itunesId);
      exTitleArtist.push({
        tks: new Set([nk(c.title)].filter(Boolean)),
        ab: nk(`${artist} ${artistLatin} ${seed.aliases}`)
      });
    }

    log(`  [${i + 1}/${seeds.length}] [${seed.genre}] ${seed.display} | raw=${rawCands.length}, new=${artistClean.length}, staged=${picked.length} (existing=${alreadyInGenre})`);
    if ((i + 1) % 5 === 0 || i + 1 === seeds.length) {
      await albumCache.save();
    }
  }

  return staged;
}

/**
 * PHASE 3: Enrich tracks with unique YouTube IDs, view counts, titles & publish dates.
 * Supports both `yt-dlp` and `youtube-api` via `ytClient` + resumable cache.
 */
export async function enrichYoutubeForTracks(tracks, {
  usedVideoIds = new Set(),
  ytClient,
  cacheDir,
  refresh = false,
  concurrency = 4,
  log = console.log
}) {
  const ytCache = await JsonCache.load(path.join(cacheDir, 'youtube_matches.json'), {});
  const used = new Set(usedVideoIds);

  // Apply cached hits first
  const todo = [];
  let cachedHits = 0;
  for (const s of tracks) {
    const rec = !refresh ? ytCache.get(s.id) : null;
    if (rec && rec.youtubeId && !used.has(rec.youtubeId)) {
      s.youtubeId = rec.youtubeId;
      s.youtubeViews = Number(rec.youtubeViews) || 0;
      if (rec.ytTitle) s._ytTitle = rec.ytTitle;
      if (rec.publishDate) s._ytPublishDate = rec.publishDate;
      if (rec.releasedOn) s._ytReleasedOn = rec.releasedOn;
      used.add(rec.youtubeId);
      cachedHits++;
    } else if (!rec || refresh) {
      todo.push(s);
    }
  }

  log(`Phase 3/6 — YouTube enrichment [${ytClient.activeBackend}]: ${todo.length} to lookup (${cachedHits} from cache)...`);
  if (todo.length === 0) {
    return { matched: cachedHits, total: tracks.length, quotaStopped: false };
  }

  let done = 0;
  let foundNew = 0;
  let quotaStopped = false;
  const effectiveConcurrency = ytClient.activeBackend === 'youtube-api' ? Math.min(concurrency, 3) : Math.min(concurrency, 5);
  const progress = createProgressReporter(todo.length, {
    label: `YT [${ytClient.activeBackend}]`,
    log
  });

  try {
    await runPool(todo, effectiveConcurrency, async (song) => {
      if (quotaStopped) return;
      try {
        const res = await ytClient.lookupSong(song, { usedVideoIds: used });
        if (res.youtubeId && !used.has(res.youtubeId)) {
          used.add(res.youtubeId);
          song.youtubeId = res.youtubeId;
          song.youtubeViews = Number(res.youtubeViews) || 0;
          if (res.ytTitle) song._ytTitle = res.ytTitle;
          if (res.publishDate) song._ytPublishDate = res.publishDate;
          if (res.releasedOn) song._ytReleasedOn = res.releasedOn;
          foundNew++;
        }
        ytCache.set(song.id, {
          youtubeId: song.youtubeId || null,
          youtubeViews: song.youtubeViews || 0,
          ytTitle: res.ytTitle || null,
          ytChannel: res.ytChannel || null,
          publishDate: res.publishDate || null,
          releasedOn: res.releasedOn || null
        });
      } catch (err) {
        if (err instanceof YoutubeQuotaError) {
          quotaStopped = true;
          throw err;
        }
      } finally {
        done++;
        progress.update(done, `${foundNew} matched`);
        if (done % 15 === 0 || done === todo.length) {
          await ytCache.save({ pretty: true });
        }
      }
    });
  } catch (err) {
    progress.finish(done, `${foundNew} matched`);
    await ytCache.save({ pretty: true });
    if (err instanceof YoutubeQuotaError) {
      log(`⚠️  Stopped cleanly on YouTube Data API v3 quota limit (${done}/${todo.length} checked, cache saved).`);
      log('   Resume tomorrow or re-run with `--yt-provider yt-dlp` to finish the remaining tracks.');
      return { matched: cachedHits + foundNew, total: tracks.length, quotaStopped: true };
    }
    throw err;
  }

  progress.finish(done, `${foundNew} matched`);
  await ytCache.save({ pretty: true });
  return { matched: cachedHits + foundNew, total: tracks.length, quotaStopped: false };
}

/**
 * PHASE 4: Multi-source original release year & era reconciliation.
 * Priority: Verified overrides -> earliest plausible year across
 * YouTube ("Released on:" / publishDate / title year), Apple Music country catalog,
 * and Deezer album release_date.
 */
export async function syncReleaseYearsForTracks(tracks, {
  cacheDir,
  preset,
  offline = false,
  log = console.log
}) {
  const itArtistCache = await JsonCache.load(path.join(cacheDir, 'itunes_artist_catalog.json'), {});
  const dzDateCache = await JsonCache.load(path.join(cacheDir, 'deezer_track_dates.json'), {});
  const ytCache = await JsonCache.load(path.join(cacheDir, 'youtube_matches.json'), {});
  const modernSet = buildModernArtistNormSet(preset);
  const country = preset?.country || 'BG';

  log(`Phase 4/6 — Reconciling original release years for ${tracks.length} track(s)...`);

  // Step 1: Apple Music artist-batch catalog lookup for Deezer tracks
  if (!offline) {
    const terms = [];
    const seenTerms = new Set();
    for (const s of tracks) {
      if (s.source !== 'deezer') continue;
      const term = String(s.apiArtist || s.artist || '').split(/[,&(]/)[0].trim();
      const tl = term.toLowerCase();
      if (term.length >= 2 && !seenTerms.has(tl) && !itArtistCache.has(term)) {
        seenTerms.add(tl);
        terms.push(term);
      }
    }
    if (terms.length > 0) {
      log(`  Fetching Apple Music (${country}) artist dates for ${terms.length} artist(s)...`);
      for (let i = 0; i < terms.length; i++) {
        const rows = await searchItunesCatalog(terms[i], { country, limit: 200 });
        itArtistCache.set(terms[i], rows);
        if ((i + 1) % 5 === 0 || i + 1 === terms.length) {
          await itArtistCache.save();
        }
        await sleep(750);
      }
    }
  }

  // Build iTunes title -> rows index
  const itByTitle = new Map();
  for (const rows of Object.values(itArtistCache.data || {})) {
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      const nt = nk(r.t || '');
      const na = nk(r.a || '');
      const y = Number(r.y);
      if (!nt || !na || !Number.isInteger(y) || y < preset.minYear || y > CURRENT_YEAR) continue;
      const feats = [...String(r.t || '').matchAll(FEAT_CLAUSE_RE)].map((m) => m[1]).join(' ');
      const rowArtists = feats ? nk(`${r.a} ${feats}`) : na;
      if (!itByTitle.has(nt)) itByTitle.set(nt, []);
      itByTitle.get(nt).push({ na, rowArtists, y });
    }
  }

  function artistMatches(an, target, targetWords) {
    if (an === target) return true;
    const words = an.split(' ').filter((w) => w.length >= 3 || /^\d+$/.test(w));
    return words.length > 0 && words.every((w) => targetWords.has(w));
  }

  function findItunesYear(song) {
    const minY = minPlausibleYearForSong(song, preset, modernSet);
    const tCands = [...new Set([nk(song.title || ''), nk(song.titleLatin || ''), nk(song.apiTitle || '')].filter(Boolean))];
    const leadNames = [...new Set([
      nk(String(song.artist || '').split(/[,&(]/)[0]),
      nk(String(song.artistLatin || '').split(/[,&(]/)[0]),
      nk(String(song.apiArtist || '').split(/[,&(]/)[0])
    ].filter(Boolean))];
    if (leadNames.length === 0 || tCands.length === 0) return { year: null, coMatched: false };

    const songArtists = splitArtistsNorm(song.artist || '').filter((p) => p.length >= 3);
    const coYears = [];
    const leadYears = [];

    for (const tk of tCands) {
      for (const { na, rowArtists, y } of itByTitle.get(tk) || []) {
        if (y < minY || y > CURRENT_YEAR) continue;
        const naWords = new Set(na.split(' '));
        const allWords = new Set(rowArtists.split(' '));
        const leadOk = leadNames.some((an) => artistMatches(an, na, naWords) || artistMatches(an, rowArtists, allWords));
        if (!leadOk) continue;
        if (songArtists.length >= 2) {
          const hits = songArtists.filter((sa) => artistMatches(sa, rowArtists, allWords)).length;
          if (hits >= 2) {
            coYears.push(y);
            continue;
          }
        }
        leadYears.push(y);
      }
    }
    if (coYears.length > 0) return { year: Math.min(...coYears), coMatched: true };
    if (leadYears.length > 0) return { year: Math.min(...leadYears), coMatched: false };
    return { year: null, coMatched: false };
  }

  // Step 2: Deezer /track album.release_date for tracks still lacking iTunes match or having suspicious recent fallback years
  if (!offline) {
    const dzTodo = tracks.filter((s) => {
      if (s.source !== 'deezer' || !s.deezerId) return false;
      if (dzDateCache.has(String(s.deezerId))) return false;
      const { year: itY } = findItunesYear(s);
      return !itY || [2020, 2021, CURRENT_YEAR].includes(s.year);
    });
    if (dzTodo.length > 0) {
      log(`  Checking Deezer album release dates for ${dzTodo.length} track(s)...`);
      let done = 0;
      const dzProgress = createProgressReporter(dzTodo.length, { label: 'Deezer dates', log, milestoneEvery: 50 });
      await runPool(dzTodo, 5, async (s) => {
        const res = await fetchDeezerTrackDates(s.deezerId, { minYear: preset.minYear });
        dzDateCache.set(String(s.deezerId), res);
        done++;
        dzProgress.update(done);
        if (done % 50 === 0 || done === dzTodo.length) await dzDateCache.save();
        await sleep(75);
      });
      dzProgress.finish(done);
    }
  }

  // Step 3: Reconcile earliest plausible release year
  let updated = 0;
  for (const s of tracks) {
    const oldYear = Number(s.year) || 2020;
    const minY = minPlausibleYearForSong(s, preset, modernSet);
    const overrideKey = `${s.artist}::${s.title}`;
    const overrideY = preset?.verifiedYearOverrides?.[overrideKey];

    let newYear = oldYear;
    if (Number.isInteger(overrideY)) {
      newYear = overrideY;
    } else {
      const { year: itY, coMatched } = findItunesYear(s);
      const ytRec = ytCache.get(s.id) || {};
      const ytPubStr = s._ytPublishDate || ytRec.publishDate || '';
      const ytPubRaw = /^\d{4}/.test(ytPubStr) ? Number(ytPubStr.slice(0, 4)) : null;
      const ytPubY = ytPubRaw && ytPubRaw >= minY ? ytPubRaw : null;

      const ytRelStr = s._ytReleasedOn || ytRec.releasedOn || '';
      const ytRelRaw = /^\d{4}/.test(ytRelStr) ? Number(ytRelStr.slice(0, 4)) : null;
      const ytRelY = ytRelRaw && ytRelRaw >= minY ? ytRelRaw : null;

      const ytTitle = s._ytTitle || ytRec.ytTitle || '';
      const ytTitleY = extractTitleYear(s, ytTitle, minY, ytPubRaw || CURRENT_YEAR);

      const dzRec = dzDateCache.get(String(s.deezerId || '')) || {};
      const dzAlbY = dzRec.albumYear && dzRec.albumYear >= minY ? dzRec.albumYear : null;

      const cands = [];
      if (itY) cands.push(itY);
      if (ytTitleY) cands.push(ytTitleY);
      if (ytRelY) cands.push(ytRelY);
      if (ytPubY) cands.push(ytPubY);

      if (s.source === 'itunes') {
        cands.push(oldYear);
        newYear = Math.min(...cands);
      } else if (cands.length > 0) {
        if (dzAlbY && dzAlbY <= CURRENT_YEAR - 1) cands.push(dzAlbY);
        if (!coMatched && oldYear <= 2018 && oldYear >= minY) cands.push(oldYear);
        newYear = Math.min(...cands);
      } else if (dzAlbY) {
        newYear = dzAlbY;
      }
    }

    newYear = Math.max(preset.minYear, Math.min(CURRENT_YEAR, Math.floor(newYear)));
    const newEra = eraFromYear(newYear);
    if (newYear !== oldYear || s.era !== newEra) {
      if (newYear !== oldYear) updated++;
      s.year = newYear;
      s.era = newEra;
    }
  }

  log(`  Release years updated: ${updated}/${tracks.length}`);
  return { updated };
}

/**
 * PHASE 5: Cyrillic title normalization for Latin-spelled Bulgarian tracks.
 * Preserves original Latin spelling in `titleLatin` and `searchAliases`.
 */
export async function normalizeCyrillicForTracks(tracks, { cacheDir, preset, log = console.log }) {
  if (!preset?.enableCyrillicNormalization) {
    log('Phase 5/6 — Cyrillic normalization skipped (disabled in active preset).');
    return { converted: 0, changes: [] };
  }

  const ytCache = await JsonCache.load(path.join(cacheDir, 'youtube_matches.json'), {});
  const itArtistCache = await JsonCache.load(path.join(cacheDir, 'itunes_artist_catalog.json'), {});

  // Build Apple Music Cyrillic index
  const itCyrByNk = new Map();
  for (const rows of Object.values(itArtistCache.data || {})) {
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      const t = r.t || '';
      const a = r.a || '';
      if (hasCyrillic(t) && !hasLatin(t.replace(/\b[IVX]+\b/g, ''))) {
        const tn = nk(t);
        const an = nk(a);
        if (tn && an) {
          if (!itCyrByNk.has(tn)) itCyrByNk.set(tn, []);
          itCyrByNk.get(tn).push({ an, title: t.trim() });
        }
      }
    }
  }

  const changes = [];
  for (const s of tracks) {
    const orig = String(s.title || '');
    if (hasCyrillic(orig) || !hasLatin(orig)) continue;

    let newCyr = null;
    let source = null;

    const curatedKey = `${s.artist}::${orig}`;
    if (preset.curatedCyrillicTitles?.[curatedKey]) {
      newCyr = preset.curatedCyrillicTitles[curatedKey];
      source = 'curated';
    } else if (!isLikelyEnglishOrForeign(orig, preset)) {
      const origN = nk(orig);
      const artToks = nk(`${s.artist || ''} ${s.artistLatin || ''}`).split(' ').filter((w) => w.length >= 4);
      for (const { an, title: itTitle } of itCyrByNk.get(origN) || []) {
        if (artToks.some((w) => an.includes(w))) {
          const cleanIt = itTitle.replace(/\s*\(.*?\)\s*$/, '').trim();
          if (cleanIt && hasCyrillic(cleanIt)) {
            newCyr = cleanIt;
            source = 'itunes';
            break;
          }
        }
      }

      if (!newCyr) {
        const ytTitle = s._ytTitle || ytCache.get(s.id)?.ytTitle || '';
        const artistLead = String(s.artist || '').split(',')[0].trim();
        const cands = extractCyrillicCandidatesFromYt(ytTitle, orig, artistLead);
        if (cands.length > 0) {
          newCyr = cands[0].title;
          source = `yt(${cands[0].ratio.toFixed(2)})`;
        }
      }
    }

    if (newCyr && newCyr !== orig) {
      const featMatch = orig.match(/(\s*\((?:feat\.|ft\.)\s+[^)]+\))\s*$/i);
      if (featMatch && !/\b(?:feat|ft)\./i.test(newCyr)) {
        newCyr = `${newCyr}${featMatch[1]}`;
      }
      s.title = newCyr;
      if (!s.titleLatin || hasCyrillic(s.titleLatin)) {
        s.titleLatin = orig;
      }
      const al = s.searchAliases || '';
      if (!al.toLowerCase().includes(orig.toLowerCase())) {
        s.searchAliases = `${al} ${orig}`.trim();
      }
      changes.push({ id: s.id, artist: s.artist, from: orig, to: newCyr, source });
    }
  }

  log(`Phase 5/6 — Cyrillic title normalization: ${changes.length} title(s) restored.`);
  return { converted: changes.length, changes };
}

function stripInternalFields(song) {
  const out = {};
  for (const [k, v] of Object.entries(song)) {
    if (!k.startsWith('_')) out[k] = v;
  }
  return out;
}

/**
 * PHASE 6: Merge staged tracks into catalog with strict YouTube quarantine,
 * deduplication, difficulty calibration, and validation.
 */
export async function mergeIntoCatalog(existingSongs, stagedTracks, {
  preset,
  allowMissingYoutube = false,
  skipCalibrate = false,
  cacheDir,
  log = console.log
}) {
  const exIds = new Set(existingSongs.map((s) => s.id));
  const exDz = new Set(existingSongs.map((s) => s.deezerId).filter(Boolean));
  const exIt = new Set(existingSongs.map((s) => s.itunesId).filter(Boolean));
  const exYt = new Set(existingSongs.map((s) => s.youtubeId).filter(Boolean));
  const exPairs = new Set(existingSongs.map((s) => `${nk(String(s.artist || '').split(',')[0])}::${nk(s.title || '')}`));

  const added = [];
  const skippedDupes = [];
  const quarantined = [];

  for (const s of stagedTracks) {
    if (isArtistExcluded(s.artist, preset)) {
      skippedDupes.push({ ...s, _skipReason: 'excluded_artist' });
      continue;
    }
    if (exIds.has(s.id) || (s.deezerId && exDz.has(s.deezerId)) || (s.itunesId && exIt.has(s.itunesId))) {
      skippedDupes.push({ ...s, _skipReason: 'duplicate_id' });
      continue;
    }
    const pairKey = `${nk(String(s.artist || '').split(',')[0])}::${nk(s.title || '')}`;
    if (exPairs.has(pairKey)) {
      skippedDupes.push({ ...s, _skipReason: 'duplicate_title_artist' });
      continue;
    }

    const hasValidYt = typeof s.youtubeId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(s.youtubeId) && !exYt.has(s.youtubeId);
    if (!hasValidYt && !allowMissingYoutube) {
      quarantined.push(stripInternalFields(s));
      continue;
    }

    const clean = stripInternalFields(s);
    clean.era = eraFromYear(clean.year);
    added.push(clean);
    exIds.add(clean.id);
    if (clean.deezerId) exDz.add(clean.deezerId);
    if (clean.itunesId) exIt.add(clean.itunesId);
    if (clean.youtubeId) exYt.add(clean.youtubeId);
    exPairs.add(pairKey);
  }

  if (quarantined.length > 0) {
    const qPath = path.join(cacheDir, 'unmatched.json');
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(qPath, JSON.stringify(quarantined, null, 2) + '\n', 'utf8');
    log(`  ⚠️  Quarantined ${quarantined.length} track(s) without verified unique YouTube ID -> ${qPath}`);
  }

  const merged = [...existingSongs, ...added];
  const touchedGenres = [...new Set(added.map((s) => s.genre))];
  if (!skipCalibrate && touchedGenres.length > 0) {
    calibrateDifficulties(merged, { preset, genres: touchedGenres });
  }

  return { merged, added, skippedDupes, quarantined };
}

/**
 * Full end-to-end pipeline for `add-artist` and `import`.
 */
export async function runAddPipeline(seeds, {
  catalogPath,
  cacheDir,
  preset,
  ytProvider = 'auto',
  youtubeApiKey = process.env.YOUTUBE_API_KEY || '',
  ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp',
  concurrency = 4,
  dryRun = false,
  refresh = false,
  allowMissingYoutube = false,
  skipYoutube = false,
  skipYears = false,
  skipNormalize = false,
  skipCalibrate = false,
  skipValidate = false,
  onlyPhase = null,
  pickCandidate = null,
  maxBackups = 20,
  log = console.log
}) {
  const existingSongs = await readCatalog(catalogPath, { createIfMissing: true });
  const { resolvedMap, ambiguous } = await resolveArtists(seeds, {
    cacheDir,
    preset,
    refresh,
    pickCandidate,
    log
  });
  if (onlyPhase === 'resolve') {
    return { phase: 'resolve', resolvedCount: Object.keys(resolvedMap).length, ambiguous };
  }

  const staged = await fetchTracksForSeeds(seeds, resolvedMap, existingSongs, {
    cacheDir,
    preset,
    log
  });
  const stagedPath = path.join(cacheDir, 'staged_tracks.json');
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(stagedPath, JSON.stringify(staged, null, 2) + '\n', 'utf8');

  if (onlyPhase === 'fetch') {
    log(`Staged ${staged.length} track(s) -> ${stagedPath}`);
    return { phase: 'fetch', stagedCount: staged.length, stagedPath };
  }

  if (staged.length === 0) {
    log('\nNo new tracks found to add (all fetched tracks are already in the catalog or filtered out).');
    return { added: [], quarantined: [], skippedDupes: [], dryRun };
  }

  if (!skipYoutube) {
    const ytClient = await createYoutubeClient({
      provider: ytProvider,
      apiKey: youtubeApiKey,
      ytDlpBin,
      preset,
      log
    });
    const usedVideoIds = new Set(existingSongs.map((s) => s.youtubeId).filter(Boolean));
    const ytRes = await enrichYoutubeForTracks(staged, {
      usedVideoIds,
      ytClient,
      cacheDir,
      refresh,
      concurrency,
      log
    });
    await fs.writeFile(stagedPath, JSON.stringify(staged, null, 2) + '\n', 'utf8');
    if (onlyPhase === 'youtube' || ytRes.quotaStopped) {
      return { phase: 'youtube', ...ytRes, stagedPath };
    }
  } else {
    log('Phase 3/6 — YouTube enrichment skipped (--skip-youtube).');
  }

  if (!skipYears) {
    await syncReleaseYearsForTracks(staged, { cacheDir, preset, offline: false, log });
  } else {
    log('Phase 4/6 — Release year sync skipped (--skip-years).');
  }

  if (!skipNormalize) {
    await normalizeCyrillicForTracks(staged, { cacheDir, preset, log });
  } else {
    log('Phase 5/6 — Cyrillic normalization skipped (--skip-normalize).');
  }

  log('Phase 6/6 — Merging, calibrating difficulty tiers, and validating...');
  const { merged, added, skippedDupes, quarantined } = await mergeIntoCatalog(existingSongs, staged, {
    preset,
    allowMissingYoutube: allowMissingYoutube || skipYoutube,
    skipCalibrate,
    cacheDir,
    log
  });

  if (!skipValidate) {
    const validation = validateCatalogOffline(merged);
    log(`  Validation check: ${validation.errors.length} error(s), ${validation.warnings.length} warning(s).`);
    if (validation.errors.length > 0) {
      for (const e of validation.errors.slice(0, 10)) {
        log(`    [ERROR/${e.check}] ${e.msg}`);
      }
    }
  }

  if (dryRun) {
    log(`\n[DRY RUN] Would add ${added.length} track(s) (skipped dupes=${skippedDupes.length}, quarantined=${quarantined.length}). No changes written to ${catalogPath}.`);
    for (const s of added.slice(0, 25)) {
      log(`  + [${s.genre} D${s.difficulty} ${s.year}] ${s.artist} — ${s.title} (yt=${s.youtubeId || 'NONE'}, views=${(s.youtubeViews || 0).toLocaleString('en-US')})`);
    }
    if (added.length > 25) log(`  ... and ${added.length - 25} more`);
    return { added, skippedDupes, quarantined, dryRun: true };
  }

  if (added.length > 0) {
    const backupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
    if (backupPath) log(`  Backup saved -> ${backupPath}`);
    await writeCatalogAtomic(catalogPath, merged);
    log(`\n✅ Added ${added.length} track(s) to ${catalogPath} (catalog total: ${merged.length}).`);
  } else {
    log('\nNo qualifying tracks to merge (see .cache/catalog/unmatched.json if tracks lacked YouTube matches).');
  }

  return { added, skippedDupes, quarantined, total: merged.length, dryRun: false };
}
