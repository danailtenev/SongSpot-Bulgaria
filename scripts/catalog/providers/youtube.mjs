/**
 * Pluggable YouTube metadata & view-count provider with full v3 strict verification.
 *
 * Supports TWO backends behind one identical verification/scoring engine:
 *   1. `yt-dlp`      — Free, no quota limits, shells out to the `yt-dlp` CLI binary
 *   2. `youtube-api` — Official Google Cloud YouTube Data API v3 (`YOUTUBE_API_KEY`),
 *                      zero external binaries, batched video stats + exact publishedAt & description
 *
 * `auto` mode prefers `youtube-api` when YOUTUBE_API_KEY is supplied and falls back
 * gracefully to `yt-dlp` on 403 quotaExceeded if `yt-dlp` is installed.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fetchJson, sleep } from '../http.mjs';
import {
  BAD_VIDEO_BASE_RE,
  BG_FUNC_WORDS,
  cleanTitleForSearch,
  extractSequelNums,
  normBg,
  SAFE_SEARCH_STRIP_RE,
  sigTokens,
  tokenFuzzyMatch,
  uFold
} from '../text.mjs';

const execFileAsync = promisify(execFile);

export class YoutubeQuotaError extends Error {
  constructor(message = 'YouTube Data API v3 daily quota exceeded') {
    super(message);
    this.name = 'YoutubeQuotaError';
    this.code = 'YOUTUBE_QUOTA_EXCEEDED';
  }
}

export function parseIso8601DurationSeconds(iso = '') {
  const m = String(iso || '').match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!m) return 0;
  return (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0);
}

export function extractTopicReleasedOn(description = '') {
  const m = String(description || '').match(/Released on:\s*(\d{4}-\d{2}-\d{2})/i);
  return m ? m[1] : null;
}

export function normalizeUploadDate(raw = '') {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return null;
}

export function parseYoutubeVideoId(input = '') {
  const str = String(input || '').trim();
  if (!str) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(str)) return str;
  const patterns = [
    /(?:youtube\.com|music\.youtube\.com)\/watch\?(?:[^\s#]*&)?v=([A-Za-z0-9_-]{11})/i,
    /youtu\.be\/([A-Za-z0-9_-]{11})/i,
    /youtube\.com\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/i
  ];
  for (const re of patterns) {
    const m = str.match(re);
    if (m) return m[1];
  }
  return null;
}

export function extractYoutubeIdsFromText(text = '') {
  const str = String(text || '');
  const found = [];
  const re = /(?:(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?(?:[^\s#]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/))([A-Za-z0-9_-]{11})/gi;
  for (const m of str.matchAll(re)) {
    if (!found.includes(m[1])) found.push(m[1]);
  }
  return found;
}

let cachedYtDlpCheck = new Map();

export async function isYtDlpAvailable(ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp') {
  if (cachedYtDlpCheck.has(ytDlpBin)) return cachedYtDlpCheck.get(ytDlpBin);
  try {
    const { stdout } = await execFileAsync(ytDlpBin, ['--version'], { timeout: 6000 });
    const ver = String(stdout || '').trim();
    const ok = ver.length > 0;
    cachedYtDlpCheck.set(ytDlpBin, ok);
    return ok;
  } catch {
    cachedYtDlpCheck.set(ytDlpBin, false);
    return false;
  }
}

export async function searchYtDlp(query, limit = 8, { ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp' } = {}) {
  const args = [
    '--flat-playlist',
    '--dump-json',
    '--no-warnings',
    '--ignore-errors',
    '--socket-timeout', '14',
    `ytsearch${limit}:${query}`
  ];
  try {
    const { stdout } = await execFileAsync(ytDlpBin, args, {
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024
    });
    const entries = [];
    for (const line of String(stdout || '').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj?.id) {
          entries.push({
            id: obj.id,
            title: obj.title || '',
            channel: obj.channel || obj.uploader || '',
            description: obj.description || '',
            duration: Number(obj.duration) || 0,
            view_count: Number(obj.view_count) || 0,
            publishDate: normalizeUploadDate(obj.upload_date || obj.release_date || '')
          });
        }
      } catch {
        // skip malformed line
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export async function hydrateYtDlpVideo(videoId, { ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp' } = {}) {
  const args = [
    '--dump-json',
    '--no-warnings',
    '--skip-download',
    '--socket-timeout', '14',
    `https://www.youtube.com/watch?v=${videoId}`
  ];
  try {
    const { stdout } = await execFileAsync(ytDlpBin, args, {
      timeout: 25000,
      maxBuffer: 8 * 1024 * 1024
    });
    const line = String(stdout || '').split('\n').find((l) => l.trim().startsWith('{'));
    if (!line) return null;
    const obj = JSON.parse(line);
    return {
      id: obj.id || videoId,
      title: obj.title || '',
      channel: obj.channel || obj.uploader || '',
      description: obj.description || '',
      duration: Number(obj.duration) || 0,
      view_count: Number(obj.view_count) || 0,
      publishDate: normalizeUploadDate(obj.upload_date || obj.release_date || '')
    };
  } catch {
    return null;
  }
}

export async function fetchYoutubeVideoById(videoId, {
  provider = 'auto',
  apiKey = process.env.YOUTUBE_API_KEY || '',
  ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp'
} = {}) {
  const id = parseYoutubeVideoId(videoId);
  if (!id) return null;

  const tryApi = async () => {
    if (!apiKey) return null;
    let quotaTripped = false;
    const qs = new URLSearchParams({
      part: 'snippet,statistics,contentDetails',
      id,
      key: apiKey
    });
    const data = await fetchJson(`https://www.googleapis.com/youtube/v3/videos?${qs}`, {
      retries: 2,
      timeoutMs: 14000,
      onQuotaError: (_s, body) => {
        if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded/i.test(body || '')) {
          quotaTripped = true;
          return true;
        }
        return false;
      }
    });
    if (quotaTripped) throw new YoutubeQuotaError();
    const v = data?.items?.[0];
    if (!v?.id) return null;
    const desc = v.snippet?.description || '';
    return {
      youtubeId: v.id,
      youtubeViews: Number(v.statistics?.viewCount) || 0,
      ytTitle: v.snippet?.title || '',
      ytChannel: v.snippet?.channelTitle || '',
      duration: parseIso8601DurationSeconds(v.contentDetails?.duration || ''),
      publishDate: normalizeUploadDate(v.snippet?.publishedAt || ''),
      releasedOn: extractTopicReleasedOn(desc)
    };
  };

  const tryYtDlp = async () => {
    const obj = await hydrateYtDlpVideo(id, { ytDlpBin });
    if (!obj) return null;
    return {
      youtubeId: obj.id || id,
      youtubeViews: Number(obj.view_count) || 0,
      ytTitle: obj.title || '',
      ytChannel: obj.channel || '',
      duration: Number(obj.duration) || 0,
      publishDate: obj.publishDate || null,
      releasedOn: extractTopicReleasedOn(obj.description || '')
    };
  };

  if (provider === 'youtube-api') return tryApi();
  if (provider === 'yt-dlp') return tryYtDlp();

  if (apiKey) {
    try {
      const viaApi = await tryApi();
      if (viaApi) return viaApi;
    } catch (err) {
      if (!(err instanceof YoutubeQuotaError)) throw err;
    }
  }
  return tryYtDlp();
}

export async function searchYoutubeDataApi(query, limit = 8, { apiKey } = {}) {
  if (!apiKey) throw new Error('Missing Google Cloud YouTube Data API v3 key (YOUTUBE_API_KEY).');

  let quotaTripped = false;
  const checkQuota = (_status, bodyText) => {
    if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded/i.test(bodyText || '')) {
      quotaTripped = true;
      return true;
    }
    return false;
  };

  const searchQs = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    maxResults: String(Math.min(15, Math.max(1, limit))),
    q: query,
    key: apiKey
  });
  const searchData = await fetchJson(`https://www.googleapis.com/youtube/v3/search?${searchQs}`, {
    retries: 2,
    timeoutMs: 14000,
    onQuotaError: checkQuota
  });
  if (quotaTripped) throw new YoutubeQuotaError();

  const items = searchData?.items || [];
  const videoIds = items.map((it) => it?.id?.videoId).filter(Boolean);
  if (videoIds.length === 0) return [];

  // Single batched videos.list call (costs only 1 quota unit for up to 50 IDs!)
  const videosQs = new URLSearchParams({
    part: 'snippet,statistics,contentDetails',
    id: videoIds.join(','),
    key: apiKey
  });
  const videosData = await fetchJson(`https://www.googleapis.com/youtube/v3/videos?${videosQs}`, {
    retries: 2,
    timeoutMs: 14000,
    onQuotaError: checkQuota
  });
  if (quotaTripped) throw new YoutubeQuotaError();

  const byId = new Map();
  for (const v of videosData?.items || []) {
    if (!v?.id) continue;
    byId.set(v.id, {
      id: v.id,
      title: v.snippet?.title || '',
      channel: v.snippet?.channelTitle || '',
      description: v.snippet?.description || '',
      duration: parseIso8601DurationSeconds(v.contentDetails?.duration || ''),
      view_count: Number(v.statistics?.viewCount) || 0,
      publishDate: normalizeUploadDate(v.snippet?.publishedAt || '')
    });
  }

  return videoIds.map((id) => byId.get(id)).filter(Boolean);
}

export function expandArtistTokens(song, preset) {
  const expansions = preset?.artistExpansions || {};
  const primaryRaw = String(song.artist || '').split(/[,&]/)[0].trim();
  const primaryToks = [...new Set(sigTokens(`${primaryRaw} ${song.apiArtist || ''}`))];
  const allArtToks = [...new Set(sigTokens(`${song.artist || ''} ${song.artistLatin || ''} ${song.apiArtist || ''}`))];

  const expandedPrimary = [...primaryToks];
  const expandedAll = [...allArtToks];

  for (const t of primaryToks) {
    for (const extra of expansions[t] || []) {
      if (!expandedPrimary.includes(extra)) expandedPrimary.push(extra);
    }
  }
  for (const t of allArtToks) {
    for (const extra of expansions[t] || []) {
      if (!expandedAll.includes(extra)) expandedAll.push(extra);
    }
  }
  return { expandedPrimary, expandedAll };
}

export function getCandidateTitleSets(song, preset) {
  const sets = [];
  const addTitle = (t) => {
    const toks = sigTokens(t, { keepShortBg: true });
    if (toks.length && !sets.some((s) => s.length === toks.length && s.every((x, i) => x === toks[i]))) {
      sets.push(toks);
    }
  };
  addTitle(song.title || '');
  if (song.apiTitle && song.apiTitle !== song.title) addTitle(song.apiTitle);

  const dispLead = String(song.artist || '').split(/[,(]/)[0].trim().toLowerCase();
  const altKey = `${dispLead}::${String(song.title || '').trim().toLowerCase()}`;
  for (const alt of preset?.altYoutubeTitles?.[altKey] || []) {
    addTitle(alt);
  }
  return sets;
}

export function scoreYoutubeEntry(song, entry, { preset, allowZeroViews = false } = {}) {
  if (!entry || !entry.id) return null;
  const views = Number.isFinite(Number(entry.view_count)) ? Number(entry.view_count) : 0;
  if (views <= 0 && !allowZeroViews) return null;

  const vTitle = String(entry.title || '');
  const vChannel = String(entry.channel || '');
  const vDesc = String(entry.description || '').slice(0, 320);
  const dur = Number(entry.duration) || 0;

  if (BAD_VIDEO_BASE_RE.test(vTitle)) return null;
  if (/\bmashup\b/i.test(vTitle) && !/\bmashup\b/i.test(song.title || '')) return null;
  if (dur > 0 && (dur > 720 || dur < 35)) return null;

  const vArtHay = normBg(`${vTitle} ${vChannel} ${vDesc}`);
  const vArtHayU = uFold(vArtHay);
  const vArtWords = vArtHay.split(' ').filter(Boolean);
  const vArtWordsU = vArtHayU.split(' ').filter(Boolean);
  const vArtCompactU = vArtHayU.replace(/\s+/g, '');

  const { expandedPrimary, expandedAll } = expandArtistTokens(song, preset);
  const primaryHit = expandedPrimary.some((t) =>
    tokenFuzzyMatch(t, vArtHay, vArtHayU, vArtWords, vArtWordsU, vArtCompactU, false)
  );
  const artistHit = primaryHit || expandedAll.some((t) =>
    tokenFuzzyMatch(t, vArtHay, vArtHayU, vArtWords, vArtWordsU, vArtCompactU, false)
  );

  const flatStripped = views === 0 && !vChannel;
  if (!artistHit && !flatStripped) return null;

  const vTitleClean = vTitle.replace(/^\s*\d{1,2}\s*[.)\-:]?\s+(?=[a-zа-я])/i, '');
  const vTitleNorm = normBg(vTitleClean);
  const vTitleU = uFold(vTitleNorm);
  const vTitleWords = vTitleNorm.split(' ').filter(Boolean);
  const vTitleWordsU = vTitleU.split(' ').filter(Boolean);
  const vTitleCompactU = vTitleU.replace(/\s+/g, '');

  // Strict sequel-number parity (Arabic 1..9 & Roman I..VI)
  const songSeq = extractSequelNums(song.title || '');
  const vidSeq = extractSequelNums(vTitle);
  if (songSeq.size > 0) {
    for (const n of songSeq) {
      if (!vidSeq.has(n)) return null;
    }
  } else {
    for (const n of ['2', '3', '4', '5', '6', '7', '8', '9']) {
      if (vidSeq.has(n)) return null;
    }
  }

  // Known BG homonym guards
  if (preset?.id === 'bg') {
    if (/gringod/i.test(song.artist || '') && /\bazis\b|азис/i.test(vTitle)) return null;
    if (/^murda$/i.test(String(song.title || '').trim()) && /murda\s+baby/i.test(vTitle)) return null;
    if (String(song.title || '').trim() === '681' && /whisky|cola/i.test(vTitle)) return null;
  }

  const titleSets = getCandidateTitleSets(song, preset);
  const dashParts = vTitleClean.split(/\s+[-–—•|]\s+/);
  const hasDash = dashParts.length > 1;
  const postDash = dashParts[dashParts.length - 1];
  const postDashNorm = normBg(cleanTitleForSearch(postDash));
  const postDashU = uFold(postDashNorm);
  const postDashWords = postDashNorm.split(' ').filter(Boolean);
  const postDashWordsU = postDashU.split(' ').filter(Boolean);
  const postDashCompactU = postDashU.replace(/\s+/g, '');
  const artUSet = new Set(expandedAll.map((a) => uFold(a)));

  let matchedTitle = false;
  for (const titleToks of titleSets) {
    if (titleToks.length === 1 && BG_FUNC_WORDS.has(titleToks[0])) {
      if (postDashNorm === titleToks[0] || vTitleNorm === titleToks[0]) {
        matchedTitle = true;
        break;
      }
      continue;
    }
    const overlapsArtist = hasDash && titleToks.some((tok) => {
      const tu = uFold(tok);
      if (artUSet.has(tu)) return true;
      for (const a of artUSet) {
        if (a.length >= 5 && (a.includes(tu) || tu.includes(a))) return true;
      }
      return false;
    });

    const tHay = overlapsArtist ? postDashNorm : vTitleNorm;
    const tU = overlapsArtist ? postDashU : vTitleU;
    const tWords = overlapsArtist ? postDashWords : vTitleWords;
    const tWordsU = overlapsArtist ? postDashWordsU : vTitleWordsU;
    const tCompactU = overlapsArtist ? postDashCompactU : vTitleCompactU;

    const hits = titleToks.filter((tok) =>
      tokenFuzzyMatch(tok, tHay, tU, tWords, tWordsU, tCompactU, true)
    ).length;

    if (titleToks.length <= 2) {
      if (hits === titleToks.length) {
        matchedTitle = true;
        break;
      }
    } else if (hits / titleToks.length >= 0.66) {
      matchedTitle = true;
      break;
    }
  }
  if (!matchedTitle) return null;

  const isRemix = /\b(cover|кавър|remix|ремикс|acoustic|акустик|live|на живо)\b/i.test(vTitle)
    && !/\b(remix|ремикс|acoustic|live)\b/i.test(song.title || '');

  const vTcHay = normBg(`${vTitle} ${vChannel}`);
  const vTcU = uFold(vTcHay);
  const vTcWords = vTcHay.split(' ').filter(Boolean);
  const vTcWordsU = vTcU.split(' ').filter(Boolean);
  const vTcCompactU = vTcU.replace(/\s+/g, '');
  const inTitleOrChan = expandedAll.some((t) =>
    tokenFuzzyMatch(t, vTcHay, vTcU, vTcWords, vTcWordsU, vTcCompactU, false)
  );

  if (views > 2_000_000 && !inTitleOrChan) return null;
  if (views > 0 && views < 150 && !inTitleOrChan) return null;
  if (views > 0 && views < 150 && vChannel) {
    const chNorm = normBg(vChannel);
    const chU = uFold(chNorm);
    const chWords = chNorm.split(' ').filter(Boolean);
    const chWordsU = chU.split(' ').filter(Boolean);
    if (!expandedAll.some((t) => tokenFuzzyMatch(t, chNorm, chU, chWords, chWordsU, '', true))) {
      return null;
    }
  }

  return {
    videoId: entry.id,
    views: Math.floor(views),
    ytTitle: vTitle,
    ytChannel: vChannel,
    publishDate: entry.publishDate || null,
    releasedOn: extractTopicReleasedOn(entry.description || ''),
    primaryHit,
    inTitleOrChan,
    isRemix,
    needsHydrate: views === 0 || !vChannel
  };
}

export function buildYoutubeQueries(song, preset) {
  const cleanTitle = cleanTitleForSearch(song.title || '');
  const apiArt = String(song.apiArtist || song.artist || '').split(/[,&]/)[0].trim();
  const dispArt = String(song.artist || '').split(/[,&(]/)[0].trim();
  const fullArt = cleanTitleForSearch(String(song.artist || '').replace(/,/g, ' '));
  const titleLat = cleanTitleForSearch(song.titleLatin || '');

  const sanitize = (q) => String(q || '').replace(/[:#?&/\\"`']/g, ' ').replace(/\s+/g, ' ').trim();
  const queries = [];
  const addQ = (q) => {
    const s = sanitize(q);
    if (s && !queries.some((x) => x.toLowerCase() === s.toLowerCase())) queries.push(s);
  };

  const altKey = `${dispArt.toLowerCase()}::${String(song.title || '').trim().toLowerCase()}`;
  for (const alt of preset?.altYoutubeTitles?.[altKey] || []) {
    addQ(`${dispArt} ${alt}`);
  }

  addQ(`${dispArt} ${cleanTitle}`);
  if (fullArt.toLowerCase() !== dispArt.toLowerCase()) addQ(`${fullArt} ${cleanTitle}`);
  addQ(`${apiArt} ${cleanTitle}`);

  // Expand well-known collective stage names into query fallbacks
  const normA = normBg(dispArt);
  const expansions = preset?.artistExpansions || {};
  if (expansions[normA]?.length) {
    addQ(`${expansions[normA].slice(0, 2).join(' ')} ${cleanTitle}`);
  }

  if (titleLat && titleLat.toLowerCase() !== cleanTitle.toLowerCase()) {
    addQ(`${apiArt} ${titleLat}`);
  }
  if (SAFE_SEARCH_STRIP_RE.test(cleanTitle)) {
    SAFE_SEARCH_STRIP_RE.lastIndex = 0;
    const safeTitle = cleanTitle.replace(SAFE_SEARCH_STRIP_RE, ' ').replace(/\s+/g, ' ').trim();
    addQ(`${fullArt} ${safeTitle}`);
    addQ(`${dispArt} Topic ${safeTitle}`);
  }
  addQ(`${dispArt} ${cleanTitle} official`);

  return queries.slice(0, 5);
}

/**
 * Creates a stateful YouTube lookup client supporting:
 *   provider = 'auto' | 'yt-dlp' | 'youtube-api'
 */
