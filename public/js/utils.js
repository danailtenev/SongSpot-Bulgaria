import { normalizeBgPhonetic } from './searchEngine.js?v=9';

export const ALL_STAGES = [
  { sec: 0.1, weight: 5.5 },
  { sec: 0.5, weight: 8.5 },
  { sec: 2, weight: 13 },
  { sec: 8, weight: 33 },
  { sec: 15, weight: 40 }
];

export const DIFF_ACCENT_HEX = {
  1: '#19df70',
  2: '#ffca12',
  3: '#ff7517',
  4: '#f04444',
  5: '#9748dd'
};

export const FALLBACK_COVER_THUMB = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 60 60"><rect width="60" height="60" fill="#18221a"/><circle cx="30" cy="30" r="14" fill="none" stroke="#19df70" stroke-width="3" opacity="0.6"/></svg>'
)}`;

/**
 * Automatically enables the Christmas seasonal theme between Dec 1 and Jan 5 (Europe/Sofia)
 * unless the player explicitly toggles it on or off in UI Options.
 */
export function isChristmasSeasonInSofia(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Sofia',
      month: 'numeric',
      day: 'numeric'
    }).formatToParts(now);
    const map = {};
    for (const p of parts) map[p.type] = Number(p.value);
    const m = map.month;
    const d = map.day;
    return m === 12 || (m === 1 && d <= 5);
  } catch {
    const m = now.getMonth() + 1;
    const d = now.getDate();
    return m === 12 || (m === 1 && d <= 5);
  }
}

export function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function copyTextToClipboard(text) {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove();
  };
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(fallback);
  }
  fallback();
  return Promise.resolve();
}

const BG_LATIN_LOWER = {
  'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e',
  'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l',
  'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's',
  'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'ts', 'ч': 'ch',
  'ш': 'sh', 'щ': 'sht', 'ъ': 'a', 'ь': 'y', 'ю': 'yu', 'я': 'ya'
};

export function isUpperCyrillic(ch) {
  return Boolean(ch && ch >= 'А' && ch <= 'Я');
}

export function isLowerCyrillic(ch) {
  return Boolean(ch && ch >= 'а' && ch <= 'я');
}

export function transliterateBgToLatin(raw = '') {
  const str = String(raw || '');
  if (!/[А-Яа-я]/.test(str)) return str;
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (isLowerCyrillic(ch)) {
      out += BG_LATIN_LOWER[ch] ?? ch;
    } else if (isUpperCyrillic(ch)) {
      const mapped = BG_LATIN_LOWER[ch.toLowerCase()] ?? ch;
      if (mapped.length === 1) {
        out += mapped.toUpperCase();
      } else {
        const prev = i > 0 ? str[i - 1] : '';
        const next = i + 1 < str.length ? str[i + 1] : '';
        const allCapsWord = (isUpperCyrillic(prev) || isUpperCyrillic(next)) && !isLowerCyrillic(next);
        out += allCapsWord ? mapped.toUpperCase() : (mapped[0].toUpperCase() + mapped.slice(1));
      }
    } else {
      out += ch;
    }
  }
  return out;
}

export function formatSongTitle(song, scriptMode = 'cyrillic') {
  if (!song) return '';
  return scriptMode === 'latin' ? (song.titleLatin || transliterateBgToLatin(song.title)) : song.title;
}

export function formatSongArtist(song, scriptMode = 'cyrillic') {
  if (!song) return '';
  return scriptMode === 'latin' ? (song.artistLatin || transliterateBgToLatin(song.artist)) : song.artist;
}

export function formatSongAlbum(song, scriptMode = 'cyrillic') {
  if (!song || !song.album) return '';
  return scriptMode === 'latin' ? transliterateBgToLatin(song.album) : song.album;
}

export function formatCompactViews(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(num >= 10_000_000 ? 1 : 2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(num);
}

export function buildSpotifyUrl(song) {
  if (song?.spotifyId) {
    return `https://open.spotify.com/track/${encodeURIComponent(song.spotifyId)}`;
  }
  const primaryArtist = (song?.apiArtist || song?.artist || '')
    .split(/[,&]/)[0]
    .replace(/\s*\(.*?\)/g, '')
    .trim();
  const cleanTitle = (song?.apiTitle || song?.title || '')
    .replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?)[^\)\]]*[\)\]]/gi, '')
    .replace(/\s*-\s*Single\b/gi, '')
    .trim();
  const query = `${primaryArtist} ${cleanTitle}`.trim();
  return `https://open.spotify.com/search/${encodeURIComponent(query)}`;
}

const ARTIST_SPLIT_RE = /[,&+/]|\s+(?:и|x|х|feat\.?|ft\.?|and|vs\.?|with)\s+/i;

export function extractNormalizedArtists(song) {
  if (!song) return new Set();
  const out = new Set();
  for (const field of [song.artist, song.artistLatin, song.apiArtist]) {
    if (!field) continue;
    for (const part of String(field).split(ARTIST_SPLIT_RE)) {
      const norm = normalizeBgPhonetic(part.replace(/\(.*?\)|\[.*?\]/g, ' '));
      if (norm && norm.length >= 2) out.add(norm);
    }
  }
  const featMatches = String(song.title || '').matchAll(/(?:feat\.?|ft\.?)\s+([^)\]]+)/gi);
  for (const m of featMatches) {
    for (const part of m[1].split(ARTIST_SPLIT_RE)) {
      const norm = normalizeBgPhonetic(part);
      if (norm && norm.length >= 2) out.add(norm);
    }
  }
  return out;
}

export function isMatchingArtist(guessSong, targetSong) {
  const guessArtists = extractNormalizedArtists(guessSong);
  if (guessArtists.size === 0) return false;
  const targetArtists = extractNormalizedArtists(targetSong);
  for (const a of guessArtists) {
    if (targetArtists.has(a)) return true;
  }
  return false;
}

export function isMatchingTrack(guessSong, targetSong) {
  if (!guessSong || !targetSong) return false;
  if (guessSong.id === targetSong.id) return true;
  return (
    normalizeBgPhonetic(guessSong.title) === normalizeBgPhonetic(targetSong.title) &&
    normalizeBgPhonetic(guessSong.artist) === normalizeBgPhonetic(targetSong.artist)
  );
}
