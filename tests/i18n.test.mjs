import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_LANG,
  DEFAULT_SCRIPT_MODE,
  LOCALES,
  SCRIPT_MODES,
  GENRE_IDS,
  ERA_IDS,
  DIFFICULTY_IDS,
  GENRES,
  ERAS,
  DIFFICULTIES,
  STRINGS,
  isValidLang,
  isValidScriptMode,
  getLocale,
  getScriptMode,
  getDict,
  getLabel
} from '../public/js/i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('i18n registry: every locale has valid metadata, taxonomy labels, and 100% string parity', () => {
  assert.ok(LOCALES.length >= 2, 'Expected at least 2 registered locales');
  assert.equal(isValidLang(DEFAULT_LANG), true, 'DEFAULT_LANG must be registered');
  assert.equal(isValidScriptMode(DEFAULT_SCRIPT_MODE), true, 'DEFAULT_SCRIPT_MODE must be registered');

  const seenCodes = new Set();
  for (const loc of LOCALES) {
    assert.equal(typeof loc.code, 'string');
    assert.ok(loc.code.trim().length > 0, 'Locale code must be non-empty');
    assert.equal(seenCodes.has(loc.code), false, `Duplicate locale code: ${loc.code}`);
    seenCodes.add(loc.code);

    assert.ok(typeof loc.label === 'string' && loc.label.trim().length > 0, `Missing label for ${loc.code}`);
    assert.ok(typeof loc.shortLabel === 'string' && loc.shortLabel.trim().length > 0, `Missing shortLabel for ${loc.code}`);
    assert.ok(typeof loc.badge === 'string' && loc.badge.trim().length > 0, `Missing badge for ${loc.code}`);

    for (const id of GENRE_IDS) {
      assert.ok(typeof loc.genres?.[id] === 'string' && loc.genres[id].trim().length > 0, `Missing genre "${id}" in ${loc.code}`);
    }
    for (const id of ERA_IDS) {
      assert.ok(typeof loc.eras?.[id] === 'string' && loc.eras[id].trim().length > 0, `Missing era "${id}" in ${loc.code}`);
    }
    for (const id of DIFFICULTY_IDS) {
      assert.ok(typeof loc.difficulties?.[id] === 'string' && loc.difficulties[id].trim().length > 0, `Missing difficulty "${id}" in ${loc.code}`);
    }
  }

  const seenScripts = new Set();
  assert.ok(SCRIPT_MODES.length >= 1, 'Expected at least 1 script mode');
  for (const mode of SCRIPT_MODES) {
    assert.ok(typeof mode.id === 'string' && mode.id.trim().length > 0);
    assert.equal(seenScripts.has(mode.id), false, `Duplicate script mode: ${mode.id}`);
    seenScripts.add(mode.id);
    assert.ok(typeof mode.label === 'string' && mode.label.trim().length > 0);
    assert.ok(typeof mode.shortLabel === 'string' && mode.shortLabel.trim().length > 0);
  }

  const baseLocale = getLocale(DEFAULT_LANG);
  const baseKeys = Object.keys(baseLocale.strings).sort();
  assert.ok(baseKeys.length > 100, 'Expected full base string dictionary');

  for (const loc of LOCALES) {
    const locKeys = Object.keys(loc.strings || {}).sort();
    const missing = baseKeys.filter((k) => !(k in (loc.strings || {})));
    const extra = locKeys.filter((k) => !(k in baseLocale.strings));
    assert.deepEqual(missing, [], `Locale "${loc.code}" is missing keys: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `Locale "${loc.code}" has extra keys not in "${DEFAULT_LANG}": ${extra.join(', ')}`);

    for (const key of baseKeys) {
      const baseVal = baseLocale.strings[key];
      const locVal = loc.strings[key];
      assert.equal(typeof locVal, typeof baseVal, `Type mismatch for "${key}" in "${loc.code}"`);
      if (typeof baseVal === 'string') {
        assert.ok(locVal.trim().length > 0, `Empty string for "${key}" in "${loc.code}"`);
      } else if (typeof baseVal === 'function') {
        assert.equal(locVal.length, baseVal.length, `Formatter arity mismatch for "${key}" in "${loc.code}"`);
      }
    }
  }
});

test('i18n helpers: safe fallbacks for unknown locales, script modes, and taxonomy labels', () => {
  assert.equal(isValidLang('en'), true);
  assert.equal(isValidLang('bg'), true);
  assert.equal(isValidLang('zz'), false);
  assert.equal(isValidLang(null), false);

  assert.equal(isValidScriptMode('cyrillic'), true);
  assert.equal(isValidScriptMode('latin'), true);
  assert.equal(isValidScriptMode('greek'), false);
  assert.equal(isValidScriptMode(undefined), false);

  assert.equal(getLocale('zz').code, DEFAULT_LANG);
  assert.equal(getScriptMode('unknown').id, DEFAULT_SCRIPT_MODE);

  const fallbackDict = getDict('zz');
  assert.equal(fallbackDict, getDict(DEFAULT_LANG));
  assert.equal(STRINGS.en.partyShareRounds(1), '1 round');
  assert.equal(STRINGS.en.partyShareRounds(5), '5 rounds');
  assert.equal(STRINGS.bg.partyShareRounds(1), '1 рунд');
  assert.equal(STRINGS.bg.partyShareRounds(5), '5 рунда');

  assert.equal(GENRES.length, GENRE_IDS.length);
  assert.equal(ERAS.length, ERA_IDS.length);
  assert.equal(DIFFICULTIES.length, DIFFICULTY_IDS.length);

  assert.equal(getLabel(GENRES[0], 'en'), 'All genres');
  assert.equal(getLabel(GENRES[0], 'bg'), 'Всички жанрове');
  assert.equal(getLabel(GENRES[0], 'zz'), 'All genres');
  assert.equal(getLabel({ id: 'custom', en: 'Custom' }, 'bg'), 'Custom');
  assert.equal(getLabel(null, 'en'), '');
});

test('i18n HTML bindings: every data-i18n attribute in public/index.html maps to a string key', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'public', 'index.html'), 'utf8');
  const keys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length > 30, 'Expected data-i18n bindings in public/index.html');

  for (const loc of LOCALES) {
    const dict = getDict(loc.code);
    for (const key of keys) {
      assert.equal(typeof dict[key], 'string', `Missing string key "${key}" for data-i18n in locale "${loc.code}"`);
      assert.ok(dict[key].trim().length > 0, `Empty string key "${key}" in locale "${loc.code}"`);
    }
  }
});
