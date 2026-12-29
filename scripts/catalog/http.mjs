/**
 * Polite HTTP client (with retry/backoff on 429/403/5xx/Deezer quota),
 * bounded concurrency worker pool, resumable JSON cache, and catalog backup helpers.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_MAX_BACKUPS = 20;

const ACTIVE_CACHES = new Set();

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

export function formatEta(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m${String(rem).padStart(2, '0')}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h${String(min % 60).padStart(2, '0')}m`;
}

/**
 * Live single-line progress + ETA reporter on TTY terminals, falling back to
 * clean periodic milestone lines on non-TTY streams (CI logs, pipes).
 */
export function createProgressReporter(total, {
  label = 'Progress',
  stream = process.stdout,
  log = console.log,
  milestoneEvery = 15
} = {}) {
  const isTty = Boolean(stream && stream.isTTY && log === console.log);
  const startedAt = Date.now();
  let lastRenderAt = 0;
  let lastLen = 0;
  let closed = false;

  function render(done, extra = '', { force = false } = {}) {
    if (closed) return;
    const clampedTotal = Math.max(1, Number(total) || 1);
    const clampedDone = Math.max(0, Math.min(clampedTotal, Number(done) || 0));
    const pct = Math.round((clampedDone / clampedTotal) * 100);
    const elapsed = Date.now() - startedAt;
    const etaStr = clampedDone > 0 && clampedDone < clampedTotal
      ? ` · ETA ${formatEta((elapsed / clampedDone) * (clampedTotal - clampedDone))}`
      : '';
    const extraStr = extra ? ` · ${extra}` : '';
    const line = `  ${label}: ${clampedDone}/${clampedTotal} (${pct}%)${etaStr}${extraStr}`;

    if (isTty) {
      const now = Date.now();
      if (!force && clampedDone < clampedTotal && now - lastRenderAt < 120) return;
      lastRenderAt = now;
      const pad = lastLen > line.length ? ' '.repeat(lastLen - line.length) : '';
      stream.write(`\r${line}${pad}`);
      lastLen = line.length;
      if (clampedDone >= clampedTotal) {
        stream.write('\n');
        closed = true;
      }
      return;
    }

    if (force || clampedDone === clampedTotal || (clampedDone > 0 && clampedDone % milestoneEvery === 0)) {
      log(line);
      if (clampedDone >= clampedTotal) closed = true;
    }
  }

  function finish(done = total, extra = '') {
    if (closed) return;
    render(done, extra, { force: true });
    if (isTty && !closed) {
      stream.write('\n');
      closed = true;
    }
  }

  return { update: render, finish };
}

export class JsonCache {
  constructor(filePath, initial = {}) {
    this.filePath = filePath;
    this.data = initial;
    this.dirty = false;
    ACTIVE_CACHES.add(this);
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

  dispose() {
    ACTIVE_CACHES.delete(this);
  }
}

export async function flushAllCaches() {
  let flushed = 0;
  for (const cache of [...ACTIVE_CACHES]) {
    if (cache.dirty) {
      await cache.save({ pretty: true }).catch(() => {});
      flushed++;
    }
  }
  return flushed;
}

/**
 * Installs a SIGINT (Ctrl+C) handler that flushes all dirty JsonCache instances
 * and runs an optional async cleanup callback before exiting cleanly.
 */
export function installSigintHandler(onInterrupt = null) {
  let handling = false;
  const handler = async () => {
    if (handling) {
      process.exit(130);
    }
    handling = true;
    process.stdout.write('\n⚠️  Interrupted (Ctrl+C) — flushing caches and saving safe progress...\n');
    try {
      if (typeof onInterrupt === 'function') {
        await onInterrupt();
      }
      const flushed = await flushAllCaches();
      if (flushed > 0) {
        process.stdout.write(`  Saved ${flushed} cache file(s).\n`);
      }
    } catch (err) {
      process.stderr.write(`  Cleanup warning: ${err?.message || err}\n`);
    }
    process.exit(130);
  };
  process.on('SIGINT', handler);
  return () => {
    process.off('SIGINT', handler);
  };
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

export async function listCatalogBackups(catalogPath, cacheDir, { includeTrackCount = false } = {}) {
  const backupsDir = path.join(cacheDir, 'backups');
  const base = path.basename(catalogPath, path.extname(catalogPath));
  const prefix = `${base}.`;
  let names = [];
  try {
    names = (await fs.readdir(backupsDir))
      .filter((f) => f.startsWith(prefix) && f.endsWith('.json'));
  } catch {
    return [];
  }

  const out = [];
  for (const name of names) {
    const fullPath = path.join(backupsDir, name);
    const stat = await fs.stat(fullPath).catch(() => null);
    if (!stat || !stat.isFile()) continue;
    let trackCount = null;
    if (includeTrackCount) {
      try {
        const parsed = JSON.parse(await fs.readFile(fullPath, 'utf8'));
        if (Array.isArray(parsed)) trackCount = parsed.length;
      } catch {
        trackCount = null;
      }
    }
    out.push({
      name,
      path: fullPath,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      trackCount
    });
  }
  out.sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs);
  return out;
}

export async function pruneCatalogBackups(catalogPath, cacheDir, maxBackups = DEFAULT_MAX_BACKUPS) {
  const keep = Math.max(1, Number(maxBackups) || DEFAULT_MAX_BACKUPS);
  const backups = await listCatalogBackups(catalogPath, cacheDir);
  if (backups.length <= keep) return [];
  const removed = [];
  for (const old of backups.slice(keep)) {
    await fs.unlink(old.path).catch(() => {});
    removed.push(old.path);
  }
  return removed;
}

export async function backupCatalog(catalogPath, cacheDir, { maxBackups = DEFAULT_MAX_BACKUPS } = {}) {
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
  if (Number.isFinite(Number(maxBackups)) && Number(maxBackups) > 0) {
    await pruneCatalogBackups(catalogPath, cacheDir, Number(maxBackups));
  }
  return backupPath;
}

export async function restoreCatalogBackup(catalogPath, backupTarget, cacheDir, { maxBackups = DEFAULT_MAX_BACKUPS } = {}) {
  let targetPath = null;
  const backups = await listCatalogBackups(catalogPath, cacheDir);
  if (!backupTarget || backupTarget === 'latest') {
    if (backups.length === 0) {
      throw new Error(`No backups found for ${catalogPath} in ${path.join(cacheDir, 'backups')}.`);
    }
    targetPath = backups[0].path;
  } else {
    const byName = backups.find((b) => b.name === backupTarget);
    targetPath = byName ? byName.path : path.resolve(backupTarget);
  }

  const raw = await fs.readFile(targetPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Backup file ${targetPath} does not contain a valid catalog JSON array.`);
  }

  // Save a safety snapshot of the current catalog so rollback itself is reversible
  const safetyBackupPath = await backupCatalog(catalogPath, cacheDir, { maxBackups });
  await writeCatalogAtomic(catalogPath, parsed);
  return { restoredFrom: targetPath, safetyBackupPath, trackCount: parsed.length };
}

export async function writeCatalogAtomic(catalogPath, songs) {
  await fs.mkdir(path.dirname(catalogPath), { recursive: true });
  const tmp = `${catalogPath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(songs, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, catalogPath);
}
