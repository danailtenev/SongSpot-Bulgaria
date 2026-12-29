/**
 * Zero-dependency `.env` parser & loader.
 * Never overwrites variables that are already present in `process.env`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export function parseEnvContent(text = '') {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = stripped.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = stripped.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = stripped.slice(eqIdx + 1).trim();

    if ((val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      const hashIdx = val.indexOf(' #');
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    out[key] = val;
  }
  return out;
}

export async function loadDotEnv(rootDir, { filename = '.env', override = false, targetEnv = process.env } = {}) {
  const envPath = path.join(rootDir, filename);
  let raw = '';
  try {
    raw = await fs.readFile(envPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { loaded: false, path: envPath, keys: [] };
    }
    throw err;
  }

  const parsed = parseEnvContent(raw);
  const applied = [];
  for (const [key, val] of Object.entries(parsed)) {
    if (override || !(key in targetEnv) || targetEnv[key] === '') {
      targetEnv[key] = val;
      applied.push(key);
    }
  }
  return { loaded: true, path: envPath, keys: applied };
}
