// lib/db/schema.ts
// SQLite database schema and initialization

import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

const DB_PATH = path.join(process.cwd(), 'data', 'lecture-cleaner.db');

/**
 * Initialize the database with all required tables
 */
export function initializeDatabase(): Database.Database {
  // Ensure data directory exists
  const dataDir = path.dirname(DB_PATH);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const db = new Database(DB_PATH);

  // Enable foreign keys
  db.pragma('foreign_keys = ON');

  // Create jobs table
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'UPLOADED',
      progress INTEGER DEFAULT 0,
      current_step TEXT DEFAULT 'Initializing',
      
      -- Metadata
      original_filename TEXT,
      original_duration REAL,
      
      -- Lecture context (for Gemini)
      course_name TEXT,
      lecture_topic TEXT,
      audience_level TEXT DEFAULT 'undergraduate',
      
      -- Results
      clean_duration REAL,
      questions_duration REAL,
      removed_duration REAL,
      
      -- Paths
      video_path TEXT,
      transcript_path TEXT,
      clean_lecture_path TEXT,
      questions_path TEXT,
      
      -- Error handling
      error_message TEXT,
      error_stage TEXT,
      retry_count INTEGER DEFAULT 0,
      
      -- Timestamps
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME
    )
  `);

  // Create segments table
  db.exec(`
    CREATE TABLE IF NOT EXISTS segments (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      
      -- Timing
      start_time REAL NOT NULL,
      end_time REAL NOT NULL,
      
      -- Content
      speaker TEXT,
      text TEXT NOT NULL,
      
      -- Classification
      classification TEXT,
      confidence REAL,
      reason TEXT,
      
      -- Review state
      flagged_for_review INTEGER DEFAULT 0,
      user_override TEXT,
      included_in_output INTEGER DEFAULT 1,
      
      -- Ordering
      sequence_number INTEGER,
      
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      
      FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    )
  `);

  // Create artifacts table for tracking intermediate files
  db.exec(`
    CREATE TABLE IF NOT EXISTS artifacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      artifact_type TEXT NOT NULL,
      file_path TEXT NOT NULL,
      stage TEXT NOT NULL,
      checksum TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      
      FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    )
  `);

  // Create indexes for common queries
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
    CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at);
    CREATE INDEX IF NOT EXISTS idx_segments_job_id ON segments(job_id);
    CREATE INDEX IF NOT EXISTS idx_segments_classification ON segments(classification);
    CREATE INDEX IF NOT EXISTS idx_artifacts_job_id ON artifacts(job_id);
  `);

  // Create trigger to update updated_at on jobs
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS update_jobs_timestamp 
    AFTER UPDATE ON jobs
    BEGIN
      UPDATE jobs SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
    END
  `);

  // Create trigger to update updated_at on segments
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS update_segments_timestamp 
    AFTER UPDATE ON segments
    BEGIN
      UPDATE segments SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
    END
  `);

  return db;
}

/**
 * Get database path
 */
export function getDatabasePath(): string {
  return DB_PATH;
}

/**
 * Check if database exists
 */
export function databaseExists(): boolean {
  return fs.existsSync(DB_PATH);
}

/**
 * Delete database (for testing)
 */
export function deleteDatabase(): void {
  if (fs.existsSync(DB_PATH)) {
    fs.unlinkSync(DB_PATH);
  }
}
