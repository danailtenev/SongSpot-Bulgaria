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
  parseIso8601DurationSeconds,
  scoreYoutubeEntry,
  searchYoutubeDataApi,
  YoutubeQuotaError
} from '../scripts/catalog/providers/youtube.mjs';
import {
  mergeIntoCatalog,
  normalizeCyrillicForTracks,
  syncReleaseYearsForTracks
} from '../scripts/catalog/pipeline.mjs';
import { parseCliArgs } from '../scripts/catalog.mjs';
import { validateCatalogOffline } from '../scripts/validate_catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const EXAMPLES_DIR = path.join(ROOT_DIR, 'scripts', 'catalog', 'examples');

test('catalog presets & case-aware transliteration', async () => {
  const bg = await loadPreset('bg');
  assert.equal(bg.id, 'bg');
  assert.equal(bg.country, 'BG');
  assert.deepEqual(bg.genres, ['pop', 'rap', 'trap', 'popfolk', 'rock', 'estrada', 'alt', 'folk']);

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
  const preset = await loadPreset('bg');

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

  assert.equal(isArtistExcluded('Кристо', preset), true);
  assert.equal(isArtistExcluded('Kristo', preset), true);
  assert.equal(isArtistExcluded('Криско', preset), false);
  const customExcludePreset = { excludedArtists: ['торино и пашата', 'спенс', 'f.o.'] };
  assert.equal(isArtistExcluded('Торино и Пашата', customExcludePreset), true);
  assert.equal(isArtistExcluded('Спенс', customExcludePreset), true);
  assert.equal(isArtistExcluded('F.O.', customExcludePreset), true);

  const almaSeed = normalizeArtistSeed({ name: 'ALMA', genre: 'pop', strictRegion: true }, { preset });
  assert.equal(isRegionValidated(almaSeed, { title: 'Chasing Highs', album: 'Heavy Rules', label: 'PME Records', contribs: ['ALMA'] }, preset), false);
  assert.equal(isRegionValidated(almaSeed, { title: 'Perfect', album: 'Perfect', label: 'Virginia Records', contribs: ['ALMA'] }, preset), true);

  const { artist, artistLatin } = buildArtistDisplay(
    normalizeArtistSeed({ name: 'Графа', latin: 'Grafa', genre: 'pop' }, { preset }),
    ['Графа', 'Мария Илиева', 'Grafa']
  );
  assert.equal(artist, 'Графа, Мария Илиева');
  assert.equal(artistLatin, 'Grafa, Mariya Ilieva');
});

test('catalog seed loaders (JSON, CSV, TXT) & CLI flag parser', async () => {
  const preset = await loadPreset('bg');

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
  const preset = await loadPreset('bg');
  assert.equal(parseIso8601DurationSeconds('PT3M42S'), 222);
  assert.equal(extractTopicReleasedOn('Auto-generated\nReleased on: 2017-06-14'), '2017-06-14');

  const song = {
    id: 'bg-dz-1',
    artist: 'Графа',
    artistLatin: 'Grafa',
    apiArtist: 'Grafa',
    title: 'Невидим',
    titleLatin: 'Nevidim',
    apiTitle: 'Невидим'
  };

  const good = scoreYoutubeEntry(
    song,
    { id: 'abcdefghijk', title: 'Графа - Невидим (Official Video)', channel: 'Monte Music', duration: 230, view_count: 4_500_000, description: 'Released on: 2010-05-01', publishDate: '2010-05-02' },
    { preset }
  );
  assert.ok(good && good.videoId === 'abcdefghijk' && good.releasedOn === '2010-05-01');
  assert.equal(scoreYoutubeEntry(song, { id: '12345678901', title: 'Графа - Невидим Karaoke', channel: 'Karaoke BG', duration: 220, view_count: 50000 }, { preset }), null);
  assert.equal(scoreYoutubeEntry(song, { id: '12345678902', title: 'Графа - Невидим 2', channel: 'Monte Music', duration: 220, view_count: 50000 }, { preset }), null);

  const queries = buildYoutubeQueries({ artist: 'MURDA BOYZ', title: 'Дим', apiArtist: 'MURDA BOYZ' }, preset);
  assert.ok(queries.some((q) => q.includes('marso bobkata')));

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/youtube/v3/search')) {
        return new Response(JSON.stringify({ items: [{ id: { videoId: 'dQw4w9WgXcQ' }, snippet: { title: 'Графа - Невидим' } }] }), { status: 200 });
      }
      if (String(url).includes('/youtube/v3/videos')) {
        return new Response(JSON.stringify({
          items: [{
            id: 'dQw4w9WgXcQ',
            snippet: { title: 'Графа - Невидим', channelTitle: 'Monte Music', publishedAt: '2010-05-02T10:00:00Z', description: 'Released on: 2010-05-01' },
            statistics: { viewCount: '4500123' },
            contentDetails: { duration: 'PT3M50S' }
          }]
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };
    const entries = await searchYoutubeDataApi('Графа Невидим', 5, { apiKey: 'FAKE_KEY' });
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
  const preset = await loadPreset('bg');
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
    staged.push({ ...staged[0], id: 'bg-dz-88888', deezerId: 88888, artist: 'Кристо', artistLatin: 'Kristo', title: 'Блокирана', youtubeId: 'BlockedVid1' });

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
    assert.equal(extractCyrillicCandidatesFromYt('Графа - НЕВИДИМ (Official Video 2010)', 'Nevidim', 'Графа')[0]?.title, 'Невидим');
    const normTracks = [
      { id: 'n1', artist: 'Остава', artistLatin: 'Ostava', title: 'Shokolad', titleLatin: 'Shokolad', searchAliases: 'Ostava' },
      { id: 'n2', artist: 'Графа', artistLatin: 'Grafa', title: 'Drama Queen', titleLatin: 'Drama Queen', searchAliases: 'Grafa', _ytTitle: 'Графа - Драма Куин' },
      { id: 'n3', artist: 'Графа', artistLatin: 'Grafa', title: 'Nevidim (feat. Bobo)', titleLatin: 'Nevidim (feat. Bobo)', searchAliases: 'Grafa', _ytTitle: 'Графа - НЕВИДИМ (Official Video)' }
    ];
    const normRes = await normalizeCyrillicForTracks(normTracks, { cacheDir: tmpDir, preset, log: () => {} });
    assert.equal(normRes.converted, 2);
    assert.equal(normTracks[0].title, 'Шоколад');
    assert.equal(normTracks[1].title, 'Drama Queen');
    assert.equal(normTracks[2].title, 'Невидим (feat. Bobo)');

    // Release year sync (offline cache-only)
    const yrTracks = [
      { id: 'y1', source: 'deezer', artist: 'Мария Илиева', artistLatin: 'Maria Ilieva', title: 'Лунен сън', genre: 'pop', year: 2020, era: '2020s' },
      { id: 'y2', source: 'deezer', artist: 'DARA', artistLatin: 'DARA', title: 'Thunder', genre: 'pop', year: 2025, era: '2020s', _ytReleasedOn: '2021-07-02' },
      { id: 'y3', source: 'deezer', artist: 'V:RGO', artistLatin: 'V:RGO', title: 'OldSample', genre: 'rap', year: 2022, era: '2020s', _ytTitle: 'V:RGO - OldSample (1998 tribute)' }
    ];
    await syncReleaseYearsForTracks(yrTracks, { cacheDir: tmpDir, preset, offline: true, log: () => {} });
    assert.equal(yrTracks[0].year, 2001);
    assert.equal(yrTracks[1].year, 2021);
    assert.equal(yrTracks[2].year, 2022);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
