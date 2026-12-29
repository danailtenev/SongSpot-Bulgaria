import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPreset } from '../scripts/catalog/config.mjs';
import {
  buildArtistDisplay,
  eraFromYear,
  extractCyrillicCandidatesFromYt,
  extractSequelNums,
  isArtistExcluded,
  isCleanTitle,
  isLikelyEnglishOrForeign,
  isRegionValidated,
  normBg,
  translit
} from '../scripts/catalog/text.mjs';
import { loadArtistSeedsFile, normalizeArtistSeed } from '../scripts/catalog/seeds.mjs';
import {
  buildYoutubeQueries,
  createYoutubeClient,
  extractTopicReleasedOn,
  extractYoutubeIdsFromText,
  parseIso8601DurationSeconds,
  parseYoutubeVideoId,
  scoreYoutubeEntry,
  searchYoutubeDataApi,
  YoutubeQuotaError
} from '../scripts/catalog/providers/youtube.mjs';
import { parseDeezerTrackId } from '../scripts/catalog/providers/deezer.mjs';
import { parseItunesTrackId } from '../scripts/catalog/providers/itunes.mjs';
import { loadDotEnv, parseEnvContent } from '../scripts/catalog/env.mjs';
import {
  backupCatalog,
  createProgressReporter,
  flushAllCaches,
  JsonCache,
  listCatalogBackups,
  restoreCatalogBackup,
  writeCatalogAtomic
} from '../scripts/catalog/http.mjs';
import {
  addSingleTrack,
  editCatalogTrack,
  removeCatalogTracks,
  reviewUnmatchedSession,
  runDoctor,
  searchCatalogTracks,
  triageReportsSession
} from '../scripts/catalog/curation.mjs';
import {
  mergeIntoCatalog,
  normalizeCyrillicForTracks,
  syncReleaseYearsForTracks
} from '../scripts/catalog/pipeline.mjs';
import { parseCliArgs } from '../scripts/catalog.mjs';
import { validateCatalogOffline } from '../scripts/validate_catalog.mjs';
import { makeTestPreset, makeTestSongs } from './fixtures.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const EXAMPLES_DIR = path.join(ROOT_DIR, 'scripts', 'catalog', 'examples');

test('catalog presets & case-aware transliteration', async () => {
  // Schema-only smoke check on built-in presets (independent of artist curation edits)
  const bg = await loadPreset('bg');
  assert.equal(bg.id, 'bg');
  assert.ok(Array.isArray(bg.genres) && bg.genres.length > 0);
  assert.ok(Array.isArray(bg.excludedArtists));
  assert.equal(bg.difficultyRules.quantiles.length, 5);

  const generic = await loadPreset('generic');
  assert.equal(generic.id, 'generic');
  assert.equal(generic.enableCyrillicNormalization, false);

  assert.equal(translit('ЦЕНТЪРА'), 'TSENTARA');
  assert.equal(translit('Центъра'), 'Tsentara');
  assert.equal(translit('ЩУРЦИТЕ'), 'SHTURTSITE');
  assert.equal(translit('Щурците'), 'Shturtsite');
  assert.equal(translit('БОЕЦ'), 'BOETS');
  assert.equal(translit('Боец'), 'Boets');
  assert.equal(translit('БАЩА ВИ!'), 'BASHTA VI!');
});

