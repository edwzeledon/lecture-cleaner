import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLegacyDatabase } from './helpers/legacy-db';
import { initializeDatabase, closeDatabase } from '@/lib/db';
import {
  createJob, getJob, updateJobProgress, updateJobPaths, updateJobDuration,
  failJob, completeJob, deleteJob, getResumableJobs,
} from '@/lib/db';
import { createSegmentsFromTranscript, getSegments, getSegmentCount } from '@/lib/db';

describe('db v3', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('creates and reads a job with v3 fields', () => {
    const job = createJob('lecture.vtt', { courseName: 'CS101', audienceLevel: 'undergraduate' });
    expect(job.status).toBe('UPLOADED');
    expect(job.lectureContext.courseName).toBe('CS101');
    updateJobPaths(job.id, { transcriptPath: '/tmp/t.vtt', scriptPath: '/tmp/s.json' });
    updateJobDuration(job.id, 3600);
    const fetched = getJob(job.id)!;
    expect(fetched.transcriptPath).toBe('/tmp/t.vtt');
    expect(fetched.scriptPath).toBe('/tmp/s.json');
    expect(fetched.originalDuration).toBe(3600);
  });

  it('walks the v3 stage lifecycle', () => {
    const job = createJob('a.vtt');
    updateJobProgress(job.id, 'AUDIO_SYNTHESIS', 60, 'Synthesizing 3/10');
    expect(getResumableJobs().some((j) => j.id === job.id)).toBe(true);
    completeJob(job.id, '/out/condensed_lecture.mp4', '/out/qa_digest.md', 1500);
    const done = getJob(job.id)!;
    expect(done.status).toBe('COMPLETED');
    expect(done.outputDuration).toBe(1500);
    expect(done.qaDigestPath).toBe('/out/qa_digest.md');
  });

  it('stores and retrieves transcript segments, cascade-deletes with job', () => {
    const job = createJob('b.vtt');
    createSegmentsFromTranscript(job.id, [
      { speaker: 'Professor', start: 0, end: 5, text: 'Hello' },
      { speaker: 'Student', start: 5, end: 8, text: 'Question?' },
    ]);
    expect(getSegmentCount(job.id)).toBe(2);
    expect(getSegments(job.id)[1].speaker).toBe('Student');
    deleteJob(job.id);
    expect(getSegmentCount(job.id)).toBe(0);
  });

  it('records failure with stage and increments retry count', () => {
    const job = createJob('c.vtt');
    failJob(job.id, 'boom', 'SCRIPT_GENERATION');
    const failed = getJob(job.id)!;
    expect(failed.status).toBe('FAILED');
    expect(failed.errorStage).toBe('SCRIPT_GENERATION');
    expect(failed.retryCount).toBe(1);
  });
});

describe('initialization transaction', () => {
  let dir: string;
  let dbPath: string;
  let previousPath: string | undefined;
  beforeEach(() => {
    closeDatabase();
    previousPath = process.env.DB_PATH;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-schema-'));
    dbPath = path.join(dir, 'test.db');
    process.env.DB_PATH = dbPath;
  });
  afterEach(() => {
    closeDatabase();
    if (previousPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = previousPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function snapshot() {
    const db = new Database(dbPath);
    try {
      const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
      return { schema, version: db.pragma('user_version', { simple: true }),
        data: tables.map(({ name }) => ({ name, rows: db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all() })) };
    } finally { db.close(); }
  }

  it.each([
    ['unrelated table', "CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('preserve me');", 0],
    ['standalone view', 'CREATE VIEW unrelated AS SELECT 42 AS value;', 0],
    ['partial jobs schema', "CREATE TABLE jobs (id TEXT); INSERT INTO jobs VALUES ('partial');", 0],
    ['objects with index and trigger', `CREATE TABLE unrelated (value TEXT);
      CREATE INDEX unrelated_index ON unrelated(value);
      CREATE TRIGGER unrelated_trigger AFTER INSERT ON unrelated BEGIN SELECT 1; END;
      INSERT INTO unrelated VALUES ('preserve me');`, 0],
    ['v1', "CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('old');", 1],
    ['v2', "CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('old');", 2],
    ['future version', "CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('future');", 8],
  ])('unknown schema stays untouched (%s)', (_label, sql, version) => {
    const db = new Database(dbPath);
    db.exec(sql as string);
    db.pragma(`user_version = ${version}`);
    db.close();
    const before = snapshot();
    expect(() => initializeDatabase()).toThrow(/schema/i);
    expect(snapshot()).toEqual(before);
    // A failed initializer must release its connection/transaction immediately.
    const writer = new Database(dbPath, { timeout: 0 });
    try { writer.exec('BEGIN EXCLUSIVE; ROLLBACK'); } finally { writer.close(); }
  });

  it('failed migration rolls back all hops', () => {
    createLegacyDatabase(dbPath, 3);
    const db = new Database(dbPath);
    // Force the second hop to fail after the first hop has made schema changes.
    db.exec('ALTER TABLE jobs ADD COLUMN target_words INTEGER');
    db.close();
    const before = snapshot();
    expect(() => initializeDatabase()).toThrow(/duplicate column.*target_words/i);
    expect(snapshot()).toEqual(before);
    const writer = new Database(dbPath, { timeout: 0 });
    try { writer.exec('BEGIN EXCLUSIVE; ROLLBACK'); } finally { writer.close(); }
  });
});
