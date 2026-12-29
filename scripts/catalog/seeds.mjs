/**
 * Declarative artist seed parser supporting:
 *   1. Rich JSON (.json): array of artist objects or { artists: [...] }
 *   2. CSV (.csv): header-aware, RFC-4180 quoted-field safe
 *   3. Plain text (.txt): `Name` or `Name | genre | anchor1; anchor2 | cap`
 *   4. Single-artist CLI specs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { slugifyKey, translit } from './text.mjs';

function parseBool(val, fallback = false) {
  if (typeof val === 'boolean') return val;
  if (val == null || val === '') return fallback;
  const s = String(val).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(s)) return false;
  return fallback;
}

function parseIntOrNull(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseList(val) {
  if (Array.isArray(val)) return val.map((x) => String(x || '').trim()).filter(Boolean);
  if (!val) return [];
  return String(val)
    .split(/[;|]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function normalizeArtistSeed(raw, { defaultGenre = null, preset } = {}) {
  const display = String(raw.display || raw.name || raw.artist || '').trim();
  if (!display) {
    throw new Error('Artist seed entry is missing required `name` / `display` field.');
  }

  const genre = String(raw.genre || defaultGenre || '').trim().toLowerCase();
  if (!genre) {
    throw new Error(`Artist "${display}" is missing a genre (set it in the file or pass --genre <genre>).`);
  }
  if (preset?.genres?.length && !preset.genres.includes(genre)) {
    throw new Error(`Artist "${display}" has unknown genre "${genre}". Valid genres for preset "${preset.id}": ${preset.genres.join(', ')}`);
  }

  const latin = String(raw.latin || raw.artistLatin || translit(display)).trim() || display;
  const key = String(raw.key || slugifyKey(latin || display)).trim();
  const anchors = parseList(raw.anchors);
  const cap = parseIntOrNull(raw.cap) ?? preset?.defaultCap ?? 20;
  const minYear = parseIntOrNull(raw.minYear ?? raw.min_year)
    ?? preset?.genreMinYears?.[genre]
    ?? preset?.minYear
    ?? 1955;

  const aliasesRaw = Array.isArray(raw.aliases) ? raw.aliases.join(' ') : String(raw.aliases || '');
  const aliases = `${latin} ${display} ${aliasesRaw}`.replace(/\s+/g, ' ').trim();

  const deezerIds = [];
  if (Array.isArray(raw.deezerIds)) {
    for (const id of raw.deezerIds) {
      const n = parseIntOrNull(id);
      if (n) deezerIds.push(n);
    }
  } else {
    const single = parseIntOrNull(raw.deezerId ?? raw.deezer_id);
    if (single) deezerIds.push(single);
  }

  const itunesIds = [];
  if (Array.isArray(raw.itunesIds)) {
    for (const id of raw.itunesIds) {
      const n = parseIntOrNull(id);
      if (n) itunesIds.push(n);
    }
  } else {
    const single = parseIntOrNull(raw.itunesId ?? raw.itunes_id);
    if (single) itunesIds.push(single);
  }

  return {
    key,
    display,
    latin,
    genre,
    anchors,
    cap,
    minYear,
    aliases,
    strictRegion: parseBool(raw.strictRegion ?? raw.strict_bg ?? raw.strictBg, false),
    allowInstrumental: parseBool(raw.allowInstrumental ?? raw.allow_inst, false),
    allowForeignScripts: parseBool(raw.allowForeignScripts, false),
    deezerIds,
    itunesIds
  };
}

function parseCsvLine(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function parseCsvSeeds(content, opts) {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (lines.length === 0) return [];

  const firstCols = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const hasHeader = firstCols.some((h) => ['name', 'display', 'artist', 'genre'].includes(h));
  const headers = hasHeader
    ? firstCols
    : ['name', 'genre', 'latin', 'anchors', 'cap', 'minyear', 'aliases', 'strictregion'];
  const startIdx = hasHeader ? 1 : 0;

  const seeds = [];
  for (let i = startIdx; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const row = {};
    for (let c = 0; c < headers.length; c++) {
      if (cols[c] !== undefined && cols[c] !== '') {
        row[headers[c]] = cols[c];
      }
    }
    const normalizedObj = {
      name: row.name || row.display || row.artist,
      latin: row.latin || row.artistlatin,
      genre: row.genre,
      anchors: row.anchors,
      cap: row.cap,
      minYear: row.minyear ?? row.min_year,
      aliases: row.aliases,
      strictRegion: row.strictregion ?? row.strict_bg ?? row.strictbg,
      allowInstrumental: row.allowinstrumental ?? row.allow_inst,
      deezerId: row.deezerid ?? row.deezer_id,
      itunesId: row.itunesid ?? row.itunes_id
    };
    seeds.push(normalizeArtistSeed(normalizedObj, opts));
  }
  return seeds;
}

function parseTxtSeeds(content, opts) {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));

  const seeds = [];
  for (const line of lines) {
    // Supports either `Name` (uses --genre) or `Name | genre | anchor1; anchor2 | cap`
    const parts = line.split('|').map((p) => p.trim());
    const raw = {
      name: parts[0],
      genre: parts[1] || opts.defaultGenre,
      anchors: parts[2] ? parts[2].split(';').map((s) => s.trim()).filter(Boolean) : [],
      cap: parts[3] || undefined
    };
    seeds.push(normalizeArtistSeed(raw, opts));
  }
  return seeds;
}

export async function loadArtistSeedsFile(filePath, { defaultGenre = null, preset } = {}) {
  const absPath = path.resolve(filePath);
  const content = await fs.readFile(absPath, 'utf8');
  const ext = path.extname(absPath).toLowerCase();
  const opts = { defaultGenre, preset };

  if (ext === '.json') {
    const parsed = JSON.parse(content);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.artists) ? parsed.artists : null);
    if (!list) {
      throw new Error(`JSON seed file ${filePath} must be an array of artist objects or { "artists": [...] }.`);
    }
    return list.map((item) => normalizeArtistSeed(item, opts));
  }

  if (ext === '.csv') {
    return parseCsvSeeds(content, opts);
  }

  // .txt or unknown plain-text list
  return parseTxtSeeds(content, opts);
}
