/**
 * Deezer provider:
 *   - Anchor-verified artist ID resolution (with direct artist search & optional interactive picker)
 *   - Artist top tracks + full album discography fetcher (with persistent album cache)
 *   - Direct anchor track fallback when artist ID yields sparse results
 *   - Track / album release date lookup
 */
import { fetchJson, sleep } from '../http.mjs';
import {
  cleanDisplayTitle,
  FOREIGN_SCRIPT_RE,
  hasCyrillic,
  isArtistExcluded,
  isCleanTitle,
  isRegionValidated,
  nk,
  SKIP_TITLE_RE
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

export async function resolveDeezerArtist(seed, { preset, pickCandidate = null } = {}) {
  if (seed.deezerIds?.length > 0) {
    return {
      ids: seed.deezerIds.map((id) => ({ id, name: seed.display, hits: 99, samples: ['explicit-id'] })),
      ambiguous: false
    };
  }

  const exactNames = buildExactNameSet(seed);
  const votes = new Map();

  // 1. Anchor track searches (highest accuracy — eliminates homonyms)
  for (const rawAnchor of seed.anchors || []) {
    const q = rawAnchor.toLowerCase().includes(seed.display.toLowerCase()) || rawAnchor.toLowerCase().includes(seed.latin.toLowerCase())
      ? rawAnchor
      : `${seed.display} ${rawAnchor}`;
    const url = `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=10`;
    const res = (await fetchJson(url, { retries: 2 })) || {};
    for (const tr of (res.data || []).slice(0, 8)) {
      const art = tr.artist || {};
      const aid = art.id;
      const aname = art.name || '';
      const tname = tr.title || '';
      const albname = tr.album?.title || '';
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
    await sleep(75);
  }

  if (votes.size > 0) {
    const sorted = [...votes.values()].sort((a, b) => b.hits - a.hits);
    return { ids: sorted.slice(0, 3), ambiguous: false };
  }

  // 2. Direct artist search fallback (used when no anchors were given or anchors didn't hit)
  const candidates = new Map();
  const queries = [...new Set([seed.display, seed.latin].filter(Boolean))];
  for (const q of queries) {
    const url = `https://api.deezer.com/search/artist?q=${encodeURIComponent(q)}&limit=8`;
    const ares = (await fetchJson(url, { retries: 2 })) || {};
    for (const a of (ares.data || []).slice(0, 6)) {
      if (!a?.id || !(a.nb_album > 0 || a.nb_fan > 0)) continue;
      const na = nk(a.name || '');
      const exact = nameMatches(na, exactNames);
      if (!exact && !pickCandidate) continue;
      if (seed.strictRegion && preset?.enableCyrillicNormalization && !pickCandidate && !hasCyrillic(a.name || '')) {
        continue;
      }
      if (!candidates.has(a.id)) {
        candidates.set(a.id, {
          id: a.id,
          name: a.name || '',
          hits: exact ? 2 : 1,
          nbAlbum: a.nb_album || 0,
          nbFan: a.nb_fan || 0,
          samples: [`albums=${a.nb_album || 0}, fans=${a.nb_fan || 0}`]
        });
      }
    }
    await sleep(75);
  }

  const candList = [...candidates.values()].sort((a, b) => (b.hits - a.hits) || (b.nbFan - a.nbFan) || (b.nbAlbum - a.nbAlbum));
  if (candList.length === 0) {
    return { ids: [], ambiguous: false };
  }

  // If interactive picker is available and no anchors were provided (or multiple close candidates), let the user choose!
  if (pickCandidate && ((seed.anchors || []).length === 0 || candList.length > 1)) {
    const top = candList.slice(0, 6);
    // Hydrate top 2 track titles per candidate so user can recognize the exact artist
    for (const c of top) {
      const topRes = (await fetchJson(`https://api.deezer.com/artist/${c.id}/top?limit=3`, { retries: 1 })) || {};
      const titles = (topRes.data || []).map((t) => t.title).filter(Boolean).slice(0, 3);
      if (titles.length) c.samples = titles;
      await sleep(60);
    }
    const picked = await pickCandidate('Deezer', seed, top);
    if (picked) {
      return { ids: Array.isArray(picked) ? picked : [picked], ambiguous: false };
    }
    return { ids: [], ambiguous: false };
  }

  // Batch auto-resolve: check top tracks for regional validation if strictRegion or multiple candidates
  const exactOnly = candList.filter((c) => nameMatches(nk(c.name), exactNames));
  if (exactOnly.length === 0) {
    return { ids: [], ambiguous: true };
  }

  if (exactOnly.length === 1 && !seed.strictRegion) {
    return { ids: [exactOnly[0]], ambiguous: (seed.anchors || []).length === 0 };
  }

  // Validate candidates via their top tracks
  const validated = [];
  for (const c of exactOnly.slice(0, 4)) {
    const topRes = (await fetchJson(`https://api.deezer.com/artist/${c.id}/top?limit=5`, { retries: 1 })) || {};
    const tracks = topRes.data || [];
    const validHits = tracks.filter((t) =>
      isRegionValidated(seed, { title: t.title || '', album: t.album?.title || '', contribs: [c.name] }, preset)
    ).length;
    if (validHits > 0) {
      validated.push({ ...c, hits: validHits, samples: tracks.slice(0, 3).map((t) => t.title).filter(Boolean) });
    }
    await sleep(65);
  }

  validated.sort((a, b) => (b.hits - a.hits) || (b.nbFan - a.nbFan));
  return {
    ids: validated.slice(0, 2),
    ambiguous: validated.length === 0 || (validated.length > 1 && (seed.anchors || []).length === 0)
  };
}

export async function fetchDeezerArtistTracks(
  seed,
  dzIds,
  { albumCache, itRowsByNt, itDateByTitle, preset, currentYear }
) {
  const rawCands = [];
  const seenDzLocal = new Set();
  const minY = seed.minYear;
  const dzIdSet = new Set(dzIds);

  for (const dzAid of dzIds.slice(0, 2)) {
    const topData = (await fetchJson(`https://api.deezer.com/artist/${dzAid}/top?limit=50`, { retries: 2 })) || {};
    const albumIds = [];
    const seenAlbs = new Set();

    for (const t of topData.data || []) {
      const albId = t.album?.id;
      if (albId && !seenAlbs.has(albId)) {
        seenAlbs.add(albId);
        albumIds.push(albId);
      }
    }
    await sleep(70);

    const albsData = (await fetchJson(`https://api.deezer.com/artist/${dzAid}/albums?limit=30`, { retries: 2 })) || {};
    for (const a of (albsData.data || []).slice(0, 25)) {
      if (a?.id && !seenAlbs.has(a.id)) {
        seenAlbs.add(a.id);
        albumIds.push(a.id);
      }
    }
    await sleep(70);

    for (const albId of albumIds.slice(0, 26)) {
      const cacheKey = String(albId);
      let ad = albumCache.get(cacheKey);
      if (!ad) {
        const fetched = await fetchJson(`https://api.deezer.com/album/${albId}`, { retries: 2 });
        if (fetched && fetched.id) {
          ad = {
            id: fetched.id,
            title: fetched.title || '',
            label: fetched.label || '',
            release_date: fetched.release_date || '',
            cover: fetched.cover_xl || fetched.cover_big || '',
            tracks: (fetched.tracks?.data || []).map((tr) => ({
              id: tr.id,
              title: tr.title || '',
              rank: tr.rank || 0,
              preview: Boolean(tr.preview),
              artist: tr.artist?.name || '',
              artist_id: tr.artist?.id || null
            }))
          };
          albumCache.set(cacheKey, ad);
        } else {
          ad = null;
        }
        await sleep(65);
      }

      if (!ad) continue;
      const albTitle = ad.title || '';
      const albLabel = ad.label || '';
      const albRd = String(ad.release_date || '').slice(0, 4);
      const albYrNum = /^\d{4}$/.test(albRd) ? Number(albRd) : null;
      const albYr = albYrNum && albYrNum >= minY && albYrNum <= currentYear ? albYrNum : null;
      const albCov = ad.cover || '';

      if (SKIP_TITLE_RE.test(albTitle) || (!seed.allowForeignScripts && FOREIGN_SCRIPT_RE.test(albTitle))) {
        continue;
      }

      for (const tr of ad.tracks || []) {
        const tid = tr.id;
        if (!tid || !tr.preview || seenDzLocal.has(tid)) continue;
        const tname = tr.title || '';
        const aname = tr.artist || '';

        if (tr.artist_id && !dzIdSet.has(tr.artist_id)) {
          const na = nk(aname);
          if (!na.includes(nk(seed.display)) && !na.includes(nk(seed.latin))) continue;
        }
        if (!isCleanTitle(tname, { allowInstrumental: seed.allowInstrumental, allowForeignScripts: seed.allowForeignScripts })) {
          continue;
        }
        if (isArtistExcluded(aname, preset)) continue;

        const contribs = aname.split(/[,&]/).map((x) => x.trim()).filter(Boolean);
        if (!isRegionValidated(seed, { title: tname, album: albTitle, label: albLabel, contribs, fromDedicatedItunes: false }, preset)) {
          continue;
        }

        seenDzLocal.add(tid);

        const cleanT = cleanDisplayTitle(tname);
        const nt = nk(cleanT);
        const yrCands = [];
        if (albYr) yrCands.push(albYr);
        if (itRowsByNt?.has(nt)) {
          for (const y of itRowsByNt.get(nt)) {
            if (y >= minY) yrCands.push(y);
          }
        }
        if (itDateByTitle?.has(nt)) {
          const dispN = nk(seed.display);
          const latN = nk(seed.latin);
          for (const { na, y } of itDateByTitle.get(nt)) {
            if (y >= minY && (na.includes(dispN) || na.includes(latN))) {
              yrCands.push(y);
            }
          }
        }
        const bestYr = yrCands.length > 0 ? Math.min(...yrCands) : Math.max(minY, Math.min(currentYear, 2020));

        rawCands.push({
          source: 'deezer',
          itunesId: null,
          deezerId: tid,
          rawTitle: tname,
          title: cleanT,
          apiArtist: aname || seed.latin,
          contribs,
          album: albTitle,
          year: bestYr,
          rank: tr.rank || 0,
          previewUrl: null,
          coverUrl: albCov,
          listenUrl: `https://www.deezer.com/track/${tid}`
        });
      }
    }
  }

  return { rawCands, seenDzLocal };
}

export async function fetchDeezerAnchorTracksFallback(seed, { seenDzLocal, preset, currentYear }) {
  const out = [];
  const minY = seed.minYear;
  const aliasTokens = String(seed.aliases || '').split(/\s+/).map((t) => nk(t)).filter((t) => t.length >= 5);

  for (const rawAnchor of seed.anchors || []) {
    const q = rawAnchor.toLowerCase().includes(seed.display.toLowerCase()) || rawAnchor.toLowerCase().includes(seed.latin.toLowerCase())
      ? rawAnchor
      : `${seed.display} ${rawAnchor}`;
    const res = (await fetchJson(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=8`, { retries: 2 })) || {};
    for (const tr of (res.data || []).slice(0, 5)) {
      const tid = tr.id;
      if (!tid || !tr.preview || seenDzLocal.has(tid)) continue;
      const tname = tr.title || '';
      const aname = tr.artist?.name || '';
      const alb = tr.album || {};
      const albTitle = alb.title || '';
      if (!isCleanTitle(tname, { allowInstrumental: seed.allowInstrumental, allowForeignScripts: seed.allowForeignScripts })) {
        continue;
      }
      if (isArtistExcluded(aname, preset)) continue;
      const na = nk(aname);
      if (!na.includes(nk(seed.display)) && !na.includes(nk(seed.latin)) && !aliasTokens.some((tok) => na.includes(tok))) {
        continue;
      }
      const contribs = aname.split(/[,&]/).map((x) => x.trim()).filter(Boolean);
      if (!isRegionValidated(seed, { title: tname, album: albTitle, contribs, fromDedicatedItunes: false }, preset)) {
        continue;
      }
      seenDzLocal.add(tid);
      out.push({
        source: 'deezer',
        itunesId: null,
        deezerId: tid,
        rawTitle: tname,
        title: cleanDisplayTitle(tname),
        apiArtist: aname || seed.latin,
        contribs,
        album: albTitle,
        year: Math.min(currentYear, Math.max(minY, 2005)),
        rank: tr.rank || 0,
        previewUrl: null,
        coverUrl: alb.cover_xl || alb.cover_big || '',
        listenUrl: `https://www.deezer.com/track/${tid}`
      });
    }
    await sleep(75);
  }
  return out;
}

export async function fetchDeezerTrackDates(deezerId, { minYear = 1950 } = {}) {
  const data = await fetchJson(`https://api.deezer.com/track/${encodeURIComponent(deezerId)}`, { retries: 3 });
  if (!data || typeof data !== 'object') {
    return { trackYear: null, albumYear: null };
  }
  const trRd = String(data.release_date || '').slice(0, 4);
  const albRd = String(data.album?.release_date || '').slice(0, 4);
  const trackYear = /^\d{4}$/.test(trRd) && Number(trRd) >= minYear ? Number(trRd) : null;
  const albumYear = /^\d{4}$/.test(albRd) && Number(albRd) >= minYear ? Number(albRd) : null;
  return { trackYear, albumYear };
}

export function parseDeezerTrackId(input) {
  const str = String(input || '').trim();
  if (!str) return null;
  if (/^\d{4,15}$/.test(str)) return Number(str);
  const m = str.match(/deezer\.com\/(?:[a-z]{2}\/)?track\/(\d{4,15})/i);
  return m ? Number(m[1]) : null;
}

export async function fetchDeezerTrackById(trackId, { minYear = 1950, currentYear = new Date().getUTCFullYear() } = {}) {
  const id = parseDeezerTrackId(trackId);
  if (!id) return null;
  const tr = await fetchJson(`https://api.deezer.com/track/${encodeURIComponent(id)}`, { retries: 3 });
  if (!tr || typeof tr !== 'object' || tr.error || !tr.id) return null;

  const contribs = [];
  if (tr.artist?.name) contribs.push(tr.artist.name);
  for (const c of tr.contributors || []) {
    if (c?.name && !contribs.includes(c.name)) contribs.push(c.name);
  }
  const rawTitle = tr.title || tr.title_short || '';
  const rd = String(tr.release_date || tr.album?.release_date || '').slice(0, 4);
  const yrNum = /^\d{4}$/.test(rd) ? Number(rd) : null;
  const year = yrNum && yrNum >= minYear && yrNum <= currentYear ? yrNum : currentYear;

  return {
    source: 'deezer',
    itunesId: null,
    deezerId: Number(tr.id),
    rawTitle,
    title: cleanDisplayTitle(rawTitle),
    apiArtist: tr.artist?.name || contribs[0] || '',
    contribs,
    album: tr.album?.title || '',
    year,
    rank: Number(tr.rank) || 0,
    hasPreview: Boolean(tr.preview),
    previewUrl: null,
    coverUrl: tr.album?.cover_xl || tr.album?.cover_big || tr.album?.cover_medium || '',
    listenUrl: tr.link || `https://www.deezer.com/track/${tr.id}`
  };
}

export async function searchDeezerTracks(artist = '', title = '', { limit = 8 } = {}) {
  const q = [artist, title].map((s) => String(s || '').trim()).filter(Boolean).join(' ');
  if (!q) return [];
  const data = (await fetchJson(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${Math.min(25, Math.max(1, limit))}`, { retries: 2 })) || {};
  const out = [];
  for (const tr of data.data || []) {
    if (!tr?.id) continue;
    const rawTitle = tr.title || '';
    const aname = tr.artist?.name || '';
    out.push({
      source: 'deezer',
      deezerId: Number(tr.id),
      itunesId: null,
      rawTitle,
      title: cleanDisplayTitle(rawTitle),
      apiArtist: aname,
      contribs: aname ? aname.split(/[,&]/).map((x) => x.trim()).filter(Boolean) : [],
      album: tr.album?.title || '',
      year: null,
      rank: Number(tr.rank) || 0,
      hasPreview: Boolean(tr.preview),
      previewUrl: null,
      coverUrl: tr.album?.cover_xl || tr.album?.cover_big || '',
      listenUrl: tr.link || `https://www.deezer.com/track/${tr.id}`
    });
  }
  return out;
}