test('catalog text filters, sequels, excluded artists & regional anti-homonym rules', async () => {
  const preset = makeTestPreset();

  assert.equal(eraFromYear(1999), 'classic');
  assert.equal(eraFromYear(2005), '2000s');
  assert.equal(eraFromYear(2015), '2010s');
  assert.equal(eraFromYear(2024), '2020s');
  assert.equal(normBg('V:RGO'), 'virgo');
  assert.equal(normBg('Щурците'), 'sturcite');

  assert.deepEqual([...extractSequelNums('Аркада 2')], ['2']);
  assert.deepEqual([...extractSequelNums('100 Kila - Моята песен')], []);
  assert.deepEqual([...extractSequelNums('LOGO 5 - Трак')], []);
  assert.deepEqual([...extractSequelNums('Част III')], ['3']);

  assert.equal(isCleanTitle('Клетва'), true);
  assert.equal(isCleanTitle('Клетва (Karaoke)'), false);
  assert.equal(isCleanTitle('Клетва (Instrumental)'), false);
  assert.equal(isCleanTitle('Клетва (Instrumental)', { allowInstrumental: true }), true);

  assert.equal(isArtistExcluded('Блокиран Изпълнител', preset), true);
  assert.equal(isArtistExcluded('Blocked Artist', preset), true);
  assert.equal(isArtistExcluded('Позволен Изпълнител', preset), false);

  const homonymSeed = normalizeArtistSeed({ name: 'Homonym', genre: 'pop', strictRegion: true }, { preset });
  assert.equal(isRegionValidated(homonymSeed, { title: 'Foreign Hit', album: 'Foreign Album', label: 'Foreign Trap Records', contribs: ['Homonym'] }, preset), false);
  assert.equal(isRegionValidated(homonymSeed, { title: 'Local Hit', album: 'Local Album', label: 'Test Regional Records', contribs: ['Homonym'] }, preset), true);

  const { artist, artistLatin } = buildArtistDisplay(
    normalizeArtistSeed({ name: 'Тестов Артист', latin: 'Testov Artist', genre: 'pop' }, { preset }),
    ['Тестов Артист', 'Гост Певец', 'Testov Artist']
  );
  assert.equal(artist, 'Тестов Артист, Гост Певец');
  assert.equal(artistLatin, 'Testov Artist, Gost Pevets');
});

test('catalog seed loaders (JSON, CSV, TXT) & CLI flag parser', async () => {
  const preset = makeTestPreset();

  const jsonSeeds = await loadArtistSeedsFile(path.join(EXAMPLES_DIR, 'artists.example.json'), { preset });
  assert.equal(jsonSeeds.length, 3);
  assert.equal(jsonSeeds[0].display, 'Графа');
  assert.equal(jsonSeeds[1].strictRegion, true);

  const csvSeeds = await loadArtistSeedsFile(path.join(EXAMPLES_DIR, 'artists.example.csv'), { preset });
  assert.equal(csvSeeds.length, 3);
  assert.equal(csvSeeds[0].anchors.length, 3);
  assert.equal(csvSeeds[2].genre, 'rock');

  const txtSeeds = await loadArtistSeedsFile(path.join(EXAMPLES_DIR, 'artists.example.txt'), { preset });
  assert.equal(txtSeeds.length, 3);
  assert.equal(txtSeeds[0].cap, 25);
  assert.equal(txtSeeds[2].anchors.length, 0);

  assert.throws(() => normalizeArtistSeed({ name: 'Test', genre: 'invalidgenre' }, { preset }), /unknown genre/i);

  const parsed = parseCliArgs(['add-artist', '--name', 'Графа', '--genre=pop', '--dry-run', '--yt-provider', 'youtube-api']);
  assert.equal(parsed.command, 'add-artist');
  assert.equal(parsed.flags.name, 'Графа');
  assert.equal(parsed.flags.genre, 'pop');
  assert.equal(parsed.flags['dry-run'], true);
  assert.equal(parsed.flags['yt-provider'], 'youtube-api');
});

