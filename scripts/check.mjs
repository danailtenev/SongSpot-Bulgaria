#!/usr/bin/env node
/**
 * Cross-platform syntax check (`node --check`) across all backend, frontend,
 * scripts, and test ES Modules.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const ROOTS = [
  'src',
  'public/js',
  'public/sw.js',
  'scripts',
  'tests'
];

async function collectFiles(targetPath, out = []) {
  const stat = await fs.stat(targetPath).catch(() => null);
  if (!stat) return out;
  if (stat.isFile()) {
    if (/\.(?:m?js)$/.test(targetPath)) out.push(targetPath);
    return out;
  }
  if (stat.isDirectory()) {
    const entries = await fs.readdir(targetPath, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      await collectFiles(path.join(targetPath, ent.name), out);
    }
  }
  return out;
}

const files = [];
for (const rel of ROOTS) {
  await collectFiles(path.join(ROOT_DIR, rel), files);
}
files.sort();

let failed = 0;
for (const f of files) {
  try {
    await execFileAsync(process.execPath, ['--check', f]);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${path.relative(ROOT_DIR, f)}`);
    if (err.stderr) console.error(err.stderr.trim());
  }
}

if (failed > 0) {
  console.error(`\nSyntax check failed on ${failed}/${files.length} file(s).`);
  process.exit(1);
}

console.log(`Syntax check passed (${files.length} JS/MJS files).`);
