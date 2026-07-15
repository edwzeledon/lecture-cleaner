// lib/db/artifacts.ts
// Artifact tracking for resumable processing

import { getDatabase } from './client';
import { JobStage, Artifact } from '../types';
import crypto from 'crypto';
import fs from 'fs';

/**
 * Database row type for artifacts
 */
interface ArtifactRow {
  id: number;
  job_id: string;
  artifact_type: string;
  file_path: string;
  stage: string;
  checksum: string | null;
  created_at: string;
}

/**
 * Convert database row to Artifact
 */
function rowToArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    jobId: row.job_id,
    type: row.artifact_type as Artifact['type'],
    filePath: row.file_path,
    stage: row.stage as JobStage,
    checksum: row.checksum || undefined,
    createdAt: row.created_at,
  };
}

/**
 * Calculate file checksum
 */
function calculateChecksum(filePath: string): string | null {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('md5').update(content).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Save an artifact
 */
export function saveArtifact(
  jobId: string,
  type: Artifact['type'],
  filePath: string,
  stage: JobStage
): Artifact {
  const db = getDatabase();
  const checksum = calculateChecksum(filePath);

  const stmt = db.prepare(`
    INSERT INTO artifacts (job_id, artifact_type, file_path, stage, checksum)
    VALUES (@jobId, @type, @filePath, @stage, @checksum)
  `);

  const result = stmt.run({ jobId, type, filePath, stage, checksum });

  return {
    id: result.lastInsertRowid as number,
    jobId,
    type,
    filePath,
    stage,
    checksum: checksum || undefined,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Get artifacts for a job
 */
export function getArtifacts(jobId: string): Artifact[] {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT * FROM artifacts WHERE job_id = ? ORDER BY created_at ASC
  `);
  const rows = stmt.all(jobId) as ArtifactRow[];
  return rows.map(rowToArtifact);
}

/**
 * Get artifact by type
 */
export function getArtifactByType(
  jobId: string,
  type: Artifact['type']
): Artifact | null {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT * FROM artifacts 
    WHERE job_id = ? AND artifact_type = ?
    ORDER BY created_at DESC
    LIMIT 1
  `);
  const row = stmt.get(jobId, type) as ArtifactRow | undefined;
  return row ? rowToArtifact(row) : null;
}

/**
 * Check if artifact exists and is valid
 */
export function isArtifactValid(jobId: string, type: Artifact['type']): boolean {
  const artifact = getArtifactByType(jobId, type);
  if (!artifact) return false;

  // Check if file exists
  if (!fs.existsSync(artifact.filePath)) return false;

  // Verify checksum if we have one
  if (artifact.checksum) {
    const currentChecksum = calculateChecksum(artifact.filePath);
    return currentChecksum === artifact.checksum;
  }

  return true;
}

/**
 * Get last successful stage for a job
 */
export function getLastSuccessfulStage(jobId: string): JobStage | null {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT stage FROM artifacts 
    WHERE job_id = ?
    ORDER BY created_at DESC
    LIMIT 1
  `);
  const row = stmt.get(jobId) as { stage: string } | undefined;
  return row ? (row.stage as JobStage) : null;
}

/**
 * Delete artifacts for a job
 */
export function deleteArtifacts(jobId: string): number {
  const db = getDatabase();
  const stmt = db.prepare('DELETE FROM artifacts WHERE job_id = ?');
  const result = stmt.run(jobId);
  return result.changes;
}

/**
 * Get all artifacts of a specific type (for cleanup)
 */
export function getAllArtifactsByType(type: Artifact['type']): Artifact[] {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT * FROM artifacts WHERE artifact_type = ? ORDER BY created_at ASC
  `);
  const rows = stmt.all(type) as ArtifactRow[];
  return rows.map(rowToArtifact);
}
