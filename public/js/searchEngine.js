// Smart Bulgarian Cyrillic + Latin + phonetic ("shlyokavitsa") search engine

const CYR_MAP = {
  'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e',
  'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'i', 'к': 'k', 'л': 'l',
  'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's',
  'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'c', 'ч': 'ch',
  'ш': 'sh', 'щ': 'sht', 'ъ': 'a', 'ь': 'i', 'ю': 'u', 'я': 'ya'
};

/**
 * Folds any Bulgarian Cyrillic, standard Latin transliteration, or informal chat Latin
 * ("4"=ch, "6"=sh, "6t"=sht, "q"=ya, "j"=zh, "ts"=c, "yu"/"iu"/"lu"->"u", "upsurt"->"apsurt")
 * into a unified phonetic key for fast, forgiving matching.
 */
export function normalizeBgPhonetic(raw = '') {
  let s = String(raw).toLowerCase().trim();

  // Strip mid-word apostrophes so "к'во" == "кво" and "k'vo" == "kvo"
  s = s.replace(/(?<=[a-zа-я])['’`]|['’`](?=[a-zа-я])/g, '');

  // Collapse dotted acronyms: "f.o" / "f.o." -> "fo", "i.n.i" -> "ini", "b.t.r." -> "btr", "m.b.t." -> "mbt"
  s = s.replace(/\b([a-zа-я])\.([a-zа-я])(?:\.([a-zа-я]))?\.?(?=\s|$)/g, '$1$2$3');
  s = s.replace(/v:rgo/g, 'virgo').replace(/\bvrgo\b/g, 'virgo');

  // Common shlyokavitsa substitutions (preserve ke8z, d2, 117, 100 kila, 3 v 1, 7 dni)
  s = s.replace(/dim4ou/g, 'dimcho').replace(/димчоу/g, 'димчо');
  s = s.replace(/6t/g, 'sht');
  s = s.replace(/(?<=[a-zа-я])4|4(?=[a-zа-я])/g, 'ch');
  s = s.replace(/(?<=[a-zа-я])6|6(?=[a-zа-я])/g, 'sh');

  let out = '';
  for (const ch of s) {
    out += CYR_MAP[ch] ?? ch;
  }
  out = out.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

  return out
    .replace(/sht/g, 'st')
    .replace(/shch/g, 'st')
    .replace(/\bjluch\b/g, 'jlach')
    .replace(/\bzhlach\b/g, 'jlach')
    .replace(/\bzhluch\b/g, 'jlach')
    .replace(/zh/g, 'j')
    .replace(/dj/g, 'j')
    .replace(/dzh/g, 'j')
    .replace(/tch/g, 'ch')
    .replace(/Molets/gi, 'molec')
    .replace(/oo/g, 'u')
    .replace(/\bcabriolet\b/g, 'kabriolet')
    .replace(/ts/g, 'c')
    .replace(/tz/g, 'c')
    .replace(/\bqvkata\b/g, 'yavkata')
    .replace(/q/g, 'ya')
    .replace(/ia/g, 'ya')
    .replace(/ja/g, 'ya')
    .replace(/yu/g, 'u')
    .replace(/iu/g, 'u')
    .replace(/ju/g, 'u')
    .replace(/lyu/g, 'lu')
    .replace(/liu/g, 'lu')
    .replace(/upsurt/g, 'apsurt')
    .replace(/purvi/g, 'parvi')
    .replace(/vulna/g, 'valna')
    .replace(/mrusn/g, 'mrasn')
    .replace(/sulzi/g, 'salzi')
    .replace(/smurt/g, 'smart')
    .replace(/mrun/g, 'mran')
    .replace(/riz+iat+a/g, 'riziata')
    .replace(/mitrev+/g, 'mitrev')
    .replace(/dimov+|dimoff/g, 'dimov')
    .replace(/\bsecta\b|\bsekta\b/g, 'sekta')
    .replace(/\bcapo\b/g, 'kapo')
    .replace(/murda\s*boy[sz]/g, 'murdaboiz')
    .replace(/\btrap\s*19(?:\s*connection)?\b/g, 't19c')
    .replace(/\bsto\s*kila\b/g, '100 kila')
    .replace(/\bgol[yi]am\b/g, 'golyam')
    .replace(/\bimera\b|\bi\s*mera\b/g, 'imera')
    .replace(/y/g, 'i')
    .replace(/\bb[ao]ro\s*p[au]r(?:v?i)?\b/g, 'boro parvi')
    .replace(/\bbaro(?:\s+p[au]?)?\b/g, 'boro parvi')
    .replace(/\bs[ao]u?[cs]e?\s*kids?\b/g, 'sauce kid')
    .replace(/w/g, 'v')
    .replace(/x/g, 'ks')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/([a-z])\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizePlain(raw = '') {
  return String(raw)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/(?:^|\s)(?:baro\s*pur[iy]?|баро\s*пур[ий]?)(?=\s|$)/g, ' boro parvi')
    .replace(/(?:^|\s)sauce\s*kids?(?=\s|$)/g, ' sauce kid')
    .replace(/\s+/g, ' ')
    .trim();
}

const ARTIST_SPLIT_RE = /[,&+/]|\s+(?:и|x|х|feat\.?|ft\.?|and|vs\.?|with)\s+/i;

export function normalizeArtistKey(raw = '') {
  return String(raw || '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^\p{L}\p{N}\s:.'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractSongArtistKeys(song) {
  const keys = new Set();
  if (!song) return keys;
  for (const field of [song.artist, song.artistLatin, song.apiArtist]) {
    if (!field) continue;
    const full = normalizeArtistKey(field);
    if (full) keys.add(full);
    for (const part of String(field).split(ARTIST_SPLIT_RE)) {
      const k = normalizeArtistKey(part);
      if (k.length >= 2) keys.add(k);
    }
  }
  const featMatches = String(song.title || '').matchAll(/(?:feat\.?|ft\.?)\s+([^)\]]+)/gi);
  for (const m of featMatches) {
    for (const part of m[1].split(ARTIST_SPLIT_RE)) {
      const k = normalizeArtistKey(part);
      if (k.length >= 2) keys.add(k);
    }
  }
  return keys;
}

export function buildArtistDirectory(songs) {
  const byKey = new Map(); // normalized primary artist -> { key, name, nameLatin, count, genres: Set, phon }
  for (const s of songs) {
    const primary = String(s.artist || '').split(/[,&]/)[0].trim();
    const primaryLat = String(s.artistLatin || s.artist || '').split(/[,&]/)[0].trim();
    const key = normalizeArtistKey(primary);
    if (!key || key.length < 2) continue;
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        key,
        name: primary,
        nameLatin: primaryLat || primary,
        count: 0,
        genres: new Set(),
        phon: normalizeBgPhonetic(`${primary} ${primaryLat} ${s.apiArtist || ''}`)
      };
      byKey.set(key, entry);
    }
    entry.count += 1;
    if (s.genre) entry.genres.add(s.genre);
  }
  return [...byKey.values()]
    .filter((a) => a.count >= 2)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'bg'));
}

export function songMatchesSelectedArtists(song, selectedArtistKeys) {
  if (!selectedArtistKeys || selectedArtistKeys.size === 0) return true;
  const keys = song._artistKeys || extractSongArtistKeys(song);
  for (const want of selectedArtistKeys) {
    if (keys.has(want)) return true;
  }
  return false;
}

function cleanAlbumName(raw = '') {
  return String(raw || '')
    .replace(/\s*-\s*(?:Single|EP)\b/gi, '')
    .trim();
}

function splitUniqueWords(str = '') {
  if (!str) return [];
  const seen = new Set();
  const out = [];
  for (const w of str.split(' ')) {
    if (w && w.length >= 2 && !seen.has(w)) {
      seen.add(w);
      out.push(w);
    }
  }
  return out;
}

export function indexCatalog(songs) {
  const albumCounts = new Map();
  const cleanAlbums = songs.map((song) => {
    const cleanAlb = cleanAlbumName(song.album);
    const key = normalizePlain(cleanAlb);
    if (key) albumCounts.set(key, (albumCounts.get(key) || 0) + 1);
    return { cleanAlb, key };
  });

  return songs.map((song, idx) => {
    const cleanMainTitle = String(song.title || '').replace(/\(.*?\)|\[.*?\]/g, '').trim();
    const { cleanAlb, key: albKey } = cleanAlbums[idx];
    const rawCombined = `${song.title} ${song.artist} ${song.titleLatin || ''} ${song.artistLatin || ''} ${cleanAlb} ${song.searchAliases || ''} ${song.apiTitle || ''} ${song.apiArtist || ''}`;
    const plainTitle = normalizePlain(cleanMainTitle || song.title);
    const plainArtist = normalizePlain(song.artist);
    const plainAll = normalizePlain(rawCombined);
    const phonTitle = normalizeBgPhonetic(cleanMainTitle || song.title);
    const phonPrimaryArtist = normalizeBgPhonetic(song.artist);
    const phonArtist = normalizeBgPhonetic(`${song.artist} ${song.artistLatin || ''} ${song.searchAliases || ''}`);
    const phonAlbum = normalizeBgPhonetic(cleanAlb);
    const phonAll = normalizeBgPhonetic(rawCombined);
    return {
      ...song,
      _artistKeys: extractSongArtistKeys(song),
      _plainTitle: plainTitle,
      _plainArtist: plainArtist,
      _plainAlbum: albKey,
      _plainAll: plainAll,
      _phonTitle: phonTitle,
      _phonPrimaryArtist: phonPrimaryArtist,
      _phonArtist: phonArtist,
      _phonAlbum: phonAlbum,
      _phonAll: phonAll,
      _plainTitleWords: splitUniqueWords(plainTitle),
      _plainArtistWords: splitUniqueWords(plainArtist),
      _plainAlbumWords: splitUniqueWords(albKey),
      _plainAllWords: splitUniqueWords(plainAll),
      _phonTitleWords: splitUniqueWords(phonTitle),
      _phonArtistWords: splitUniqueWords(phonArtist),
      _phonAlbumWords: splitUniqueWords(phonAlbum),
      _phonAllWords: splitUniqueWords(phonAll),
      _isMultiTrackAlbum: Boolean(albKey && (albumCounts.get(albKey) || 0) >= 2)
    };
  });
}

function hasWordPrefix(haystack, tok) {
  return haystack === tok || haystack.startsWith(`${tok} `) || haystack.startsWith(tok) || haystack.includes(` ${tok}`);
}

function allTokensMatch(haystack, qTokens) {
  if (!haystack) return false;
  for (const tok of qTokens) {
    if (tok.length <= 3) {
      if (!hasWordPrefix(haystack, tok)) return false;
    } else if (!haystack.includes(tok)) {
      return false;
    }
  }
  return true;
}

/**
 * Bounded Optimal String Alignment (Damerau-Levenshtein) distance.
 * Treats adjacent transpositions ("azsi" <-> "azis", "krikso" <-> "krisko") as cost 1.
 * Returns a value > maxDist as soon as no edit path within maxDist exists.
 */
export function damerauDistanceBounded(a, b, maxDist) {
  if (a === b) return 0;
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > maxDist) return maxDist + 1;
  if (al === 0) return bl <= maxDist ? bl : maxDist + 1;
  if (bl === 0) return al <= maxDist ? al : maxDist + 1;

  // Use 3 rolling rows of length (bl + 1)
  const cols = bl + 1;
  let prev2 = new Uint8Array(cols);
  let prev1 = new Uint8Array(cols);
  let curr = new Uint8Array(cols);
  for (let j = 0; j < cols; j++) prev1[j] = j;

  for (let i = 1; i <= al; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    const caPrev = i > 1 ? a.charCodeAt(i - 2) : 0;

    for (let j = 1; j <= bl; j++) {
      const cb = b.charCodeAt(j - 1);
      const subCost = ca === cb ? 0 : 1;
      let val = prev1[j - 1] + subCost;
      const del = prev1[j] + 1;
      const ins = curr[j - 1] + 1;
      if (del < val) val = del;
      if (ins < val) val = ins;

      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && caPrev === cb) {
        const trans = prev2[j - 2] + 1;
        if (trans < val) val = trans;
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;

    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }
  return prev1[bl] <= maxDist ? prev1[bl] : maxDist + 1;
}

function tokenMaxTypoDist(tokLen) {
  if (tokLen <= 2) return 0;
  if (tokLen <= 6) return 1;
  return 2;
}

function bestTokenFuzzyCost(tok, words) {
  if (!words || words.length === 0) return -1;
  const tl = tok.length;
  const maxDist = tokenMaxTypoDist(tl);

  // Quick exact prefix/substring check (cost 0)
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (tl <= 3 ? w.startsWith(tok) : w.includes(tok)) return 0;
  }
  if (maxDist === 0) return -1;

  let best = maxDist + 1;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const wl = w.length;
    // Direct full-word comparison
    if (Math.abs(tl - wl) <= maxDist && (tl > 3 || wl >= 3)) {
      const d = damerauDistanceBounded(tok, w, best - 1);
      if (d < best) {
        best = d;
        if (best === 1) return 1;
      }
    }
    // Prefix-slice comparison when typing a longer word with an early typo (e.g. "presala" -> "preslava")
    if (tl >= 4 && wl > tl) {
      const prefLen = Math.min(wl, tl);
      const d1 = damerauDistanceBounded(tok, w.slice(0, prefLen), best - 1);
      if (d1 < best) {
        best = d1;
        if (best === 1) return 1;
      }
      if (wl >= tl + 1) {
        const d2 = damerauDistanceBounded(tok, w.slice(0, tl + 1), best - 1);
        if (d2 < best) {
          best = d2;
          if (best === 1) return 1;
        }
      }
    }
  }
  return best <= maxDist ? best : -1;
}

export function searchSongs(indexedSongs, query, { easySearch = true, limit = 8, genre = 'all', excludeGenres = null, artists = null } = {}) {
  const trimmed = String(query || '').trim();
  if (!trimmed) return [];

  const qPlain = normalizePlain(trimmed);
  const qPhon = normalizeBgPhonetic(trimmed);
  const qTokens = (easySearch ? qPhon : qPlain).split(' ').filter(Boolean);
  if (qTokens.length === 0) return [];

  const artistSet = artists instanceof Set
    ? artists
    : (Array.isArray(artists) && artists.length > 0 ? new Set(artists.map((a) => normalizeArtistKey(a)).filter(Boolean)) : null);
  const filterGenre = !artistSet && genre && genre !== 'all' ? genre : null;
  const excludeGenreSet = !artistSet && !filterGenre && Array.isArray(excludeGenres) && excludeGenres.length > 0
    ? new Set(excludeGenres)
    : null;
  const fullQ = easySearch ? qPhon : qPlain;
  const scored = [];
  const matchedIds = new Set();
  const filteredPool = [];

  for (const song of indexedSongs) {
    if (artistSet && !songMatchesSelectedArtists(song, artistSet)) continue;
    if (filterGenre && song.genre !== filterGenre) continue;
    if (excludeGenreSet && excludeGenreSet.has(song.genre)) continue;
    filteredPool.push(song);

    const haystack = easySearch ? song._phonAll : song._plainAll;
    const titleHay = easySearch ? song._phonTitle : song._plainTitle;
    const primaryArtistHay = easySearch ? song._phonPrimaryArtist : song._plainArtist;
    const artistHay = easySearch ? song._phonArtist : song._plainArtist;
    const albumHay = easySearch ? song._phonAlbum : song._plainAlbum;

    if (!allTokensMatch(haystack, qTokens)) continue;

    let score = 0;
    if (titleHay === fullQ) score += 130;
    else if (titleHay.startsWith(fullQ)) score += 92;
    else if (titleHay.includes(` ${fullQ}`)) score += 70;
    else if (titleHay.includes(fullQ)) score += 45;

    if (primaryArtistHay === fullQ) score += 105;
    else if (primaryArtistHay.startsWith(fullQ) || primaryArtistHay.includes(` ${fullQ}`)) score += 88;
    else if (artistHay === fullQ || artistHay.startsWith(`${fullQ} `) || artistHay.includes(` ${fullQ} `)) score += 78;
    else if (artistHay.includes(` ${fullQ}`) || artistHay.startsWith(fullQ)) score += 62;
    else if (artistHay.includes(fullQ)) score += 30;

    // Album search matching (surfaces all tracks when user searches by album title)
    let matchedAlbum = false;
    if (albumHay && fullQ.length >= 2 && allTokensMatch(albumHay, qTokens)) {
      matchedAlbum = true;
      if (albumHay === fullQ) score += 118;
      else if (albumHay.startsWith(fullQ)) score += 86;
      else if (albumHay.includes(` ${fullQ}`)) score += 66;
      else score += 52;
    }

    // Favor well-known hits when tied so signature tracks surface first
    score += (6 - (song.difficulty || 3)) * 3;

    matchedIds.add(song.id);
    scored.push({ song, score, matchedAlbum, isFuzzy: false });
  }

  // Pass 2: Fast typo-tolerant Damerau-Levenshtein fallback (only runs when exact/phonetic returns < 3 hits)
  if (scored.length < 3 && fullQ.length >= 3) {
    const fuzzyHits = [];
    const maxTotalEdits = Math.max(2, Math.min(4, Math.ceil(qTokens.length * 1.5)));
    for (let idx = 0; idx < filteredPool.length; idx++) {
      const song = filteredPool[idx];
      if (matchedIds.has(song.id)) continue;

      const allWords = easySearch ? song._phonAllWords : song._plainAllWords;
      let totalCost = 0;
      let matchedAll = true;
      for (let t = 0; t < qTokens.length; t++) {
        const c = bestTokenFuzzyCost(qTokens[t], allWords);
        if (c < 0) {
          matchedAll = false;
          break;
        }
        totalCost += c;
        if (totalCost > maxTotalEdits) {
          matchedAll = false;
          break;
        }
      }
      if (!matchedAll) continue;

      const titleWords = easySearch ? song._phonTitleWords : song._plainTitleWords;
      const artistWords = easySearch ? song._phonArtistWords : song._plainArtistWords;
      const albumWords = easySearch ? song._phonAlbumWords : song._plainAlbumWords;

      let fScore = 90 - totalCost * 26;
      // Bonus when tokens specifically match title or artist closely
      let titleHits = 0;
      let artistHits = 0;
      let albumHits = 0;
      for (let t = 0; t < qTokens.length; t++) {
        const tok = qTokens[t];
        const tc = bestTokenFuzzyCost(tok, titleWords);
        if (tc >= 0) {
          titleHits += 1;
          fScore += tc === 0 ? 22 : 14;
        }
        const ac = bestTokenFuzzyCost(tok, artistWords);
        if (ac >= 0) {
          artistHits += 1;
          fScore += ac === 0 ? 20 : 12;
        }
        if (albumWords && albumWords.length > 0 && bestTokenFuzzyCost(tok, albumWords) >= 0) {
          albumHits += 1;
        }
      }
      if (titleHits === qTokens.length) fScore += 28;
      if (artistHits === qTokens.length) fScore += 24;
      const matchedAlbum = albumHits === qTokens.length && qTokens.length >= 1 && titleHits < qTokens.length && artistHits < qTokens.length;
      if (matchedAlbum) fScore += 12;
      fScore += (6 - (song.difficulty || 3)) * 3;

      fuzzyHits.push({ song, score: fScore, matchedAlbum, totalCost, isFuzzy: true });
    }

    fuzzyHits.sort((a, b) => a.totalCost - b.totalCost || b.score - a.score || a.song.title.localeCompare(b.song.title, 'bg'));
    for (const h of fuzzyHits) scored.push(h);
  }

  // Exact/phonetic Pass 1 hits always rank strictly ahead of typo-fallback Pass 2 hits
  scored.sort((a, b) => {
    if (a.isFuzzy !== b.isFuzzy) return a.isFuzzy ? 1 : -1;
    if (a.isFuzzy && a.totalCost !== b.totalCost) return a.totalCost - b.totalCost;
    return b.score - a.score || a.song.title.localeCompare(b.song.title, 'bg');
  });

  // When searching an album (query >= 3 chars matching a multi-track album), expand limit to show ALL tracks in the album
  let effectiveLimit = limit;
  if (fullQ.length >= 3) {
    const multiAlbumHits = scored.filter((item) => !item.isFuzzy && item.matchedAlbum && item.song._isMultiTrackAlbum);
    if (multiAlbumHits.length >= 2) {
      effectiveLimit = Math.max(limit, Math.min(60, multiAlbumHits.length + 4));
    }
  }

  return scored.slice(0, effectiveLimit).map((item) => (
    item.matchedAlbum && item.song._isMultiTrackAlbum
      ? { ...item.song, _albumHit: true }
      : item.song
  ));
}
