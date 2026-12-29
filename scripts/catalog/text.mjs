/**
 * Shared text, transliteration, phonetic normalization, title filtering,
 * regional anti-homonym validation, and fuzzy matching primitives.
 *
 * Consolidates all legacy text heuristics into one zero-dependency module
 * with case-aware Cyrillic -> Latin transliteration (e.g. ЦЕНТЪРА -> TSENTARA).
 */

const BG_LATIN_LOWER = {
  'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e',
  'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l',
  'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's',
  'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'ts', 'ч': 'ch',
  'ш': 'sh', 'щ': 'sht', 'ъ': 'a', 'ь': 'y', 'ю': 'yu', 'я': 'ya'
};

const CYR_NORM_MAP = {
  'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e',
  'ж': 'j', 'з': 'z', 'и': 'i', 'й': 'i', 'к': 'k', 'л': 'l',
  'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's',
  'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'c', 'ч': 'ch',
  'ш': 'sh', 'щ': 'st', 'ъ': 'a', 'ь': 'i', 'ю': 'u', 'я': 'ya'
};

export const META_STOP_WORDS = new Set([
  'feat', 'ft', 'official', 'video', 'audio', 'hd', '4k', 'prod', 'by', 'the', 'and',
  'topic', 'auto', 'generated', 'youtube', 'visualizer', 'visualiser', 'music',
  'lyrics', 'lyric', 'single', 'ep', 'album', 'version', 'edit', 'explicit', 'clean',
  'remastered', 'remaster', 'hq', 'original', 'prodbyjs'
]);

export const BG_FUNC_WORDS = new Set([
  'na', 'za', 'ot', 'po', 'da', 'se', 'ne', 'mi', 'ti', 'me', 'te', 'si', 'to', 'ta',
  'li', 'v', 's', 'i', 'e', 'a'
]);

export const STOP_WORDS = new Set([...META_STOP_WORDS, ...BG_FUNC_WORDS]);

export const FOREIGN_SCRIPT_RE = new RegExp(
  '[\\u0600-\\u06FF\\u0750-\\u077F\\u0590-\\u05FF\\u0900-\\u097F\\u0E00-\\u0E7F' +
  '\\u3040-\\u30FF\\u3400-\\u9FFF\\uAC00-\\uD7AF\\u0370-\\u03FF\\u0530-\\u058F\\u10A0-\\u10FF]'
);

export const NON_BG_CYRILLIC_RE = /[ыэёђљњћџєіїґЫЭЁЂЉЊЋЏЄІЇҐ]/;

export const SKIP_TITLE_RE = new RegExp(
  '\\b(karaoke|караоке|tribute|in the style of|ringtone|8-?bit|lullaby|' +
  'sped\\s*up|slowed|reverb|nightcore|8d|mashup|megamix|potpourri|' +
  'backing\\s*track|a\\s*capp?ella|акапела|club\\s*mix|extended\\s*mix|dub\\s*mix|' +
  'vip\\s*mix|dj\\s*mix|commentary|demo|skit|interlude|intro|outro|интервю|' +
  'live\\s+at|live\\s+in|live\\s+from|на\\s+живо|концерт|concert|' +
  'acoustic\\s+live|unplugged\\s+live|piano\\s+version|orchestral\\s+version|2\\.0)\\b|' +
  '\\(\\s*(?:live|remix|ремикс|karaoke|караоке|dub|extended|club\\s*mix)\\b|' +
  '\\[\\s*(?:live|remix|ремикс)\\b',
  'i'
);

export const SKIP_INST_RE = /\b(instrumental|инструментал\w*|минус|minus|playback|плейбек)\b/i;

export const BAD_VIDEO_BASE_RE = new RegExp(
  '\\b(reaction|реакция|karaoke|караоке|1 hour|slowed|nightcore|sped up|megamix|' +
  'top 10|top 20|playlist|full album|като две капки вода|parody|пародия|x japan|rusty nail|' +
  'kizuna ai|детска песничка|glasa na balgaria|гласът на българия|' +
  'x factor|х фактор|music idol|мюзик айдъл|piano tutorial|guitar lesson|drum cover|' +
  'chipmunks|bassboosted|bass boosted|duli\\s*&\\s*mati)\\b',
  'i'
);

