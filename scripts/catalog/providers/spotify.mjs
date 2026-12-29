/**
 * Optional Spotify Web API popularity sync (Client Credentials OAuth flow).
 *
 * Fetches each track's Spotify popularity (0..100) for `market=<preset.country>`
 * and blends YouTube log-views (60%) + Spotify popularity (40%), while strictly
 * preserving the preset's current difficulty rules (`fixedCutoffGenres` + quantiles).
 */
import { sleep } from '../http.mjs';

async function getSpotifyToken(clientId, clientSecret) {
  const creds = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${creds}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) {
    throw new Error(`Spotify OAuth failed with HTTP ${res.status}`);
  }
  const data = await res.json();
  return data.access_token;
}

export async function syncSpotifyPopularity(songs, {
  clientId = process.env.SPOTIFY_CLIENT_ID || '',
  clientSecret = process.env.SPOTIFY_CLIENT_SECRET || '',
  preset,
  genre = null,
  blendDifficulty = false,
  log = console.log
} = {}) {
  if (!clientId || !clientSecret) {
    throw new Error(
      'Missing SPOTIFY_CLIENT_ID or SPOTIFY_CLIENT_SECRET. Create a free app at https://developer.spotify.com/dashboard and pass env vars.'
    );
  }

  const token = await getSpotifyToken(clientId, clientSecret);
  const market = preset?.country || 'BG';
  const targets = genre ? songs.filter((s) => s.genre === genre) : songs;
  let matched = 0;

  log(`Syncing Spotify popularity (market=${market}) for ${targets.length} tracks...`);

  for (let i = 0; i < targets.length; i += 5) {
    const batch = targets.slice(i, i + 5);
    await Promise.all(
      batch.map(async (s) => {
        const artist = String(s.apiArtist || s.artist || '').split(/[,&(]/)[0].trim();
        const title = String(s.title || '').replace(/\(.*?\)|\[.*?\]/g, '').trim();
        const q = `track:${title} artist:${artist}`;
        const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&market=${encodeURIComponent(market)}&limit=3`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) return;
        const data = await res.json();
        const top = data?.tracks?.items?.[0];
        if (top && typeof top.popularity === 'number') {
          s.spotifyId = top.id;
          s.spotifyPopularity = top.popularity;
          matched++;
        }
      })
    );
    if ((i + 5) % 100 === 0 || i + 5 >= targets.length) {
      log(`  Spotify progress: ${Math.min(i + 5, targets.length)}/${targets.length} (${matched} matched)`);
    }
    await sleep(160);
  }

  if (blendDifficulty) {
    const fixedSet = new Set(preset?.difficultyRules?.fixedCutoffGenres || []);
    const quantiles = preset?.difficultyRules?.quantiles || [25, 25, 22, 16, 12];
    const byGenre = new Map();
    for (const s of targets) {
      if (!byGenre.has(s.genre)) byGenre.set(s.genre, []);
      byGenre.get(s.genre).push(s);
    }

    for (const [g, list] of byGenre.entries()) {
      if (fixedSet.has(g)) continue; // keep fixed-cutoff genres strictly aligned with YouTube cutoffs
      const scored = list.map((s) => {
        const ytScore = (s.youtubeViews || 0) > 0
          ? Math.min(100, (Math.log10(Math.max(100, s.youtubeViews)) - 2) * 18.5)
          : null;
        const spScore = typeof s.spotifyPopularity === 'number' ? s.spotifyPopularity : null;
        const blended = ytScore != null && spScore != null
          ? ytScore * 0.6 + spScore * 0.4
          : (spScore ?? ytScore ?? 20);
        return { s, blended };
      });
      scored.sort((a, b) => b.blended - a.blended);
      const n = scored.length;
      const c1 = Math.round((n * quantiles[0]) / 100);
      const c2 = c1 + Math.round((n * quantiles[1]) / 100);
      const c3 = c2 + Math.round((n * quantiles[2]) / 100);
      const c4 = c3 + Math.round((n * quantiles[3]) / 100);
      scored.forEach(({ s }, idx) => {
        if (idx < c1) s.difficulty = 1;
        else if (idx < c2) s.difficulty = 2;
        else if (idx < c3) s.difficulty = 3;
        else if (idx < c4) s.difficulty = 4;
        else s.difficulty = 5;
      });
    }
  }

  return { matched, total: targets.length };
}
