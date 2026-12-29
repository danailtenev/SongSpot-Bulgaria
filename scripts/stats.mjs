#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const RUNTIME_DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT_DIR, 'data');
const STATS_PATH = process.env.STATS_PATH ? path.resolve(process.env.STATS_PATH) : path.join(RUNTIME_DATA_DIR, 'stats.json');
const PORT = Number(process.env.PORT) || 3000;

async function main() {
  // Prefer live server endpoint (includes live activeNow + active party rooms)
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/stats?format=text`, {
      signal: AbortSignal.timeout(1500)
    });
    if (res.ok) {
      process.stdout.write(await res.text());
      return;
    }
  } catch {
    // Fallback to reading STATS_PATH directly off disk
  }

  let data;
  try {
    data = JSON.parse(await fs.readFile(STATS_PATH, 'utf8'));
  } catch {
    console.log(`No stats recorded yet (${path.relative(ROOT_DIR, STATS_PATH)} not found).`);
    return;
  }

  const days = Object.entries(data.days || {})
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 14);
  const t = data.totals || {};
  console.log('=== Songspot BG — Anonymous Site Statistics (from disk) ===');
  console.log(`Tracking since: ${(data.startedAt || '').slice(0, 10)} | Updated: ${data.updatedAt || '-'}`);
  console.log(
    `ALL-TIME: ${t.uniqueVisitorDays || 0} unique visitor-days | ${t.pageViews || 0} views | ${t.roundsPlayed || 0} rounds | ${t.dailyPlays || 0} daily | ${t.partyRoomsCreated || 0} party rooms`
  );
  console.log('\nRECENT DAYS:');
  console.log('  Date        | Uniques | Views | Rounds | Daily | Party');
  for (const [date, d] of days) {
    console.log(
      `  ${date}  | ${String(d.uniqueVisitors || 0).padStart(7)} | ${String(d.pageViews || 0).padStart(5)} | ${String(d.roundsPlayed || 0).padStart(6)} | ${String(d.dailyPlays || 0).padStart(5)} | ${d.partyRoomsCreated || 0}r/${d.partyJoins || 0}j`
    );
  }
}

main();