export const SAFE_SEARCH_STRIP_RE = /\b(p0rnhub|pornhub|porno|porn|putkata|putka|sex|секс|xxx|dirty|only\s*fans|onlyfans)\b/gi;

const TITLE_CLEANUPS = [
  [/\s*-\s*Single\b/gi, ''],
  [/\bProdBy\w+\b/gi, ''],
  [/Tohи\s+mohtaha/gi, 'Тони Монтана'],
  [/\$UP€R\s+TRUMP€T/gi, 'SUPER TRUMPET'],
  [/P0rnhub/gi, 'Pornhub'],
  [/\bHE,\s*HE,\s*HE\b/g, 'НЕ, НЕ, НЕ'],
  [/[$€£@]/g, (m) => (m === '$' ? 'S' : m === '@' ? 'A' : 'E')]
];

const ROMAN_SEQUEL_MAP = { i: '1', ii: '2', iii: '3', iv: '4', v: '5', vi: '6' };
const ARTIST_SPLIT_RE = /[,&(]|\s+(?:и|x|х|feat\.?|ft\.?|and)\s+/i;

const isUpperCyr = (ch) => ch >= 'А' && ch <= 'Я';
const isLowerCyr = (ch) => ch >= 'а' && ch <= 'я';

export function hasCyrillic(str = '') {
  return /[А-Яа-яЁё]/.test(String(str || ''));
}

export function hasLatin(str = '') {
  return /[A-Za-z]/.test(String(str || ''));
}

/**
 * Case-aware Bulgarian Cyrillic -> Latin transliteration.
 * Preserves ALL-CAPS digraphs (e.g. ЦЕНТЪРА -> TSENTARA, ЩУРЦИТЕ -> SHTURTSITE)
 * while keeping title case for capitalized words (Центъра -> Tsentara).
 */
export function translit(raw = '') {
  const str = String(raw || '');
  if (!/[А-Яа-я]/.test(str)) return str;
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (isLowerCyr(ch)) {
      out += BG_LATIN_LOWER[ch] ?? ch;
    } else if (isUpperCyr(ch)) {
      const mapped = BG_LATIN_LOWER[ch.toLowerCase()] ?? ch;
      if (mapped.length <= 1) {
        out += mapped.toUpperCase();
      } else {
        const prev = i > 0 ? str[i - 1] : '';
        const next = i + 1 < str.length ? str[i + 1] : '';
        const allCapsWord = (isUpperCyr(prev) || isUpperCyr(next)) && !isLowerCyr(next);
        out += allCapsWord ? mapped.toUpperCase() : (mapped[0].toUpperCase() + mapped.slice(1));
      }
    } else {
      out += ch;
    }
  }
  return out;
}

export function eraFromYear(year) {
  const y = Number(year);
  if (y < 2000) return 'classic';
  if (y <= 2009) return '2000s';
  if (y <= 2019) return '2010s';
  return '2020s';
}

export function slugifyKey(raw = '') {
  return translit(String(raw || ''))
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'artist';
}

