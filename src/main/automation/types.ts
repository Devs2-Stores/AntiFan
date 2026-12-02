/**
 * Local Automation Runner — shared types and constants.
 * Pure Node.js contracts so both the CLI and Electron main process (step 2)
 * can share a single implementation with zero Electron runtime coupling.
 */

export type AutomationRunStatus = 'ok' | 'failed' | 'skipped_precheck' | 'timeout' | 'missed' | 'queued';

export type AutomationTrigger = 'manual' | 'scheduled';

export interface AutomationDefinition {
  id: string;
  name: string;
  /** Standard 5-field cron expression or shorthand (hourly, daily, weekdays, weekly, with optional @HH:MM). */
  schedule: string;
  command: string;
  cwd?: string;
  /** Optional shell command that must exit 0 before the main command runs (skipped on manual run-now by default). */
  precheck?: string;
  /** Precheck timeout in seconds (default: 60). */
  precheckTimeout?: number;
  /** Main command timeout in seconds (default: 300). */
  timeout: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationStoreFile {
  schemaVersion: 1;
  automations: AutomationDefinition[];
}

export interface AutomationRunRecord {
  runId: string;
  automationId: string;
  automationName: string;
  trigger: AutomationTrigger;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  status: AutomationRunStatus;
  stdoutTail: string;
  stderrTail: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  precheckRan: boolean;
  precheckExitCode?: number | null;
  precheckTimedOut?: boolean;
  precheckStderrTail?: string;
  error?: string;
  /** Durable spawn-queue ticket id when status === 'queued'. */
  ticketId?: string;
  /** 1-based FIFO position at enqueue time when status === 'queued'. */
  queuePosition?: number;
}

export interface CreateAutomationInput {
  id?: string;
  name: string;
  schedule: string;
  command: string;
  cwd?: string;
  precheck?: string;
  precheckTimeout?: number;
  timeout?: number;
  enabled?: boolean;
}

export interface UpdateAutomationInput {
  name?: string;
  schedule?: string;
  command?: string;
  cwd?: string | null;
  precheck?: string | null;
  precheckTimeout?: number | null;
  timeout?: number;
  enabled?: boolean;
}

export const AUTOMATION_STORE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_AUTOMATION_TIMEOUT_SEC = 300;
export const DEFAULT_PRECHECK_TIMEOUT_SEC = 60;
export const DEFAULT_OUTPUT_TAIL_BYTES = 16 * 1024;
export const AUTOMATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
