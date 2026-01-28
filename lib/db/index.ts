// lib/db/index.ts
// Database module exports

export { initializeDatabase, getDatabasePath, databaseExists } from './schema';
export { getDatabase, closeDatabase, transaction } from './client';

export {
  createJob,
  getJob,
  getAllJobs,
  getResumableJobs,
  updateJobProgress,
  updateJobVideoPath,
  updateJobTranscriptPath,
  updateJobDuration,
  updateJobLectureContext,
  failJob,
  completeJob,
  resetJobToStage,
  deleteJob,
  getJobStats,
  cleanupOldJobs,
} from './jobs';

export {
  createSegmentsFromTranscript,
  getSegments,
  getSegmentsByClassification,
  getFlaggedSegments,
  getIncludedSegments,
  getExcludedSegments,
  updateSegmentClassification,
  batchUpdateClassifications,
  applyReviewDecisions,
  toggleSegmentInclusion,
  setUserOverride,
  getIncludedTimeRanges,
  getExcludedTimeRanges,
  calculateDurations,
  deleteJobSegments,
  getSegmentCount,
} from './segments';

export {
  saveArtifact,
  getArtifacts,
  getArtifactByType,
  isArtifactValid,
  getLastSuccessfulStage,
  deleteArtifacts,
  getAllArtifactsByType,
} from './artifacts';
