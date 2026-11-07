import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const SCHEMA_VERSION = 7;

const SELECTED_ARTIFACT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS selected_artifacts (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    logical_key TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('available', 'unavailable')),
    file_path TEXT,
    sha256 TEXT,
    size INTEGER,
    fingerprint TEXT NOT NULL,
    producer_token TEXT NOT NULL,
    generation INTEGER NOT NULL,
    duration REAL,
    warning TEXT,
    PRIMARY KEY (job_id, logical_key),
    CHECK ((outcome = 'available' AND file_path IS NOT NULL AND sha256 IS NOT NULL
      AND size IS NOT NULL AND size > 0)
      OR (outcome = 'unavailable' AND logical_key = 'quiz' AND file_path IS NULL
        AND sha256 IS NULL AND size IS NULL AND warning IS NOT NULL)),
    CHECK (duration IS NULL OR duration > 0)
  );
`;

export function getDatabasePath(): string {
  return process.env.DB_PATH || path.join(process.cwd(), 'data', 'lecture-cleaner.db');
}

export function initializeDatabase(): Database.Database {
  const dbPath = getDatabasePath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { timeout: 5000 });
  try {
    db.pragma('foreign_keys = ON');
    db.transaction(() => {
      // Decide what to create/migrate only after taking the writer lock. Another
      // process may have initialized or upgraded this file while we waited.
      let version = db.pragma('user_version', { simple: true }) as number;
      const fresh = version === 0 && !db.prepare(`
        SELECT 1 FROM sqlite_schema
        WHERE name NOT GLOB 'sqlite_*'
          AND type IN ('table', 'view', 'index', 'trigger')
        LIMIT 1
      `).get();
      if (!fresh && ![3, 4, 5, 6, SCHEMA_VERSION].includes(version)) {
        throw new Error(
          `Database schema is v${version}, expected v${SCHEMA_VERSION}. ` +
            `Run: npm run db:reset`
        );
      }

      if (version === 3) {
        // schema v4 hop (shipped in product v5): mode + warnings. No data rewrite.
        db.exec(`ALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'standard';`);
        db.exec(`ALTER TABLE jobs ADD COLUMN warnings TEXT;`);
        db.pragma('user_version = 4');
        version = 4;
      }
      if (version === 4) {
        // schema v5 hop (shipped in product v6): agent-chosen length target. No data rewrite.
        db.exec(`ALTER TABLE jobs ADD COLUMN target_words INTEGER;`);
        db.exec(`ALTER TABLE jobs ADD COLUMN target_rationale TEXT;`);
        db.pragma('user_version = 5');
        version = 5;
      }
      if (version === 5) {
        db.exec(`ALTER TABLE jobs ADD COLUMN queue_generation INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE jobs ADD COLUMN run_token TEXT;
          ALTER TABLE jobs ADD COLUMN lease_until_ms INTEGER;
          UPDATE jobs SET error_stage=status, status='FAILED', current_step='Failed',
            error_message='Upgrade interrupted processing; retry manually to resume'
          WHERE status IN ('QUEUED','PARSING_INPUTS','SCRIPT_GENERATION','AUDIO_SYNTHESIS','VIDEO_RENDER');`);
        db.pragma('user_version = 6');
        version = 6;
      }
      if (version === 6) {
        db.exec(SELECTED_ARTIFACT_SCHEMA);
        db.pragma('user_version = 7');
      }

      db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'UPLOADED',
      progress INTEGER NOT NULL DEFAULT 0,
      current_step TEXT NOT NULL DEFAULT 'Initializing',
      original_filename TEXT NOT NULL,
      original_duration REAL,
      course_name TEXT,
      lecture_topic TEXT,
      audience_level TEXT NOT NULL DEFAULT 'undergraduate',
      mode TEXT NOT NULL DEFAULT 'standard',
      warnings TEXT,
      target_words INTEGER,
      target_rationale TEXT,
      transcript_path TEXT,
      slides_path TEXT,
      notes_path TEXT,
      script_path TEXT,
      output_path TEXT,
      qa_digest_path TEXT,
      output_duration REAL,
      error_message TEXT,
      error_stage TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      queue_generation INTEGER NOT NULL DEFAULT 0,
      run_token TEXT,
      lease_until_ms INTEGER,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
    CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at);

    CREATE TRIGGER IF NOT EXISTS update_jobs_timestamp
    AFTER UPDATE ON jobs
    BEGIN
      UPDATE jobs SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
    END;

    CREATE TABLE IF NOT EXISTS segments (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      start_time REAL NOT NULL,
      end_time REAL NOT NULL,
      speaker TEXT,
      text TEXT NOT NULL,
      sequence_number INTEGER NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_segments_job_id ON segments(job_id);

    CREATE TABLE IF NOT EXISTS artifacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      artifact_type TEXT NOT NULL,
      file_path TEXT NOT NULL,
      stage TEXT NOT NULL,
      checksum TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_artifacts_job_id ON artifacts(job_id);
    ${SELECTED_ARTIFACT_SCHEMA}
      `);

      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    }).immediate();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
