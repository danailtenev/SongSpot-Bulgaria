/**
 * Apple Music / iTunes Store provider (country-scoped via preset.country):
 *   - Anchor-verified artist ID resolution (plus direct artist search & interactive picker)
 *   - Dedicated artist discography lookup (/lookup?id=...&entity=song)
 *   - Artist-batch & targeted track catalog search for release year + Cyrillic title indexing
 */
import { fetchJson, sleep } from '../http.mjs';
import {
  cleanDisplayTitle,
  isArtistExcluded,
  isCleanTitle,
  isRegionValidated,
  nk
} from '../text.mjs';

function buildExactNameSet(seed) {
  const names = new Set([nk(seed.display), nk(seed.latin)].filter(Boolean));
  for (const part of String(seed.aliases || '').split(/\s*[,/|]\s*/)) {
    const n = nk(part);
    if (n && n.length >= 3) names.add(n);
  }
  return names;
}

function nameMatches(normArtist, exactNames) {
  if (!normArtist) return false;
  if (exactNames.has(normArtist)) return true;
  for (const en of exactNames) {
    if (en && (en === normArtist || (en.length >= 5 && (en.includes(normArtist) || normArtist.includes(en))))) {
      return true;
    }
  }
  return false;
}

export async function resolveItunesArtist(seed, { preset, pickCandidate = null } = {}) {
  if (seed.itunesIds?.length > 0) {
    return {
      ids: seed.itunesIds.map((id) => ({ id, name: seed.display, hits: 99, samples: ['explicit-id'] })),
      ambiguous: false
    };
  }

  const country = preset?.country || 'BG';
  const exactNames = buildExactNameSet(seed);
  const votes = new Map();

  // 1. Anchor song search
  for (const rawAnchor of (seed.anchors || []).slice(0, 3)) {
    const term = rawAnchor.toLowerCase().includes(seed.display.toLowerCase()) || rawAnchor.toLowerCase().includes(seed.latin.toLowerCase())
      ? rawAnchor
      : `${seed.display} ${rawAnchor}`;
    const qs = new URLSearchParams({ term, country, entity: 'song', limit: '10' });
    const ires = (await fetchJson(`https://itunes.apple.com/search?${qs}`, { retries: 2 })) || {};
    for (const r of (ires.results || []).slice(0, 8)) {
      const aid = r.artistId;
      const aname = r.artistName || '';
      const tname = r.trackName || '';
      const albname = r.collectionName || '';
      const na = nk(aname);
      if (!aid || !na) continue;
      if (!isRegionValidated(seed, { title: tname, album: albname, contribs: [aname] }, preset)) continue;
      if (nameMatches(na, exactNames)) {
        const rec = votes.get(aid) || { id: aid, name: aname, hits: 0, samples: [] };
        rec.hits += 1;
        if (rec.samples.length < 3 && tname && !rec.samples.includes(tname)) {
          rec.samples.push(tname);
        }
        votes.set(aid, rec);
      }
    }
    await sleep(500);
  }

  if (votes.size > 0) {
    const sorted = [...votes.values()].sort((a, b) => b.hits - a.hits);
    return { ids: sorted.slice(0, 3), ambiguous: false };
  }

  // 2. Direct artist search fallback
  const candidates = new Map();
  for (const term of [...new Set([seed.display, seed.latin].filter(Boolean))]) {
    const qs = new URLSearchParams({ term, country, entity: 'musicArtist', limit: '6' });
    const ares = (await fetchJson(`https://itunes.apple.com/search?${qs}`, { retries: 2 })) || {};
    for (const a of (ares.results || []).slice(0, 5)) {
      if (!a?.artistId) continue;
      const na = nk(a.artistName || '');
      const exact = nameMatches(na, exactNames);
      if (!exact && !pickCandidate) continue;
      if (!candidates.has(a.artistId)) {
        candidates.set(a.artistId, {
          id: a.artistId,
          name: a.artistName || '',
          hits: exact ? 2 : 1,
          samples: [a.primaryGenreName || 'Artist']
        });
      }
    }
    await sleep(450);
  }

  const candList = [...candidates.values()].sort((a, b) => b.hits - a.hits);
  if (candList.length === 0) return { ids: [], ambiguous: false };

  if (pickCandidate && ((seed.anchors || []).length === 0 || candList.length > 1)) {
    const picked = await pickCandidate(`Apple Music (${country})`, seed, candList.slice(0, 6));
    if (picked) {
      return { ids: Array.isArray(picked) ? picked : [picked], ambiguous: false };
    }
    return { ids: [], ambiguous: false };
  }

  return {
    ids: candList.slice(0, 2),
    ambiguous: candList.length > 1 && (seed.anchors || []).length === 0
  };
}