export function cleanTitleForSearch(raw = '') {
  let t = String(raw || '').replace(/\(.*?\)|\[.*?\]/g, ' ').trim();
  for (const [pat, repl] of TITLE_CLEANUPS) {
    t = t.replace(pat, repl);
  }
  t = t.replace(/[#?&/\\"`']/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

export function cleanDisplayTitle(rawTitle = '') {
  const t = String(rawTitle || '')
    .trim()
    .replace(/\s*\((?:radio\s+(?:edit|version)|single\s+version|original\s+mix|album\s+version|remastered(?:\s+\d{4})?)\)\s*$/i, '')
    .trim();
  return t || String(rawTitle || '').trim();
}

export function isCleanTitle(title = '', { allowInstrumental = false, allowForeignScripts = false } = {}) {
  const t = String(title || '').trim();
  if (t.length < 2) return false;
  if (SKIP_TITLE_RE.test(t)) return false;
  if (!allowInstrumental && SKIP_INST_RE.test(t)) return false;
  if (!allowForeignScripts && FOREIGN_SCRIPT_RE.test(t)) return false;
  return true;
}

/**
 * Rich Bulgarian/Latin phonetic normalizer (preserves `u` vs `a` distinction;
 * call `uFold()` when looser vowel folding is desired).
 */
export function normBg(raw = '') {
  if (!raw) return '';
  let s = String(raw).trim();
  for (const [pat, repl] of TITLE_CLEANUPS) {
    s = s.replace(pat, repl);
  }
  s = s.toLowerCase();
  s = s.replace(/(?<=[a-zа-я])['’`;]|['’`;](?=[a-zа-я])/g, '');
  s = s.replace(/(?<=[a-zа-я])!(?=[a-zа-я])/g, 'i');
  s = s.replace(/\b([a-zа-я])\.([a-zа-я])(?:\.([a-zа-я]))?\.?(?=\s|$)/g, (_, a, b, c = '') => `${a}${b}${c}`);
  s = s.replace(/v:rgo/g, 'virgo').replace(/\bvrgo\b/g, 'virgo');
  s = s.replace(/dim4ou/g, 'dimcho').replace(/димчоу/g, 'димчо');
  s = s.replace(/6t/g, 'sht');
  s = s.replace(/(?<=[a-zа-я])4|4(?=[a-zа-я])/g, 'ch');
  s = s.replace(/(?<=[a-zа-я])6|6(?=[a-zа-я])/g, 'sh');

  let out = '';
  for (const ch of s) {
    out += CYR_NORM_MAP[ch] ?? ch;
  }
  out = out.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

  out = out
    .replace(/sht|shch/g, 'st')
    .replace(/\b(jluch|zhlach|zhluch)\b/g, 'jlach')
    .replace(/zh|dj|dzh/g, 'j')
    .replace(/tch/g, 'ch')
    .replace(/molets/g, 'molec')
    .replace(/oo/g, 'u')
    .replace(/\bcabriolet\b/g, 'kabriolet')
    .replace(/ts|tz/g, 'c')
    .replace(/\bqvkata\b/g, 'yavkata')
    .replace(/q|ia|ja/g, 'ya')
    .replace(/yu|iu|ju|lyu|liu/g, 'u')
    .replace(/upsurt/g, 'apsurt')
    .replace(/purvi/g, 'parvi')
    .replace(/vulna/g, 'valna')
    .replace(/mrusn/g, 'mrasn')
    .replace(/sulzi/g, 'salzi')
    .replace(/smurt/g, 'smart')
    .replace(/mrun/g, 'mran')
    .replace(/\b(imeil|imeyl|e\s*mail)\b/g, 'email')
    .replace(/\b(taim|taym)\b/g, 'time')
    .replace(/\b(kuchek|kiuchek|kyuchek)\b/g, 'kuchek')
    .replace(/\blogo\s+5\b/g, 'logo5')
    .replace(/riz+iat+a/g, 'riziata')
    .replace(/mitrev+/g, 'mitrev')
    .replace(/dimov+|dimoff/g, 'dimov')
    .replace(/\b(secta|sekta)\b/g, 'sekta')
    .replace(/\bcapo\b/g, 'kapo')
    .replace(/murda\s*boy[sz]/g, 'murdaboiz')
    .replace(/\btrap\s*19(?:\s*connection)?\b/g, 't19c')
    .replace(/\bsto\s*kila\b/g, '100 kila')
    .replace(/\bgol[yi]am\b/g, 'golyam')
    .replace(/\b(imera|i\s*mera)\b/g, 'imera')
    .replace(/y/g, 'i')
    .replace(/w/g, 'v')
    .replace(/x/g, 'ks')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/([a-z])\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  return out;
}

export function uFold(s = '') {
  return String(s || '').replace(/u/g, 'a');
}

/**
 * Compact canonical key for cross-provider dedupe and artist/title equality.
 */
export function nk(raw = '') {
  const stripped = String(raw || '').replace(/\(.*?\)|\[.*?\]/g, ' ');
  return uFold(normBg(stripped));
}

export function splitArtistsNorm(raw = '') {
  const out = [];
  for (const part of String(raw || '').split(ARTIST_SPLIT_RE)) {
    const p = nk(part);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

export function extractSequelNums(raw = '') {
  let t = String(raw || '').replace(/\(.*?\)|\[.*?\]/g, ' ').trim();
  t = t.replace(/^\s*\d{1,2}\s*[.)\-:]?\s+(?=[a-zа-я])/i, '');
  t = t.replace(/\b(logo\s*5|100\s*kila|100\s*кила|15\s*records|4k|360|056|2g)\b/gi, ' ');
  const nums = new Set();
  for (const m of t.matchAll(/(?<=\s)([1-9])(?=$|[^\w])/g)) {
    nums.add(m[1]);
  }
  for (const m of t.matchAll(/(?<=\s)(II|III|IV|VI|I|V)(?=$|[^\w])/g)) {
    const tok = m[1];
    if (tok === 'V' && /[a-z]/.test(t)) continue;
    nums.add(ROMAN_SEQUEL_MAP[tok.toLowerCase()]);
  }
  return nums;
}

export function sigTokens(raw = '', { keepShortBg = false } = {}) {
  const clean = cleanTitleForSearch(raw);
  const toks = normBg(clean).split(' ').filter(Boolean);
  let filtered = toks.filter((t) => (/^\d+$/.test(t) || t.length >= 2) && !STOP_WORDS.has(t));
  if (
    keepShortBg &&
    toks.length >= 2 &&
    (filtered.length === 0 || (filtered.length === 1 && filtered[0].length <= 4 && !/^\d+$/.test(filtered[0])))
  ) {
    filtered = toks.filter((t) => (/^\d+$/.test(t) || t.length >= 2) && !META_STOP_WORDS.has(t));
  }
  return filtered.length > 0 ? filtered : toks;
}

export function isSingleTransposition(a, b) {
  if (a.length !== b.length || a.length < 4) return false;
  const diffs = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      diffs.push(i);
      if (diffs.length > 2) return false;
    }
  }
  return (
    diffs.length === 2 &&
    diffs[1] === diffs[0] + 1 &&
    a[diffs[0]] === b[diffs[1]] &&
    a[diffs[1]] === b[diffs[0]]
  );
}

/**
 * Similarity ratio in [0, 1] equivalent to Python difflib/edit similarity for short words/titles.
 */
export function sequenceSimilarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  const prev = new Uint16Array(n + 1);
  const curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    prev.set(curr);
  }
  const dist = prev[n];
  return 1 - dist / Math.max(m, n);
}

export function tokenFuzzyMatch(tok, hay, hayU, words, wordsU, hayCompactU = '', allowFuzzy = true) {
  const tu = uFold(tok);
  if (/^\d+$/.test(tok)) return words.includes(tok);
  const isAlpha = /^[a-z]+$/.test(tok);

  if (tok.length <= 4) {
    if (words.includes(tok) || wordsU.includes(tu)) return true;
    if (allowFuzzy && tok.length === 4 && isAlpha) {
      if (wordsU.some((w) => isSingleTransposition(tu, w))) return true;
      if (hayCompactU && hayCompactU.includes(tu)) {
        for (let i = 0; i < wordsU.length - 1; i++) {
          if (wordsU[i] + wordsU[i + 1] === tu) return true;
        }
      }
    }
    return false;
  }

  if (hay.includes(tok) || hayU.includes(tu)) return true;
  if (hayCompactU && isAlpha && hayCompactU.includes(tu)) return true;

  if (allowFuzzy && isAlpha) {
    const minRatio = tu.length <= 5 ? 0.8 : 0.78;
    for (const w of wordsU) {
      if (/^[a-z]+$/.test(w) && Math.abs(w.length - tu.length) <= 2 && w.length >= 4) {
        if (sequenceSimilarity(tu, w) >= minRatio) return true;
      }
    }
  }
  return false;
}

export function isArtistExcluded(artistRaw = '', preset) {
  const excluded = preset?.excludedArtists || [];
  if (excluded.length === 0) return false;
  const low = String(artistRaw || '').toLowerCase();
  const norm = nk(artistRaw);
  const parts = splitArtistsNorm(artistRaw);
  for (const ex of excluded) {
    if (!ex || ex.includes('?')) continue;
    const exNorm = nk(ex);
    if (parts.includes(exNorm) || norm === exNorm) return true;
    if (ex.length >= 5 && low.includes(ex)) return true;
  }
  return false;
}

/**
 * Regional anti-homonym validation (protects short/ambiguous artist names from
 * pulling in unrelated foreign artists sharing the same Deezer ID or stage name).
 */
export function isRegionValidated(seed, { title = '', album = '', label = '', contribs = [], fromDedicatedItunes = false }, preset) {
  const blobAll = `${title} ${album} ${label} ${contribs.join(' ')}`;
  if (!seed.allowForeignScripts && FOREIGN_SCRIPT_RE.test(blobAll)) return false;

  const lowBlob = blobAll.toLowerCase();
  const traps = preset?.foreignHomonymTraps?.[seed.key] || [];
  for (const trap of traps) {
    if (lowBlob.includes(String(trap).toLowerCase())) return false;
  }

  if (preset?.id === 'bg') {
    if (NON_BG_CYRILLIC_RE.test(`${title} ${album} ${contribs.join(' ')}`)) return false;
    if (seed.key === 'btr' && (lowBlob.includes('big time rush') || lowBlob.includes('nickelodeon'))) return false;
    if (seed.key === 'riton' && !hasCyrillic(`${title} ${album} ${contribs.join(' ')}`)) {
      if (!['djalma', 'dzhalma', 'elate', 'izpoved', 'don kihot', 'bulgaria', 'balkanton', 'duet riton'].some((h) => lowBlob.includes(h))) {
        return false;
      }
    }
  }

  if (fromDedicatedItunes) return true;
  if (!seed.strictRegion) return true;

  // 1. Bulgarian Cyrillic in title, album, or contributor
  if (preset?.enableCyrillicNormalization && hasCyrillic(`${title} ${album} ${contribs.join(' ')}`)) {
    return true;
  }
  // 2. Whitelisted regional record label (or artist's own label)
  const lblLow = String(label || '').toLowerCase();
  if (lblLow) {
    if ((preset?.regionalLabels || []).some((bl) => lblLow.includes(bl))) return true;
    const lblN = nk(lblLow);
    const dispN = nk(seed.display);
    const latN = nk(seed.latin);
    if ((dispN.length >= 4 && lblN.includes(dispN)) || (latN.length >= 4 && lblN.includes(latN))) return true;
  }
  // 3. Known regional co-artist in contributors
  const selfSet = new Set([nk(seed.display), nk(seed.latin)].filter(Boolean));
  const coSet = preset?.knownRegionalCoartists || new Set();
  for (const c of contribs) {
    const cn = nk(c);
    if (cn && !selfSet.has(cn) && coSet.has(cn)) return true;
  }
  // 4. Regional transliterated title/album hint words
  const padded = ` ${title} ${album} `.toLowerCase();
  if ((preset?.regionalLatinHints || []).some((h) => padded.includes(h))) return true;

  return false;
}

export function buildArtistDisplay(seed, contribs = []) {
  const leadDisp = seed.display;
  const leadLat = seed.latin || translit(leadDisp);
  const ignore = new Set([nk(leadDisp), nk(leadLat)].filter(Boolean));

  for (const tok of String(seed.aliases || '').split(/[\s,/|]+/)) {
    if (tok.length >= 4) {
      const t = nk(tok);
      if (t) ignore.add(t);
    }
  }
  for (const part of splitArtistsNorm(`${leadDisp} ${leadLat}`)) {
    if (part.length >= 3) ignore.add(part);
  }

  const guests = [];
  const seen = new Set();
  for (const rawC of contribs) {
    const c = String(rawC || '').trim();
    const cn = nk(c);
    if (!cn || ignore.has(cn) || seen.has(cn)) continue;
    let overlaps = false;
    for (const x of ignore) {
      if (cn === x || (cn.length >= 4 && (x.includes(cn) || cn.includes(x)))) {
        overlaps = true;
        break;
      }
    }
    if (overlaps) continue;
    seen.add(cn);
    guests.push(c);
  }

  const topGuests = guests.slice(0, 3);
  const artist = topGuests.length ? `${leadDisp}, ${topGuests.join(', ')}` : leadDisp;
  const artistLatin = topGuests.length ? `${leadLat}, ${topGuests.map((g) => translit(g)).join(', ')}` : leadLat;
  return { artist, artistLatin };
}

export function isLikelyEnglishOrForeign(title = '', preset) {
  const keepWords = preset?.keepLatinWords || new Set();
  const clean = String(title || '').replace(/\(.*?\)|\[.*?\]/g, ' ');
  const words = (clean.match(/[A-Za-z]+/g) || []).map((w) => w.toLowerCase());
  if (words.length === 0) return true;
  const engHits = words.filter((w) => keepWords.has(w)).length;
  if (engHits === words.length) return true;
  if (words.length >= 3 && engHits / words.length >= 0.75) return true;
  return false;
}

export function smartSentenceCaseBg(text = '') {
  const s = String(text || '').trim();
  const cyrLetters = [...s].filter((c) => isUpperCyr(c) || isLowerCyr(c));
  if (cyrLetters.length === 0) return s;
  const upperRatio = cyrLetters.filter((c) => isUpperCyr(c)).length / cyrLetters.length;
  if (upperRatio < 0.75) return s;

  return s
    .split(/\s+/)
    .map((w, idx) => {
      if (/^[IVX]+$/.test(w)) return w;
      if (idx === 0) return w[0].toUpperCase() + w.slice(1).toLowerCase();
      return w.toLowerCase();
    })
    .join(' ');
}

const NOISE_YT_RE = new RegExp(
  '\\s*(?:[\\[\\(]\\s*(?:official|официал|video|видео|audio|аудио|lyric|текст|visuali[sz]er|' +
  'hd|4k|prod\\.?|ft\\.?|feat\\.?|с\\s+|live|на\\s+живо|oneshot|\\d{1,2}/\\d{1,2}|[^)\\]]*\\d{4}[^)\\]]*).*?[\\]\\)]|' +
  '[\\[\\(]\\s*(?:official|официал|video|видео|audio|hd|4k).*$|' +
  '(?:official|prod\\.?\\s*by|ft\\.?|feat\\.?|live)\\b.*$|,\\s*\\d{4}\\s*$|\\b20[0-2]\\d\\s*$)',
  'i'
);

export function extractCyrillicCandidatesFromYt(ytTitle = '', origTitle = '', artistLead = '') {
  if (!ytTitle || !hasCyrillic(ytTitle)) return [];
  const origN = nk(origTitle);
  if (!origN || origN.length < 3) return [];
  const origWords = origN.split(' ').filter(Boolean);

  const cands = [];
  const parts = String(ytTitle).split(/\s+(?:[-–—|/]|\/\/)\s+|\s+[|I]\s+(?=(?:official|video|audio|hd|4k|20\d\d))/i);
  for (const rawP of parts) {
    let p = rawP.trim().replace(/^["'„“«»]+|["'„“«»]+$/g, '');
    p = p.replace(NOISE_YT_RE, '');
    p = p.replace(/\s+I\s*$/, '');
    p = p.replace(/\s*[[(*/|]+\s*$/, '');
    p = p.replace(/^["'„“«».,:\-* ]+|["'„“«».,:\-* ]+$/g, '');

    if (artistLead && p.toLowerCase().startsWith(`${artistLead.toLowerCase()} `)) {
      const rest = p.slice(artistLead.length).replace(/^[\s\-–—:,]+/, '');
      if (rest && hasCyrillic(rest)) p = rest;
    }
    p = p.replace(/\s{2,}/g, ' ').trim();
    if (!p || !hasCyrillic(p)) continue;

    const openParen = (p.match(/\(/g) || []).length;
    const closeParen = (p.match(/\)/g) || []).length;
    if (openParen !== closeParen || p.includes('[') || p.includes(']')) continue;

    const nonRomanLat = p.replace(/\b[IVX]+\b/g, '');
    if (hasLatin(nonRomanLat)) continue;
    if (NON_BG_CYRILLIC_RE.test(p)) continue;

    const pn = nk(p);
    if (!pn) continue;
    const pWords = pn.split(' ').filter(Boolean);
    if (Math.abs(pWords.length - origWords.length) > 1) continue;

    const ratio = sequenceSimilarity(pn, origN);
    if (ratio >= 0.85) {
      cands.push({ ratio, title: smartSentenceCaseBg(p) });
    }
  }
  cands.sort((a, b) => b.ratio - a.ratio);
  return cands;
}