test('youtube provider: v3 scoring, Google Cloud API v3 batching, and quotaExceeded detection', async () => {
  const preset = makeTestPreset();
  assert.equal(parseIso8601DurationSeconds('PT3M42S'), 222);
  assert.equal(extractTopicReleasedOn('Auto-generated\nReleased on: 2017-06-14'), '2017-06-14');

  const song = {
    id: 'bg-dz-1',
    artist: 'Тестов Артист',
    artistLatin: 'Testov Artist',
    apiArtist: 'Testov Artist',
    title: 'Невидим',
    titleLatin: 'Nevidim',
    apiTitle: 'Невидим'
  };

  const good = scoreYoutubeEntry(
    song,
    { id: 'abcdefghijk', title: 'Тестов Артист - Невидим (Official Video)', channel: 'Test Regional Records', duration: 230, view_count: 4_500_000, description: 'Released on: 2010-05-01', publishDate: '2010-05-02' },
    { preset }
  );
  assert.ok(good && good.videoId === 'abcdefghijk' && good.releasedOn === '2010-05-01');
  assert.equal(scoreYoutubeEntry(song, { id: '12345678901', title: 'Тестов Артист - Невидим Karaoke', channel: 'Karaoke Channel', duration: 220, view_count: 50000 }, { preset }), null);
  assert.equal(scoreYoutubeEntry(song, { id: '12345678902', title: 'Тестов Артист - Невидим 2', channel: 'Test Regional Records', duration: 220, view_count: 50000 }, { preset }), null);

  const queries = buildYoutubeQueries({ artist: 'Demo Unit', title: 'Дим', apiArtist: 'Demo Unit' }, preset);
  assert.ok(queries.some((q) => q.includes('alpha beta')));

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/youtube/v3/search')) {
        return new Response(JSON.stringify({ items: [{ id: { videoId: 'dQw4w9WgXcQ' }, snippet: { title: 'Тестов Артист - Невидим' } }] }), { status: 200 });
      }
      if (String(url).includes('/youtube/v3/videos')) {
        return new Response(JSON.stringify({
          items: [{
            id: 'dQw4w9WgXcQ',
            snippet: { title: 'Тестов Артист - Невидим', channelTitle: 'Test Regional Records', publishedAt: '2010-05-02T10:00:00Z', description: 'Released on: 2010-05-01' },
            statistics: { viewCount: '4500123' },
            contentDetails: { duration: 'PT3M50S' }
          }]
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };
    const entries = await searchYoutubeDataApi('Тестов Артист Невидим', 5, { apiKey: 'FAKE_KEY' });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].view_count, 4500123);
    assert.equal(entries[0].duration, 230);

    globalThis.fetch = async () => new Response(JSON.stringify({ error: { errors: [{ reason: 'quotaExceeded' }] } }), { status: 403 });
    await assert.rejects(() => searchYoutubeDataApi('test', 5, { apiKey: 'FAKE_KEY' }), YoutubeQuotaError);
  } finally {
    globalThis.fetch = origFetch;
  }

  await assert.rejects(() => createYoutubeClient({ provider: 'youtube-api', apiKey: '', preset }), /YOUTUBE_API_KEY/);
  await assert.rejects(() => createYoutubeClient({ provider: 'yt-dlp', ytDlpBin: '/nonexistent/yt-dlp-xyz', preset }), /not found/i);
});

