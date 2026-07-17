// lib/db/artifacts.ts
// Artifact tracking for resumable processing

import { getDatabase } from './client';
import { JobStage, Artifact } from '../types';
import crypto from 'crypto';
import fs from 'fs';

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

