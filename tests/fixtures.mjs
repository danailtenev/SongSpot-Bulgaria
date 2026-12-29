/**
 * Self-contained synthetic catalog and preset fixtures for unit & integration tests.
 *
 * Keeps `npm test` 100% decoupled from `data/songs.json` and `scripts/catalog/presets/bg.json`
 * so editing tracks, genres, or preset curation lists never breaks the test suite.
 */

const GENRES = ['pop', 'rap', 'trap', 'popfolk', 'rock', 'estrada', 'alt', 'folk'];

function eraFromYear(year) {
  if (year < 2000) return 'classic';
  if (year <= 2009) return '2000s';
  if (year <= 2019) return '2010s';
  return '2020s';
}

/**
 * Generates a deterministic in-memory catalog spanning all 8 genres and all
 * 5 difficulty tiers, including Cyrillic + Latin + shlyokavitsa edge cases.
 */
export function makeTestSongs() {
  const featured = [
    {
      id: 'test-dz-1001',
      title: 'Бяла роза',
      titleLatin: 'Byala roza',
      artist: 'Слави Трифонов',
      artistLatin: 'Slavi Trifonov',
      album: 'Класики',
      year: 1998,
      genre: 'folk',
      difficulty: 1,
      youtubeViews: 9_000_000
    },
    {
      id: 'test-dz-1002',
      title: 'Лятна нощ',
      titleLatin: 'Lyatna nosht',
      artist: 'Калин Вельов',
      artistLatin: 'Kalin Velyov',
      album: 'Лято',
      year: 2016,
      genre: 'pop',
      difficulty: 1,
      youtubeViews: 6_500_000
    },
    {
      id: 'test-dz-1003',
      title: 'Звезден прах',
      titleLatin: 'Zvezden prah',
      artist: 'Щурците',
      artistLatin: 'Shturtsite',
      album: 'Вкусът на времето',
      year: 1985,
      genre: 'rock',
      difficulty: 1,
      youtubeViews: 5_200_000
    },
    {
      id: 'test-dz-1004',
      title: 'Мотел',
      titleLatin: 'Motel',
      artist: 'Виктор Стоянов',
      artistLatin: 'Viktor Stoyanov',
      album: 'Нощен град',
      year: 2019,
      genre: 'popfolk',
      difficulty: 2,
      youtubeViews: 3_100_000
    },
    {
      id: 'test-dz-1005',
      title: 'Скорост',
      titleLatin: 'Skorost',
      artist: 'Мартин Димитров',
      artistLatin: 'Martin Dimitrov',
      album: 'Градски ритъм',
      year: 2022,
      genre: 'rap',
      difficulty: 2,
      youtubeViews: 2_400_000
    },
    {
      id: 'test-dz-1006',
      title: 'Преслава мечта',
      titleLatin: 'Preslava mechta',
      artist: 'Елена Георгиева',
      artistLatin: 'Elena Georgieva',
      album: 'Огледало',
      year: 2014,
      genre: 'popfolk',
      difficulty: 3,
      youtubeViews: 850_000
    }
  ];

  const songs = featured.map((item, idx) => ({
    id: item.id,
    source: 'deezer',
    itunesId: null,
    deezerId: 900000 + idx,
    title: item.title,
    titleLatin: item.titleLatin,
    apiTitle: item.title,
    artist: item.artist,
    artistLatin: item.artistLatin,
    apiArtist: item.artist,
    album: item.album,
    year: item.year,
    era: eraFromYear(item.year),
    genre: item.genre,
    difficulty: item.difficulty,
    previewUrl: null,
    coverUrl: `https://cdn-images.dzcdn.net/images/cover/mock${idx}/1000x1000.jpg`,
    listenUrl: `https://www.deezer.com/track/${900000 + idx}`,
    searchAliases: `${item.artist} ${item.artistLatin} ${item.title} ${item.titleLatin} ${item.album}`,
    youtubeId: `TestVid${String(idx).padStart(4, '0')}`,
    youtubeViews: item.youtubeViews
  }));

  // Ensure every genre x difficulty combination has deterministic test tracks
  let seq = 100;
  for (let gIdx = 0; gIdx < GENRES.length; gIdx++) {
    const genre = GENRES[gIdx];
    for (let diff = 1; diff <= 5; diff++) {
      const year = 1985 + ((gIdx * 5 + diff * 3) % 41);
      const views = [5_000_000, 1_800_000, 600_000, 120_000, 20_000][diff - 1] + gIdx * 1000;
      const num = seq++;
      songs.push({
        id: `test-dz-${num}`,
        source: 'deezer',
        itunesId: null,
        deezerId: 910000 + num,
        title: `Тестова песен ${num}`,
        titleLatin: `Testova pesen ${num}`,
        apiTitle: `Тестова песен ${num}`,
        artist: `Изпълнител ${num}`,
        artistLatin: `Izpalnitel ${num}`,
        apiArtist: `Изпълнител ${num}`,
        album: `Албум ${num}`,
        year,
        era: eraFromYear(year),
        genre,
        difficulty: diff,
        previewUrl: null,
        coverUrl: `https://cdn-images.dzcdn.net/images/cover/mock${num}/1000x1000.jpg`,
        listenUrl: `https://www.deezer.com/track/${910000 + num}`,
        searchAliases: `Изпълнител ${num} Izpalnitel ${num} Албум ${num}`,
        youtubeId: `SynVid${String(num).padStart(5, '0')}`,
        youtubeViews: views
      });
    }
  }

  return songs;
}

/**
 * Generates a self-contained normalized catalog preset for testing scraper
 * rules without coupling assertions to specific entries in `presets/bg.json`.
 */
export function makeTestPreset(overrides = {}) {
  return {
    id: 'bg',
    name: 'Synthetic Test Preset',
    country: 'BG',
    idPrefix: 'bg',
    minYear: 1955,
    defaultCap: 20,
    enableCyrillicNormalization: true,
    genres: [...GENRES],
    genreMinYears: {
      popfolk: 1990,
      rap: 1992,
      trap: 2012,
      pop: 1990,
      rock: 1965,
      estrada: 1955,
      alt: 1955,
      folk: 1955
    },
    difficultyRules: {
      fixedCutoffGenres: ['rap', 'trap'],
      fixedCutoffs: [3_500_000, 1_000_000, 250_000, 45_000],
      quantiles: [25, 25, 22, 16, 12],
      quantileTolerancePct: 2.5
    },
    excludedArtists: ['блокиран изпълнител', 'blocked artist'],
    regionalLabels: ['test regional records'],
    knownRegionalCoartists: new Set(['test coartist']),
    regionalLatinHints: ['lyubov', 'pesen'],
    foreignHomonymTraps: {
      homonym: ['foreign trap records']
    },
    artistExpansions: {
      'demo unit': ['alpha', 'beta']
    },
    altYoutubeTitles: {},
    modernArtistsMinYear: {
      defaultMinYear: 2014,
      artists: ['артист в', 'artist v']
    },
    verifiedYearOverrides: {
      'Тестов Артист::Лунен сън': 2001
    },
    keepLatinWords: new Set(['drama', 'queen']),
    curatedCyrillicTitles: {
      'Тестова Банда::Shokolad': 'Шоколад'
    },
    ...overrides
  };
}