export async function createYoutubeClient({
  provider = 'auto',
  apiKey = process.env.YOUTUBE_API_KEY || '',
  ytDlpBin = process.env.YT_DLP_BIN || 'yt-dlp',
  preset,
  log = console.log
} = {}) {
  const normalized = String(provider || 'auto').toLowerCase();
  if (!['auto', 'yt-dlp', 'youtube-api'].includes(normalized)) {
    throw new Error(`Invalid --yt-provider "${provider}". Expected one of: auto, yt-dlp, youtube-api`);
  }

  const hasApiKey = Boolean(String(apiKey || '').trim());
  const hasYtDlp = await isYtDlpAvailable(ytDlpBin);

  let activeBackend;
  let allowFallbackToYtDlp = false;

  if (normalized === 'youtube-api') {
    if (!hasApiKey) {
      throw new Error('YouTube Data API v3 selected (--yt-provider youtube-api), but no API key found. Set YOUTUBE_API_KEY or pass --youtube-api-key <KEY>.');
    }
    activeBackend = 'youtube-api';
    allowFallbackToYtDlp = false;
  } else if (normalized === 'yt-dlp') {
    if (!hasYtDlp) {
      throw new Error(`yt-dlp selected (--yt-provider yt-dlp), but "${ytDlpBin}" was not found in PATH. Install yt-dlp (e.g. brew install yt-dlp) or use --yt-provider youtube-api with YOUTUBE_API_KEY.`);
    }
    activeBackend = 'yt-dlp';
  } else {
    // auto
    if (hasApiKey) {
      activeBackend = 'youtube-api';
      allowFallbackToYtDlp = hasYtDlp;
    } else if (hasYtDlp) {
      activeBackend = 'yt-dlp';
    } else {
      throw new Error(
        'No YouTube backend available! Either install yt-dlp (brew install yt-dlp / pip install yt-dlp) OR set YOUTUBE_API_KEY for Google Cloud YouTube Data API v3.'
      );
    }
  }

  let switchedNoticeLogged = false;

  async function runSearch(query, limit) {
    if (activeBackend === 'youtube-api') {
      try {
        return await searchYoutubeDataApi(query, limit, { apiKey });
      } catch (err) {
        if (err instanceof YoutubeQuotaError && allowFallbackToYtDlp) {
          activeBackend = 'yt-dlp';
          if (!switchedNoticeLogged) {
            switchedNoticeLogged = true;
            log('⚠️  YouTube Data API v3 daily quota exceeded — switching automatically to yt-dlp for remaining tracks.');
          }
          return await searchYtDlp(query, limit, { ytDlpBin });
        }
        throw err;
      }
    }
    return await searchYtDlp(query, limit, { ytDlpBin });
  }

  async function lookupSong(song, { usedVideoIds = null } = {}) {
    const queries = buildYoutubeQueries(song, preset);
    // Keep Google Cloud quota lean (search.list costs 100 units/call): try up to 2 queries on API, 4 on yt-dlp
    const maxQueries = activeBackend === 'youtube-api' ? 2 : 4;

    const allValid = [];
    const toHydrate = [];
    const seenVids = new Set();

    for (let idx = 0; idx < Math.min(queries.length, maxQueries); idx++) {
      const q = queries[idx];
      const limit = idx === 0 ? 8 : 6;
      let entries = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        entries = await runSearch(q, limit);
        if (entries.length > 0) break;
        await sleep(600 + Math.random() * 450);
      }

      for (const entry of entries) {
        const m = scoreYoutubeEntry(song, entry, { preset, allowZeroViews: activeBackend === 'yt-dlp' });
        if (m && !seenVids.has(m.videoId)) {
          seenVids.add(m.videoId);
          if (m.needsHydrate && activeBackend === 'yt-dlp') {
            toHydrate.push(m);
          } else if (m.views > 0) {
            allValid.push(m);
          }
        }
      }

      const strongHit = allValid.some(
        (v) =>
          v.primaryHit &&
          v.inTitleOrChan &&
          !v.isRemix &&
          !String(v.ytChannel || '').endsWith('- Topic') &&
          v.views >= 25_000 &&
          (!usedVideoIds || !usedVideoIds.has(v.videoId))
      );
      if (strongHit) break;
      await sleep(140 + Math.random() * 120);
    }

    // Hydrate up to 3 flat-stripped yt-dlp candidates if needed
    const hasGoodHit = allValid.some((v) => v.primaryHit && v.inTitleOrChan && !v.isRemix && v.views >= 10_000);
    if (activeBackend === 'yt-dlp' && toHydrate.length > 0 && !hasGoodHit) {
      toHydrate.sort((a, b) => (Number(b.primaryHit) - Number(a.primaryHit)) || (Number(b.inTitleOrChan) - Number(a.inTitleOrChan)));
      for (const cand of toHydrate.slice(0, 3)) {
        const full = await hydrateYtDlpVideo(cand.videoId, { ytDlpBin });
        if (full) {
          const scored = scoreYoutubeEntry(song, full, { preset, allowZeroViews: false });
          if (scored) allValid.push(scored);
        }
      }
    }

    if (allValid.length === 0) {
      return { youtubeId: null, youtubeViews: 0, ytTitle: null, ytChannel: null, publishDate: null, releasedOn: null };
    }

    let pool = allValid;
    if (usedVideoIds) {
      const uniquePool = pool.filter((v) => !usedVideoIds.has(v.videoId));
      if (uniquePool.length === 0) {
        return { youtubeId: null, youtubeViews: 0, ytTitle: null, ytChannel: null, publishDate: null, releasedOn: null };
      }
      pool = uniquePool;
    }

    const nonRemix = pool.filter((v) => !v.isRemix);
    if (nonRemix.length > 0) pool = nonRemix;
    const tc = pool.filter((v) => v.inTitleOrChan);
    if (tc.length > 0) pool = tc;
    const prim = pool.filter((v) => v.primaryHit);
    if (prim.length > 0) pool = prim;

    pool.sort((a, b) => b.views - a.views);
    const best = pool[0];
    return {
      youtubeId: best.videoId,
      youtubeViews: best.views,
      ytTitle: best.ytTitle,
      ytChannel: best.ytChannel,
      publishDate: best.publishDate || null,
      releasedOn: best.releasedOn || null
    };
  }

  return {
    get activeBackend() {
      return activeBackend;
    },
    lookupSong
  };
}
