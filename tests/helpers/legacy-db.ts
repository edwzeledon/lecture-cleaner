import Database from 'better-sqlite3';

export const legacyStatuses = [
  'UPLOADED', 'QUEUED', 'PARSING_INPUTS', 'SCRIPT_GENERATION',
  'AUDIO_SYNTHESIS', 'VIDEO_RENDER', 'COMPLETED', 'FAILED',
] as const;

// Historical schemas, built independently of the current initializer.
export function createLegacyDatabase(path: string, version: 3 | 4 | 5 | 6): void {
  const db = new Database(path);
  try {
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'UPLOADED',
        progress INTEGER NOT NULL DEFAULT 0,
        current_step TEXT NOT NULL DEFAULT 'Initializing',
        original_filename TEXT NOT NULL, original_duration REAL,
        course_name TEXT, lecture_topic TEXT,
        audience_level TEXT NOT NULL DEFAULT 'undergraduate',
        ${version >= 4 ? "mode TEXT NOT NULL DEFAULT 'standard', warnings TEXT," : ''}
        ${version >= 5 ? 'target_words INTEGER, target_rationale TEXT,' : ''}
        transcript_path TEXT, slides_path TEXT, notes_path TEXT, script_path TEXT,
        output_path TEXT, qa_digest_path TEXT, output_duration REAL,
        error_message TEXT, error_stage TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
        ${version >= 6 ? 'queue_generation INTEGER NOT NULL DEFAULT 0, run_token TEXT, lease_until_ms INTEGER,' : ''}
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at DATETIME
      );
      CREATE INDEX idx_jobs_status ON jobs(status);
      CREATE INDEX idx_jobs_created_at ON jobs(created_at);
      CREATE TRIGGER update_jobs_timestamp AFTER UPDATE ON jobs BEGIN
        UPDATE jobs SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
      END;
      CREATE TABLE segments (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        start_time REAL NOT NULL, end_time REAL NOT NULL, speaker TEXT, text TEXT NOT NULL,
        sequence_number INTEGER NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_segments_job_id ON segments(job_id);
      CREATE TABLE artifacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        artifact_type TEXT NOT NULL, file_path TEXT NOT NULL, stage TEXT NOT NULL,
        checksum TEXT, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_artifacts_job_id ON artifacts(job_id);
    `);
    const insert = db.prepare(`INSERT INTO jobs
      (id, status, original_filename, current_step, transcript_path, output_path, qa_digest_path, retry_count)
      VALUES (?, ?, 'lecture.vtt', 'Working', '/input/lecture.vtt', '/output/video.mp4', '/output/digest.md', 2)`);
    for (const status of legacyStatuses) insert.run(status, status);
    if (version >= 4) db.exec("UPDATE jobs SET mode='quick', warnings='[\"legacy warning\"]'");
    if (version >= 5) db.exec("UPDATE jobs SET target_words=950, target_rationale='Legacy target'");
    if (version >= 6) db.exec("UPDATE jobs SET queue_generation=3, run_token='old-worker', lease_until_ms=1");
    db.exec(`INSERT INTO segments (id, job_id, start_time, end_time, text, sequence_number)
      VALUES ('segment', 'COMPLETED', 0, 5, 'Legacy transcript', 0);
      INSERT INTO artifacts (job_id, artifact_type, file_path, stage, checksum)
      VALUES ('COMPLETED', 'video', '/output/video.mp4', 'VIDEO_RENDER', 'legacy-checksum');`);
    db.pragma(`user_version = ${version}`);
  } finally {
    db.close();
  }
}