test('catalog pipeline: merge quarantine, difficulty calibration, Cyrillic normalization & year sync', async () => {
  const preset = makeTestPreset();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'songspot-catalog-test-'));

  try {
    const staged = [];
    for (let i = 0; i < 30; i++) {
      staged.push({
        id: `bg-dz-${1000 + i}`,
        source: 'deezer',
        itunesId: null,
        deezerId: 1000 + i,
        title: `Песен ${i}`,
        titleLatin: `Pesen ${i}`,
        apiTitle: `Песен ${i}`,
        artist: `Артист ${i}`,
        artistLatin: `Artist ${i}`,
        apiArtist: `Artist ${i}`,
        album: `Албум ${i}`,
        year: 2000 + (i % 25),
        era: eraFromYear(2000 + (i % 25)),
        genre: i < 20 ? 'pop' : 'rap',
        difficulty: 3,
        previewUrl: null,
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/abc/1000x1000.jpg',
        listenUrl: `https://www.deezer.com/track/${1000 + i}`,
        searchAliases: `Artist ${i}`,
        youtubeId: `Vid${String(i).padStart(8, '0')}`,
        youtubeViews: i < 20 ? (20 - i) * 100_000 : [4_000_000, 1_500_000, 500_000, 100_000, 10_000, 5_000_000, 2_000_000, 300_000, 60_000, 5_000][i - 20]
      });
    }
    staged.push({ ...staged[0], id: 'bg-dz-99999', deezerId: 99999, title: 'Без YouTube', youtubeId: null, youtubeViews: 0 });
    staged.push({ ...staged[0], id: 'bg-dz-88888', deezerId: 88888, artist: 'Блокиран Изпълнител', artistLatin: 'Blocked Artist', title: 'Блокирана', youtubeId: 'BlockedVid1' });

    const { merged, added, quarantined, skippedDupes } = await mergeIntoCatalog([], staged, {
      preset,
      allowMissingYoutube: false,
      cacheDir: tmpDir,
      log: () => {}
    });
    assert.equal(added.length, 30);
    assert.equal(quarantined.length, 1);
    assert.equal(skippedDupes.length, 1);

    const validation = validateCatalogOffline(merged);
    assert.equal(validation.errors.length, 0);

    // Cyrillic normalization
    assert.equal(isLikelyEnglishOrForeign('Drama Queen', preset), true);
    assert.equal(extractCyrillicCandidatesFromYt('Тестов Артист - НЕВИДИМ (Official Video 2010)', 'Nevidim', 'Тестов Артист')[0]?.title, 'Невидим');
    const normTracks = [
      { id: 'n1', artist: 'Тестова Банда', artistLatin: 'Testova Banda', title: 'Shokolad', titleLatin: 'Shokolad', searchAliases: 'Testova Banda' },
      { id: 'n2', artist: 'Тестов Артист', artistLatin: 'Testov Artist', title: 'Drama Queen', titleLatin: 'Drama Queen', searchAliases: 'Testov Artist', _ytTitle: 'Тестов Артист - Драма Куин' },
      { id: 'n3', artist: 'Тестов Артист', artistLatin: 'Testov Artist', title: 'Nevidim (feat. Guest)', titleLatin: 'Nevidim (feat. Guest)', searchAliases: 'Testov Artist', _ytTitle: 'Тестов Артист - НЕВИДИМ (Official Video)' }
    ];
    const normRes = await normalizeCyrillicForTracks(normTracks, { cacheDir: tmpDir, preset, log: () => {} });
    assert.equal(normRes.converted, 2);
    assert.equal(normTracks[0].title, 'Шоколад');
    assert.equal(normTracks[1].title, 'Drama Queen');
    assert.equal(normTracks[2].title, 'Невидим (feat. Guest)');

    // Release year sync (offline cache-only)
    const yrTracks = [
      { id: 'y1', source: 'deezer', artist: 'Тестов Артист', artistLatin: 'Testov Artist', title: 'Лунен сън', genre: 'pop', year: 2020, era: '2020s' },
      { id: 'y2', source: 'deezer', artist: 'Артист Б', artistLatin: 'Artist B', title: 'Thunder', genre: 'pop', year: 2025, era: '2020s', _ytReleasedOn: '2021-07-02' },
      { id: 'y3', source: 'deezer', artist: 'Артист В', artistLatin: 'Artist V', title: 'OldSample', genre: 'rap', year: 2022, era: '2020s', _ytTitle: 'Артист В - OldSample (1998 tribute)' }
    ];
    await syncReleaseYearsForTracks(yrTracks, { cacheDir: tmpDir, preset, offline: true, log: () => {} });
    assert.equal(yrTracks[0].year, 2001);
    assert.equal(yrTracks[1].year, 2021);
    assert.equal(yrTracks[2].year, 2022);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('catalog helpers: .env loader, URL/ID parsers, backup pruning/rollback, progress & cache flush', async () => {
  const parsed = parseEnvContent('# comment\nexport FOO=bar # inline\nQUOTED="hello\\nworld"\nSINGLE=\'abc\'\n');
  assert.deepEqual(parsed, { FOO: 'bar', QUOTED: 'hello\nworld', SINGLE: 'abc' });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'songspot-env-bak-test-'));
  try {
    await fs.writeFile(path.join(tmpDir, '.env'), 'YOUTUBE_API_KEY=from_file\nEXISTING_VAR=from_file\n', 'utf8');
    const targetEnv = { EXISTING_VAR: 'from_shell' };
    const envRes = await loadDotEnv(tmpDir, { targetEnv });
    assert.equal(envRes.loaded, true);
    assert.equal(targetEnv.YOUTUBE_API_KEY, 'from_file');
    assert.equal(targetEnv.EXISTING_VAR, 'from_shell');

    // URL & ID parsers
    assert.equal(parseDeezerTrackId('https://www.deezer.com/bg/track/1488711212?utm=1'), 1488711212);
    assert.equal(parseDeezerTrackId('1488711212'), 1488711212);
    assert.equal(parseItunesTrackId('https://music.apple.com/bg/album/demo/11111?i=222222'), 222222);
    assert.equal(parseItunesTrackId('https://music.apple.com/bg/song/demo/333333'), 333333);
    assert.equal(parseYoutubeVideoId('https://youtu.be/3ecFR1dc3AA?t=10'), '3ecFR1dc3AA');
    assert.equal(parseYoutubeVideoId('https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD'), 'dQw4w9WgXcQ');
    assert.equal(parseYoutubeVideoId('https://www.youtube.com/shorts/abcdefghijk'), 'abcdefghijk');
    assert.deepEqual(extractYoutubeIdsFromText('Try https://youtu.be/3ecFR1dc3AA or https://youtube.com/watch?v=dQw4w9WgXcQ'), ['3ecFR1dc3AA', 'dQw4w9WgXcQ']);

    // Backup pruning + reversible rollback
    const catPath = path.join(tmpDir, 'songs.json');
    const cacheDir = path.join(tmpDir, 'cache');
    await writeCatalogAtomic(catPath, [{ id: 'v1' }]);
    const b1 = await backupCatalog(catPath, cacheDir, { maxBackups: 2 });
    await new Promise((r) => setTimeout(r, 15));
    await writeCatalogAtomic(catPath, [{ id: 'v1' }, { id: 'v2' }]);
    await backupCatalog(catPath, cacheDir, { maxBackups: 2 });
    await new Promise((r) => setTimeout(r, 15));
    await writeCatalogAtomic(catPath, [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }]);
    await backupCatalog(catPath, cacheDir, { maxBackups: 2 });

    const backups = await listCatalogBackups(catPath, cacheDir, { includeTrackCount: true });
    assert.equal(backups.length, 2, 'Expected backup pruning to retain at most 2 backups');
    assert.ok(b1 && !backups.some((b) => b.path === b1), 'Oldest backup should be pruned');

    const restored = await restoreCatalogBackup(catPath, backups[1].name, cacheDir, { maxBackups: 5 });
    assert.equal(restored.trackCount, 2);
    assert.ok(restored.safetyBackupPath);
    const afterRestore = JSON.parse(await fs.readFile(catPath, 'utf8'));
    assert.equal(afterRestore.length, 2);

    // Dirty cache flush + non-TTY progress reporter
    const cache = await JsonCache.load(path.join(cacheDir, 'flush_test.json'), {});
    cache.set('k', 42);
    const flushed = await flushAllCaches();
    assert.ok(flushed >= 1);
    cache.dispose();
    const diskCache = JSON.parse(await fs.readFile(path.join(cacheDir, 'flush_test.json'), 'utf8'));
    assert.equal(diskCache.k, 42);

    const lines = [];
    const prog = createProgressReporter(4, { label: 'Test', stream: { isTTY: false }, log: (l) => lines.push(l), milestoneEvery: 2 });
    prog.update(2, 'ok');
    prog.finish(4, 'done');
    assert.equal(lines.length, 2);
    assert.ok(lines[1].includes('4/4 (100%)'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('catalog curation: search, edit (with YT hydration & collision guard), remove (with optional --exclude) & add-track', async () => {
  const preset = makeTestPreset();
  const songs = makeTestSongs();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'songspot-curation-test-'));

  try {
    // 1. Search (Cyrillic, shlyokavitsa, genre filter)
    const s1 = searchCatalogTracks(songs, { query: 'bqla roza' });
    assert.equal(s1.totalMatches, 1);
    assert.equal(s1.tracks[0].title, 'Бяла роза');

    const s2 = searchCatalogTracks(songs, { genre: 'rock', difficulty: 1 });
    assert.ok(s2.totalMatches >= 1 && s2.tracks.every((t) => t.genre === 'rock' && t.difficulty === 1));

    // 2. Edit with YouTube auto-hydration + collision protection
    const targetId = songs[0].id;
    const edited = await editCatalogTrack(
      songs,
      targetId,
      { title: 'Бяла Роза (Класика)', youtube: 'https://youtu.be/NewVidId123' },
      {
        preset,
        hydrateYoutubeFn: async (vid) => ({
          youtubeId: vid,
          youtubeViews: 12_345_678,
          releasedOn: '1996-03-10',
          publishDate: '2012-01-01'
        })
      }
    );
    assert.equal(edited.track.titleLatin, 'Byala Roza (Klasika)');
    assert.equal(edited.track.youtubeId, 'NewVidId123');
    assert.equal(edited.track.youtubeViews, 12_345_678);
    assert.equal(edited.track.year, 1996);
    assert.equal(edited.track.era, 'classic');

    await assert.rejects(
      () => editCatalogTrack(songs, songs[1].id, { youtube: 'NewVidId123' }, { preset, noFetch: true }),
      /already used/i
    );

    // 3. Remove by artist WITHOUT touching preset, then WITH excludeArtist=true
    const presetPath = path.join(tmpDir, 'preset.json');
    await fs.writeFile(presetPath, JSON.stringify({ id: 'bg', excludedArtists: [] }, null, 2), 'utf8');

    const remNoExclude = await removeCatalogTracks(songs, {
      artist: 'Слави Трифонов',
      preset,
      presetPath,
      excludeArtist: false
    });
    assert.equal(remNoExclude.removed.length, 1);
    assert.equal(remNoExclude.excludedAdded.length, 0);
    assert.deepEqual(JSON.parse(await fs.readFile(presetPath, 'utf8')).excludedArtists, []);

    const remWithExclude = await removeCatalogTracks(remNoExclude.kept, {
      artist: 'Калин Вельов',
      preset,
      presetPath,
      excludeArtist: true
    });
    assert.equal(remWithExclude.removed.length, 1);
    assert.ok(remWithExclude.excludedAdded.includes('калин вельов'));
    const updatedPreset = JSON.parse(await fs.readFile(presetPath, 'utf8'));
    assert.ok(updatedPreset.excludedArtists.includes('калин вельов'));

    // 4. Single-track add via Deezer URL + pinned YouTube URL hydration
    const addRes = await addSingleTrack(remWithExclude.kept, {
      url: 'https://www.deezer.com/track/555666777',
      genre: 'pop',
      youtube: 'https://youtu.be/SingleTrk01',
      preset,
      cacheDir: tmpDir,
      skipYears: true,
      skipNormalize: true,
      fetchDeezerByIdFn: async (id) => ({
        source: 'deezer',
        deezerId: id,
        itunesId: null,
        rawTitle: 'Нова Песен',
        title: 'Нова Песен',
        apiArtist: 'Нов Изпълнител',
        contribs: ['Нов Изпълнител'],
        album: 'Дебют',
        year: 2024,
        hasPreview: true,
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/x/1000x1000.jpg',
        listenUrl: `https://www.deezer.com/track/${id}`
      }),
      hydrateYoutubeFn: async (vid) => ({
        youtubeId: vid,
        youtubeViews: 4_200_000,
        releasedOn: '2023-06-15',
        publishDate: '2023-06-16'
      }),
      log: () => {}
    });
    assert.equal(addRes.added.length, 1);
    assert.equal(addRes.added[0].id, 'bg-dz-555666777');
    assert.equal(addRes.added[0].youtubeId, 'SingleTrk01');
    assert.equal(addRes.added[0].youtubeViews, 4_200_000);
    assert.equal(addRes.added[0].year, 2023);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('catalog interactive sessions: triage-reports, review-unmatched & doctor diagnostics', async () => {
  const preset = makeTestPreset();
  const songs = makeTestSongs();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'songspot-triage-test-'));

  try {
    const catPath = path.join(tmpDir, 'songs.json');
    const cacheDir = path.join(tmpDir, 'cache');
    const reportsPath = path.join(tmpDir, 'reports.jsonl');
    const processedPath = path.join(tmpDir, 'reports.processed.jsonl');
    const unmatchedPath = path.join(cacheDir, 'unmatched.json');
    await writeCatalogAtomic(catPath, songs);

    // 1. Triage reports: apply user's YT link on #1, edit year on #2, skip #3
    const reports = [
      { ts: '2026-12-29T01:00:00Z', songId: songs[0].id, artist: songs[0].artist, title: songs[0].title, reason: 'wrong_youtube', note: 'Use https://youtu.be/FixedYtId01' },
      { ts: '2026-12-29T02:00:00Z', songId: songs[1].id, artist: songs[1].artist, title: songs[1].title, reason: 'wrong_date', note: 'Released in 2015' },
      { ts: '2026-12-29T03:00:00Z', songId: songs[2].id, artist: songs[2].artist, title: songs[2].title, reason: 'wrong_genre', note: '' }
    ];
    await fs.writeFile(reportsPath, reports.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const triageAnswers = ['a', 'd', '2015', 's'];
    let tIdx = 0;
    const tRes = await triageReportsSession({
      catalogPath: catPath,
      reportsPath,
      processedPath,
      cacheDir,
      preset,
      ask: async () => triageAnswers[tIdx++] ?? 's',
      hydrateYoutubeFn: async (vid) => ({ youtubeId: vid, youtubeViews: 8_888_888, releasedOn: '1997-05-01' }),
      log: () => {}
    });
    assert.equal(tRes.processedCount, 2);
    assert.equal(tRes.remainingCount, 1);
    assert.equal(tRes.modifiedCount, 2);

    const updatedSongs = JSON.parse(await fs.readFile(catPath, 'utf8'));
    assert.equal(updatedSongs.find((s) => s.id === songs[0].id).youtubeId, 'FixedYtId01');
    assert.equal(updatedSongs.find((s) => s.id === songs[1].id).year, 2015);
    const remainingLines = (await fs.readFile(reportsPath, 'utf8')).trim().split('\n').filter(Boolean);
    const processedLines = (await fs.readFile(processedPath, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(remainingLines.length, 1);
    assert.equal(processedLines.length, 2);

    // 2. Review unmatched: rescue #1 with pasted YT link, drop #2, skip #3
    await fs.mkdir(cacheDir, { recursive: true });
    const unmatched = [
      { ...songs[0], id: 'bg-dz-700001', deezerId: 700001, title: 'Спасена песен', titleLatin: 'Spasena pesen', youtubeId: null, youtubeViews: 0 },
      { ...songs[0], id: 'bg-dz-700002', deezerId: 700002, title: 'Изтрита песен', titleLatin: 'Iztrita pesen', youtubeId: null, youtubeViews: 0 },
      { ...songs[0], id: 'bg-dz-700003', deezerId: 700003, title: 'Отложена песен', titleLatin: 'Otlozhena pesen', youtubeId: null, youtubeViews: 0 }
    ];
    await fs.writeFile(unmatchedPath, JSON.stringify(unmatched, null, 2), 'utf8');

    const rescueAnswers = ['y', 'https://youtu.be/RescuedId01', 'd', 's'];
    let rIdx = 0;
    const rRes = await reviewUnmatchedSession({
      catalogPath: catPath,
      unmatchedPath,
      cacheDir,
      preset,
      ask: async () => rescueAnswers[rIdx++] ?? 's',
      hydrateYoutubeFn: async (vid) => ({ youtubeId: vid, youtubeViews: 550_000, publishDate: '2021-04-04' }),
      log: () => {}
    });
    assert.equal(rRes.rescuedCount, 1);
    assert.equal(rRes.droppedCount, 1);
    assert.equal(rRes.remainingCount, 1);

    const postRescueSongs = JSON.parse(await fs.readFile(catPath, 'utf8'));
    assert.ok(postRescueSongs.some((s) => s.id === 'bg-dz-700001' && s.youtubeId === 'RescuedId01'));
    const postUnmatched = JSON.parse(await fs.readFile(unmatchedPath, 'utf8'));
    assert.equal(postUnmatched.length, 1);
    assert.equal(postUnmatched[0].id, 'bg-dz-700003');

    // 3. Doctor diagnostics
    const doc = await runDoctor({
      rootDir: tmpDir,
      catalogPath: catPath,
      cacheDir,
      reportsPath,
      presetSpec: 'generic',
      youtubeApiKey: 'FAKE_KEY',
      checkYtDlpFn: async () => true
    });
    assert.equal(doc.ok, true);
    assert.equal(doc.catalog.tracks, postRescueSongs.length);
    assert.equal(doc.pendingReports, 1);
    assert.equal(doc.unmatchedCount, 1);
    assert.ok(doc.backupsCount >= 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
