import type { OperationContext } from './operation';

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: { mode: 'complete'; limitBytes?: number }
    | { mode: 'lines'; maxLineBytes?: number; onLine: (line: string) => void };
  stderrTailBytes?: number;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  stderrTruncated: boolean;
}

export interface GuardIdentity {
  guardId: string;
  pid: number;
  pgid: number;
  processStartToken: string;
}

export interface WorkloadCleanupEvidence {
  guardId: string;
  workload: 'never-started' | 'terminated';
  guard: 'reaped' | 'absent';
}

export interface CommandHost {
  run(command: string, args: readonly string[], ctx: OperationContext, options?: CommandOptions): Promise<CommandResult>;
  drain(): Promise<void>;
  forceStop(): Promise<void>;
}

export interface CommandHostOptions {
  registerGuard?: (identity: GuardIdentity) => Promise<void>;
  onWorkloadCleaned?: (identity: GuardIdentity, evidence: WorkloadCleanupEvidence) => void;
  onCleanupUncertain?: (identity: GuardIdentity) => void;
}
