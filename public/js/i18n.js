import en from './i18n/en.js?v=1';
import bg from './i18n/bg.js?v=1';

/**
 * Modular i18n registry.
 *
 * To add a new UI language:
 *   1. Create `public/js/i18n/<code>.js` (copy `en.js` as a template).
 *   2. Import it above and append it to `LOCALES`.
 *   3. Run `npm test` to verify 100% key and taxonomy parity.
 */
export const DEFAULT_LANG = 'en';
export const DEFAULT_SCRIPT_MODE = 'cyrillic';

export const LOCALES = [en, bg];

/**
 * Display script options for song/artist titles.
 * Forks that only need one script (e.g., purely Latin catalogs) can keep a
 * single entry here — the language popover will hide the script section
 * automatically.
 */
export const SCRIPT_MODES = [
  { id: 'cyrillic', label: 'Кирилица (Оригинал)', shortLabel: 'АБВ' },
  { id: 'latin', label: 'Latin (Transliterated)', shortLabel: 'ABC' }
];

export const GENRE_IDS = ['all', 'pop', 'rap', 'trap', 'popfolk', 'rock', 'estrada', 'alt', 'folk'];
export const ERA_IDS = ['any', 'classic', '2000s', '2010s', '2020s'];
export const DIFFICULTY_IDS = [1, 2, 3, 4, 5];

const LOCALE_MAP = new Map(LOCALES.map((loc) => [loc.code, loc]));
const SCRIPT_MAP = new Map(SCRIPT_MODES.map((mode) => [mode.id, mode]));
const DEFAULT_LOCALE = LOCALE_MAP.get(DEFAULT_LANG) || LOCALES[0];
const DEFAULT_SCRIPT = SCRIPT_MAP.get(DEFAULT_SCRIPT_MODE) || SCRIPT_MODES[0];

const MERGED_DICT_MAP = new Map();
for (const locale of LOCALES) {
  MERGED_DICT_MAP.set(locale.code, {
    ...DEFAULT_LOCALE.strings,
    ...(locale.strings || {})
  });
}

function buildTaxonomy(ids, bucketName) {
  return ids.map((id) => {
    const entry = { id };
    for (const locale of LOCALES) {
      entry[locale.code] =
        locale[bucketName]?.[id] ??
        DEFAULT_LOCALE[bucketName]?.[id] ??
        String(id);
    }
    return entry;
  });
}

export const GENRES = buildTaxonomy(GENRE_IDS, 'genres');
export const ERAS = buildTaxonomy(ERA_IDS, 'eras');
export const DIFFICULTIES = buildTaxonomy(DIFFICULTY_IDS, 'difficulties');

export const STRINGS = Object.fromEntries(
  LOCALES.map((locale) => [locale.code, MERGED_DICT_MAP.get(locale.code)])
);

export function isValidLang(code) {
  return typeof code === 'string' && LOCALE_MAP.has(code);
}

export function isValidScriptMode(mode) {
  return typeof mode === 'string' && SCRIPT_MAP.has(mode);
}

export function getLocale(code) {
  return LOCALE_MAP.get(code) || DEFAULT_LOCALE;
}

export function getScriptMode(mode) {
  return SCRIPT_MAP.get(mode) || DEFAULT_SCRIPT;
}

export function getDict(code) {
  return MERGED_DICT_MAP.get(code) || MERGED_DICT_MAP.get(DEFAULT_LOCALE.code);
}

export function getLabel(item, code = DEFAULT_LANG) {
  if (!item) return '';
  return item[code] ?? item[DEFAULT_LOCALE.code] ?? item.en ?? String(item.id ?? '');
}
