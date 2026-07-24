/**
 * wpm-report.ts — WPM calibration report over existing completed jobs.
 *
 * Read-only: opens the DB in readonly mode and reads script.json files off
 * disk to compute the actual words-per-minute each completed job achieved,
 * for comparison against SPOKEN_WPM (lib/duration.ts). No schema changes,
 * no pipeline changes.
 *
 * Usage: npm run wpm:report
 */
import fs from 'fs';
import Database from 'better-sqlite3';
import { getDatabasePath } from '../lib/db/schema';
import type { LectureScript } from '../lib/types';

interface JobRow {
  id: string;
  mode: string;
  script_path: string | null;
  output_duration: number | null;
  target_words: number | null;
}

interface UsableRow {
  idPrefix: string;
  mode: string;
  words: number;
  duration: number;
  wpm: number;
  targetWords: number | null;
}

/** Same counting semantics as countNarrationWords in lib/script/generate.ts. */
function countNarrationWords(scenes: LectureScript['scenes']): number {
  return scenes.reduce((sum, s) => sum + s.narration.split(/\s+/).filter(Boolean).length, 0);
}

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function main(): void {
  const dbPath = getDatabasePath();
  if (!fs.existsSync(dbPath)) {
    console.log(`No database found at ${dbPath}. Nothing to report.`);
    return;
  }

  const db = new Database(dbPath, { readonly: true });

  // Check schema version before querying
  const schemaVersion = db.pragma('user_version', { simple: true }) as number;
  if (schemaVersion !== 5) {
    console.log(
      `Database schema is v${schemaVersion}, expected v5 — start the app once to migrate, or run: npm run db:reset`
    );
    db.close();
    process.exit(0);
  }

  let jobs: JobRow[];
  try {
    jobs = db
      .prepare(
        `SELECT id, mode, script_path, output_duration, target_words
         FROM jobs
         WHERE status = 'COMPLETED' AND script_path IS NOT NULL AND output_duration IS NOT NULL`
      )
      .all() as JobRow[];
  } finally {
    db.close();
  }

  if (jobs.length === 0) {
    console.log('No completed jobs with a script and output duration found. Nothing to report.');
    return;
  }

  const rows: UsableRow[] = [];
  for (const job of jobs) {
    const scriptPath = job.script_path!;
    if (!fs.existsSync(scriptPath)) {
      console.log(`skip ${job.id.slice(0, 8)}: script file missing at ${scriptPath}`);
      continue;
    }

    let script: LectureScript;
    try {
      script = JSON.parse(fs.readFileSync(scriptPath, 'utf-8'));
    } catch (err) {
      console.log(`skip ${job.id.slice(0, 8)}: failed to parse ${scriptPath} (${(err as Error).message})`);
      continue;
    }

    const words = countNarrationWords(script.scenes ?? []);
    const duration = job.output_duration!;
    if (words === 0 || duration <= 0) {
      console.log(`skip ${job.id.slice(0, 8)}: zero words or non-positive output_duration`);
      continue;
    }

    rows.push({
      idPrefix: job.id.slice(0, 8),
      mode: job.mode,
      words,
      duration,
      wpm: words / (duration / 60),
      targetWords: job.target_words,
    });
  }

  if (rows.length === 0) {
    console.log('No usable jobs (all skipped). Nothing to report.');
    return;
  }

  console.log('');
  console.log(
    ['id'.padEnd(9), 'mode'.padEnd(9), 'words'.padStart(6), 'duration'.padStart(9), 'wpm'.padStart(7), 'target'.padStart(7)].join(
      '  '
    )
  );
  for (const r of rows) {
    console.log(
      [
        r.idPrefix.padEnd(9),
        r.mode.padEnd(9),
        String(r.words).padStart(6),
        formatDuration(r.duration).padStart(9),
        r.wpm.toFixed(1).padStart(7),
        (r.targetWords != null ? String(r.targetWords) : '-').padStart(7),
      ].join('  ')
    );
  }

  const wpms = rows.map((r) => r.wpm);
  const mean = wpms.reduce((a, b) => a + b, 0) / wpms.length;
  const min = Math.min(...wpms);
  const max = Math.max(...wpms);

  console.log('');
  console.log(`jobs: ${rows.length}  mean wpm: ${mean.toFixed(1)}  min: ${min.toFixed(1)}  max: ${max.toFixed(1)}`);
  console.log(`suggested SPOKEN_WPM = ${Math.round(mean)}`);
  if (rows.length < 5) {
    console.log('caveat: sample size < 5 — too small to recalibrate SPOKEN_WPM with confidence.');
  }
}

main();