export async function fetchItunesArtistTracks(seed, itIds, { preset, currentYear }) {
  const country = preset?.country || 'BG';
  const minY = seed.minYear;
  const rawCands = [];
  const itRowsByNt = new Map();

  for (const itAid of (itIds || []).slice(0, 1)) {
    const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(itAid)}&country=${encodeURIComponent(country)}&entity=song&limit=100`;
    const ires = (await fetchJson(url, { retries: 2 })) || {};
    for (const r of ires.results || []) {
      if (r.wrapperType !== 'track' || r.kind !== 'song') continue;
      const tname = r.trackName || '';
      const aname = r.artistName || '';
      const albname = r.collectionName || '';
      const prev = r.previewUrl || '';
      if (!prev || !isCleanTitle(tname, { allowInstrumental: seed.allowInstrumental, allowForeignScripts: seed.allowForeignScripts })) {
        continue;
      }
      if (isArtistExcluded(aname, preset)) continue;
      const rd = String(r.releaseDate || '').slice(0, 4);
      const yrNum = /^\d{4}$/.test(rd) ? Number(rd) : null;
      const yr = yrNum && yrNum >= minY && yrNum <= currentYear ? yrNum : null;
      const cleanT = cleanDisplayTitle(tname);
      const nt = nk(cleanT);
      if (!nt) continue;
      if (yr) {
        if (!itRowsByNt.has(nt)) itRowsByNt.set(nt, []);
        itRowsByNt.get(nt).push(yr);
      }
      if (!isRegionValidated(seed, { title: tname, album: albname, contribs: [aname], fromDedicatedItunes: true }, preset)) {
        continue;
      }
      rawCands.push({
        source: 'itunes',
        itunesId: r.trackId || null,
        deezerId: null,
        rawTitle: tname,
        title: cleanT,
        apiArtist: aname,
        contribs: aname.split(/[,&]/).map((x) => x.trim()).filter(Boolean),
        album: albname,
        year: yr || Math.min(currentYear, Math.max(minY, 2005)),
        rank: 45000,
        previewUrl: prev,
        coverUrl: String(r.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
        listenUrl: r.trackViewUrl || ''
      });
    }
    await sleep(420);
  }

  return { rawCands, itRowsByNt };
}

export async function fetchItunesAnchorTracksFallback(seed, { preset, currentYear }) {
  const country = preset?.country || 'BG';
  const minY = seed.minYear;
  const out = [];
  const queries = (seed.anchors || []).length > 0 ? seed.anchors.slice(0, 3) : [seed.display];

  for (const rawQ of queries) {
    const term = rawQ.toLowerCase().includes(seed.display.toLowerCase()) || rawQ.toLowerCase().includes(seed.latin.toLowerCase())
      ? rawQ
      : `${seed.display} ${rawQ}`;
    const qs = new URLSearchParams({ term, country, entity: 'song', limit: '25' });
    const ires = (await fetchJson(`https://itunes.apple.com/search?${qs}`, { retries: 2 })) || {};
    for (const r of ires.results || []) {
      const tname = r.trackName || '';
      const aname = r.artistName || '';
      const albname = r.collectionName || '';
      const prev = r.previewUrl || '';
      if (!prev || !isCleanTitle(tname, { allowInstrumental: seed.allowInstrumental, allowForeignScripts: seed.allowForeignScripts })) {
        continue;
      }
      if (isArtistExcluded(aname, preset)) continue;
      const na = nk(aname);
      if (!na.includes(nk(seed.display)) && !na.includes(nk(seed.latin))) continue;
      if (!isRegionValidated(seed, { title: tname, album: albname, contribs: [aname], fromDedicatedItunes: false }, preset)) {
        continue;
      }
      const rd = String(r.releaseDate || '').slice(0, 4);
      const yrNum = /^\d{4}$/.test(rd) ? Number(rd) : null;
      const yr = yrNum && yrNum >= minY && yrNum <= currentYear ? yrNum : Math.min(currentYear, Math.max(minY, 2005));
      out.push({
        source: 'itunes',
        itunesId: r.trackId || null,
        deezerId: null,
        rawTitle: tname,
        title: cleanDisplayTitle(tname),
        apiArtist: aname,
        contribs: aname.split(/[,&]/).map((x) => x.trim()).filter(Boolean),
        album: albname,
        year: yr,
        rank: 50000,
        previewUrl: prev,
        coverUrl: String(r.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
        listenUrl: r.trackViewUrl || ''
      });
    }
    await sleep(500);
  }
  return out;
}

export async function searchItunesCatalog(term, { country = 'BG', limit = 200 } = {}) {
  const qs = new URLSearchParams({ term, country, entity: 'song', limit: String(limit) });
  const data = await fetchJson(`https://itunes.apple.com/search?${qs}`, { retries: 3, timeoutMs: 14000 });
  if (!data || !Array.isArray(data.results)) return [];
  const rows = [];
  for (const r of data.results) {
    const rd = String(r.releaseDate || '').slice(0, 4);
    if (!/^\d{4}$/.test(rd)) continue;
    rows.push({
      a: r.artistName || '',
      t: r.trackName || '',
      y: Number(rd)
    });
  }
  return rows;
}
