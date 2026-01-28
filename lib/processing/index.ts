// lib/processing/index.ts
// Processing module exports

export {
  ProcessingOrchestrator,
  getOrchestrator,
} from './orchestrator';
export type { OrchestratorConfig } from './orchestrator';

export { isWhisperAvailable, checkPythonEnvironment } from './pythonRunner';
