import { describe, it, expect, beforeAll } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initializeDatabase, closeDatabase, createJob, getJob, setJobWarnings, setJobTarget, toPublicJob } from '@/lib/db';

describe('v5 job mode + warnings', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('stores and returns the mode, defaulting to standard', () => {
    const quick = createJob('deck.pdf', undefined, 'quick');
    expect(getJob(quick.id)!.mode).toBe('quick');
    const dflt = createJob('deck.pdf');
    expect(getJob(dflt.id)!.mode).toBe('standard');
  });

  it('round-trips warnings as a string array', () => {
    const job = createJob('deck.pdf');
    expect(getJob(job.id)!.warnings).toBeUndefined();
    setJobWarnings(job.id, ['Narration is 950 words (budget 780).']);
    expect(getJob(job.id)!.warnings).toEqual(['Narration is 950 words (budget 780).']);
  });

  it('exposes mode and warnings through toPublicJob, still no paths', () => {
    const job = createJob('deck.pdf', undefined, 'quick');
    setJobWarnings(job.id, ['w1']);
    const pub = toPublicJob(getJob(job.id)!) as Record<string, unknown>;
    expect(pub.mode).toBe('quick');
    expect(pub.warnings).toEqual(['w1']);
    expect(pub.slidesPath).toBeUndefined();
    expect(pub.outputPath).toBeUndefined();
  });

  it('round-trips the length target and exposes it publicly', () => {
    const job = createJob('deck.pdf');
    expect(getJob(job.id)!.targetWords).toBeUndefined();
    setJobTarget(job.id, 1150, '22 concepts, 8 exam-critical, dense notation.');
    const loaded = getJob(job.id)!;
    expect(loaded.targetWords).toBe(1150);
    expect(loaded.targetRationale).toBe('22 concepts, 8 exam-critical, dense notation.');
    const pub = toPublicJob(loaded) as Record<string, unknown>;
    expect(pub.targetWords).toBe(1150);
    expect(pub.targetRationale).toBe('22 concepts, 8 exam-critical, dense notation.');
  });
});

describe('v3 → v5 schema migration', () => {
  it('adds mode and warnings columns to an existing v3 database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-migrate-'));
    const dbPath = path.join(dir, 'v3.db');
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE jobs (
      id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'UPLOADED',
      progress INTEGER NOT NULL DEFAULT 0, current_step TEXT NOT NULL DEFAULT 'Initializing',
      original_filename TEXT NOT NULL, original_duration REAL,
      course_name TEXT, lecture_topic TEXT, audience_level TEXT NOT NULL DEFAULT 'undergraduate',
      transcript_path TEXT, slides_path TEXT, notes_path TEXT, script_path TEXT,
      output_path TEXT, qa_digest_path TEXT, output_duration REAL,
      error_message TEXT, error_stage TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at DATETIME
    );`);
    old.exec(`INSERT INTO jobs (id, original_filename) VALUES ('old-job', 'legacy.pdf')`);
    old.pragma('user_version = 3');
    old.close();

    const prev = process.env.DB_PATH;
    closeDatabase();
    process.env.DB_PATH = dbPath;
    try {
      const db = initializeDatabase();
      expect(db.pragma('user_version', { simple: true })).toBe(7);
      const row = db
        .prepare('SELECT mode, warnings, target_words, target_rationale FROM jobs WHERE id = ?')
        .get('old-job') as { mode: string; warnings: string | null; target_words: number | null; target_rationale: string | null };
      expect(row.mode).toBe('standard');
      expect(row.warnings).toBeNull();
      expect(row.target_words).toBeNull();
      expect(row.target_rationale).toBeNull();
      db.close();
    } finally {
      process.env.DB_PATH = prev;
      closeDatabase();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('v4 → v5 schema migration', () => {
  it('adds target columns to an existing v4 database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-migrate4-'));
    const dbPath = path.join(dir, 'v4.db');
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE jobs (
      id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'UPLOADED',
      progress INTEGER NOT NULL DEFAULT 0, current_step TEXT NOT NULL DEFAULT 'Initializing',
      original_filename TEXT NOT NULL, original_duration REAL,
      course_name TEXT, lecture_topic TEXT, audience_level TEXT NOT NULL DEFAULT 'undergraduate',
      mode TEXT NOT NULL DEFAULT 'standard', warnings TEXT,
      transcript_path TEXT, slides_path TEXT, notes_path TEXT, script_path TEXT,
      output_path TEXT, qa_digest_path TEXT, output_duration REAL,
      error_message TEXT, error_stage TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at DATETIME
    );`);
    old.exec(`INSERT INTO jobs (id, original_filename, mode) VALUES ('v4-job', 'deck.pdf', 'quick')`);
    old.pragma('user_version = 4');
    old.close();

    const prev = process.env.DB_PATH;
    closeDatabase();
    process.env.DB_PATH = dbPath;
    try {
      const db = initializeDatabase();
      expect(db.pragma('user_version', { simple: true })).toBe(7);
      const row = db.prepare('SELECT mode, target_words FROM jobs WHERE id = ?').get('v4-job') as {
        mode: string; target_words: number | null;
      };
      expect(row.mode).toBe('quick');       // existing data untouched
      expect(row.target_words).toBeNull();  // new column, no rewrite
      db.close();
    } finally {
      process.env.DB_PATH = prev;
      closeDatabase();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
