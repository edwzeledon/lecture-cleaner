// lib/db/artifacts.ts
// Artifact tracking for resumable processing

import { getDatabase } from './client';
import { JobStage, Artifact } from '../types';
import crypto from 'crypto';
import fs from 'fs';
import type { Run } from './job-runs';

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

interface SelectionBase {
  jobId: string;
  logicalKey: string;
  fingerprint: string;
  producerToken: string;
  generation: number;
}
export type SelectedArtifact = SelectionBase & (
  | { outcome: 'available'; filePath: string; sha256: string; size: number; duration?: number }
  | { outcome: 'unavailable'; warning: string }
);

/** Raw selection lookup. Reuse must go through artifact-store's integrity checks. */
export function readArtifactSelection(jobId: string, key: string): SelectedArtifact | null {
  const row = getDatabase().prepare(`SELECT job_id AS jobId, logical_key AS logicalKey,
    outcome, file_path AS filePath, sha256, size, fingerprint, producer_token AS producerToken,
    generation, duration, warning FROM selected_artifacts WHERE job_id=? AND logical_key=?`)
    .get(jobId, key) as (SelectionBase & {
      outcome: 'available' | 'unavailable'; filePath: string; sha256: string; size: number;
      duration: number | null; warning: string;
    }) | undefined;
  if (!row) return null;
  const base = { jobId: row.jobId, logicalKey: row.logicalKey, fingerprint: row.fingerprint,
    producerToken: row.producerToken, generation: row.generation };
  return row.outcome === 'unavailable'
    ? { ...base, outcome: row.outcome, warning: row.warning }
    : { ...base, outcome: row.outcome, filePath: row.filePath, sha256: row.sha256, size: row.size,
      ...(row.duration === null ? {} : { duration: row.duration }) };
}

/** The immediate transaction fences selection, audit, and warnings behind the same live owner. */
export function selectArtifact(run: Run, artifact: SelectedArtifact): boolean {
  const db = getDatabase();
  return db.transaction(() => {
    const owner = db.prepare(`SELECT status, warnings FROM jobs WHERE id=@jobId
      AND queue_generation=@generation AND run_token=@token AND lease_until_ms>@now
      AND status IN ('QUEUED','PARSING_INPUTS','SCRIPT_GENERATION','AUDIO_SYNTHESIS','VIDEO_RENDER')`)
      .get({ ...run, now: Date.now() }) as { status: JobStage; warnings: string | null } | undefined;
    if (!owner) return false;
    if (artifact.jobId !== run.jobId || artifact.producerToken !== run.token || artifact.generation !== run.generation) {
      throw new Error('Artifact producer does not match run');
    }
    const available = artifact.outcome === 'available';
    db.prepare(`INSERT INTO selected_artifacts (job_id, logical_key, outcome, file_path, sha256,
      size, fingerprint, producer_token, generation, duration, warning)
      VALUES (@jobId,@key,@outcome,@filePath,@sha256,@size,@fingerprint,@token,@generation,@duration,@warning)
      ON CONFLICT(job_id, logical_key) DO UPDATE SET outcome=excluded.outcome,
        file_path=excluded.file_path, sha256=excluded.sha256, size=excluded.size,
        fingerprint=excluded.fingerprint, producer_token=excluded.producer_token,
        generation=excluded.generation, duration=excluded.duration, warning=excluded.warning`)
      .run({ ...run, key: artifact.logicalKey, outcome: artifact.outcome,
        filePath: available ? artifact.filePath : null, sha256: available ? artifact.sha256 : null,
        size: available ? artifact.size : null, fingerprint: artifact.fingerprint,
        duration: available ? artifact.duration ?? null : null,
        warning: available ? null : artifact.warning });
    if (available) {
      db.prepare(`INSERT INTO artifacts (job_id, artifact_type, file_path, stage, checksum)
        VALUES (?, ?, ?, ?, ?)`).run(run.jobId, artifact.logicalKey, artifact.filePath, owner.status, artifact.sha256);
    } else {
      const parsed: unknown = owner.warnings ? JSON.parse(owner.warnings) : [];
      const warnings = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
      if (!warnings.includes(artifact.warning)) warnings.push(artifact.warning);
      db.prepare('UPDATE jobs SET warnings=? WHERE id=?').run(JSON.stringify(warnings), run.jobId);
    }
    return true;
  }).immediate();
}
