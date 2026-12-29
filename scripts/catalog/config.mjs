/**
 * Preset & path configuration loader for the Songspot AIO Catalog Toolkit.
 *
 * Developers can fork Songspot for any country/music scene by passing
 * `--preset <path/to/preset.json>` without modifying scraper code.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..', '..');
export const PRESETS_DIR = path.join(__dirname, 'presets');
export const DEFAULT_CATALOG_PATH = path.join(ROOT_DIR, 'data', 'songs.json');
export const DEFAULT_CACHE_DIR = process.env.SONGSPOT_CACHE_DIR || path.join(ROOT_DIR, '.cache', 'catalog');
export const CURRENT_YEAR = new Date().getUTCFullYear();

const FALLBACK_PRESET = {
  id: 'generic',
  name: 'Generic Music Catalog',
  country: 'US',
  idPrefix: 'track',
  minYear: 1950,
  defaultCap: 20,
  enableCyrillicNormalization: false,
  genres: ['pop', 'rock', 'hiphop', 'electronic', 'indie', 'folk'],
  genreMinYears: {},
  difficultyRules: {
    fixedCutoffGenres: [],
    fixedCutoffs: [3500000, 1000000, 250000, 45000],
    quantiles: [25, 25, 22, 16, 12],
    quantileTolerancePct: 2.5
  },
  excludedArtists: [],
  regionalLabels: [],
  knownRegionalCoartists: [],
  regionalLatinHints: [],
  foreignHomonymTraps: {},
  artistExpansions: {},
  altYoutubeTitles: {},
  modernArtistsMinYear: { defaultMinYear: 2014, artists: [] },
  verifiedYearOverrides: {},
  keepLatinWords: [],
  curatedCyrillicTitles: {}
};

export async function listBuiltInPresets() {
  try {
    const entries = await fs.readdir(PRESETS_DIR);
    return entries
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -5))
      .sort();
  } catch {
    return ['bg'];
  }
}

export function resolvePresetFilePath(presetSpec = 'bg') {
  if (!presetSpec || presetSpec === 'generic') return null;
  if (!presetSpec.endsWith('.json') && !presetSpec.includes(path.sep) && !presetSpec.includes('/')) {
    return path.join(PRESETS_DIR, `${presetSpec}.json`);
  }
  return path.resolve(presetSpec);
}

export async function loadPreset(presetSpec = 'bg') {
  if (!presetSpec || presetSpec === 'generic') {
    return normalizePreset(FALLBACK_PRESET);
  }

  const filePath = resolvePresetFilePath(presetSpec);
  const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
  return normalizePreset({ ...FALLBACK_PRESET, ...raw });
}

function normalizePreset(raw) {
  const difficultyRules = {
    fixedCutoffGenres: Array.isArray(raw.difficultyRules?.fixedCutoffGenres)
      ? raw.difficultyRules.fixedCutoffGenres.map((g) => String(g).toLowerCase())
      : [],
    fixedCutoffs: Array.isArray(raw.difficultyRules?.fixedCutoffs) && raw.difficultyRules.fixedCutoffs.length === 4
      ? raw.difficultyRules.fixedCutoffs.map(Number)
      : [3500000, 1000000, 250000, 45000],
    quantiles: Array.isArray(raw.difficultyRules?.quantiles) && raw.difficultyRules.quantiles.length === 5
      ? raw.difficultyRules.quantiles.map(Number)
      : [25, 25, 22, 16, 12],
    quantileTolerancePct: Number(raw.difficultyRules?.quantileTolerancePct ?? 2.5)
  };

  return {
    id: String(raw.id || 'custom'),
    name: String(raw.name || 'Custom Preset'),
    country: String(raw.country || 'US').toUpperCase(),
    idPrefix: String(raw.idPrefix || raw.country || 'track').toLowerCase(),
    minYear: Number.isInteger(raw.minYear) ? raw.minYear : 1950,
    defaultCap: Number.isInteger(raw.defaultCap) && raw.defaultCap > 0 ? raw.defaultCap : 20,
    enableCyrillicNormalization: Boolean(raw.enableCyrillicNormalization),
    genres: Array.isArray(raw.genres) && raw.genres.length > 0
      ? raw.genres.map((g) => String(g).toLowerCase())
      : FALLBACK_PRESET.genres,
    genreMinYears: raw.genreMinYears || {},
    difficultyRules,
    excludedArtists: (raw.excludedArtists || []).map((a) => String(a).toLowerCase()).filter(Boolean),
    regionalLabels: (raw.regionalLabels || []).map((l) => String(l).toLowerCase()).filter(Boolean),
    knownRegionalCoartists: new Set((raw.knownRegionalCoartists || []).map((a) => String(a).toLowerCase()).filter(Boolean)),
    regionalLatinHints: (raw.regionalLatinHints || []).map((h) => String(h).toLowerCase()).filter(Boolean),
    foreignHomonymTraps: raw.foreignHomonymTraps || {},
    artistExpansions: raw.artistExpansions || {},
    altYoutubeTitles: raw.altYoutubeTitles || {},
    modernArtistsMinYear: {
      defaultMinYear: Number(raw.modernArtistsMinYear?.defaultMinYear || 2014),
      artists: (raw.modernArtistsMinYear?.artists || []).map((a) => String(a))
    },
    verifiedYearOverrides: raw.verifiedYearOverrides || {},
    keepLatinWords: new Set((raw.keepLatinWords || []).map((w) => String(w).toLowerCase())),
    curatedCyrillicTitles: raw.curatedCyrillicTitles || {}
  };
}
