/**
 * Polite HTTP client (with retry/backoff on 429/403/5xx/Deezer quota),
 * bounded concurrency worker pool, resumable JSON cache, and catalog backup helpers.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function fetchJson(url, { retries = 4, timeoutMs = 15000, headers = {}, onQuotaError = null } = {}) {
  const reqHeaders = {
    'User-Agent': 'SongspotCatalogToolkit/3.0',
    Accept: 'application/json',
    ...headers
  };

  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: reqHeaders, signal: controller.signal });
      clearTimeout(timer);

      if (res.status === 429 || res.status === 503 || res.status === 502) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 15000)
          : Math.min(1800 * (attempt + 1) + Math.random() * 400, 15000);
        await sleep(waitMs);
        continue;
      }

      if (res.status === 403) {
        const text = await res.text().catch(() => '');
        if (onQuotaError && onQuotaError(res.status, text)) {
          return null;
        }
        if (attempt + 1 < retries) {
          await sleep(2500 * (attempt + 1));
          continue;
        }
        return null;
      }

      if (!res.ok) return null;

      const data = await res.json();
      // Deezer quota limit returns HTTP 200 with { error: { code: 4 } }
      if (data && typeof data === 'object' && data.error?.code === 4) {
        await sleep(1400 * (attempt + 1));
        continue;
      }
      return data;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt + 1 < retries) {
        await sleep(750 * (attempt + 1));
      }
    }
  }
  if (lastErr && lastErr.name === 'TypeError' && String(lastErr.message || '').toLowerCase().includes('fetch failed')) {
    throw lastErr;
  }
  return null;
}

export async function runPool(items, concurrency, workerFn) {
  const results = new Array(items.length);
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, items.length || 1));
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

export class JsonCache {
  constructor(filePath, initial = {}) {
    this.filePath = filePath;
    this.data = initial;
    this.dirty = false;
  }

  static async load(filePath, fallback = {}) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return new JsonCache(filePath, parsed && typeof parsed === 'object' ? parsed : fallback);
    } catch {
      return new JsonCache(filePath, fallback);
    }
  }

  get(key) {
    return this.data[key];
  }

  has(key) {
    return Object.prototype.hasOwnProperty.call(this.data, key);
  }

  set(key, val) {
    this.data[key] = val;
    this.dirty = true;
  }

  async save({ pretty = false } = {}) {
    if (!this.dirty) return;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    const body = pretty ? JSON.stringify(this.data, null, 2) + '\n' : JSON.stringify(this.data);
    await fs.writeFile(tmp, body, 'utf8');
    await fs.rename(tmp, this.filePath);
    this.dirty = false;
  }
}

export async function readCatalog(catalogPath, { createIfMissing = false } = {}) {
  try {
    const raw = await fs.readFile(catalogPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error(`Catalog file ${catalogPath} does not contain a JSON array.`);
    }
    return parsed;
  } catch (err) {
    if (err?.code === 'ENOENT' && createIfMissing) {
      return [];
    }
    throw err;
  }
}

export async function backupCatalog(catalogPath, cacheDir) {
  try {
    await fs.access(catalogPath);
  } catch {
    return null;
  }
  const backupsDir = path.join(cacheDir, 'backups');
  await fs.mkdir(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = path.basename(catalogPath, path.extname(catalogPath));
  const backupPath = path.join(backupsDir, `${base}.${stamp}.json`);
  await fs.copyFile(catalogPath, backupPath);
  return backupPath;
}

export async function writeCatalogAtomic(catalogPath, songs) {
  await fs.mkdir(path.dirname(catalogPath), { recursive: true });
  const tmp = `${catalogPath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(songs, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, catalogPath);
}
