/**
 * Local Automation Runner — shared types and constants.
 * Pure Node.js contracts so both the CLI and Electron main process (step 2)
 * can share a single implementation with zero Electron runtime coupling.
 */

export type AutomationRunStatus = 'ok' | 'failed' | 'skipped_precheck' | 'timeout' | 'missed' | 'queued';

export type AutomationOutcomeCode =
  | 'ok'
  | 'timeout'
  | 'spawn_error'
  | 'signal_terminated'
  | 'nonzero_exit'
  | 'structured_json_error'
  | 'structured_status_error'
  | 'unhandled_exception'
  | 'stderr_fatal_error'
  | 'skipped_precheck'
  | 'missed'
  | 'expired'
  | 'queued';

export type AutomationTrigger = 'manual' | 'scheduled';

export type AutomationActionKind = 'shell' | 'terminal-prompt' | 'agent-turn';

export type AgentTurnCli = 'omp' | 'agy' | 'claude' | 'codex';

export interface TerminalPromptTarget {
  sessionId?: string;
  projectId?: string;
  labelMatch?: string;
}

export interface AgentTurnConfig {
  cli: AgentTurnCli;
  model?: string;
  extraArgs?: string[];
}

export interface DeliverTerminalPromptRequest {
  sessionId?: string;
  projectId?: string;
  labelMatch?: string;
  prompt: string;
}

export interface DeliverTerminalPromptResult {
  delivered: boolean;
  sessionId?: string;
  detail?: string;
}

export type DeliverTerminalPromptFn = (
  opts: DeliverTerminalPromptRequest,
) => Promise<DeliverTerminalPromptResult>;

export interface AutomationRetryPolicy {
  maxRetries: number;
  delayMinutes?: number;
  backoffMinutes?: number[];
  retryOnPatterns?: string[];
  deadlineIso?: string;
}

export interface AutomationDefinition {
  id: string;
  name: string;
  /** Standard 5-field cron, shorthand (hourly, daily, weekdays, weekly), or one-shot bell (once@YYYY-MM-DD HH:MM, once@<ISO>, once:+Nm/+Nh). */
  schedule: string;
  /** Optional IANA timezone for recurring cron evaluation (e.g. 'Asia/Ho_Chi_Minh', 'UTC'). Defaults to host local time. */
  timezone?: string;
  /** Action type. Defaults to 'shell' when omitted for 100% backwards compatibility. */
  actionKind?: AutomationActionKind;
  /** Shell command (required for 'shell'; optional/empty for 'terminal-prompt' and 'agent-turn'). */
  command: string;
  /** Prompt text used by 'terminal-prompt' and 'agent-turn' actions. */
  prompt?: string;
  /** Target selector for 'terminal-prompt' actions. */
  terminalTarget?: TerminalPromptTarget;
  /** Headless CLI config for 'agent-turn' actions. */
  agentTurn?: AgentTurnConfig;
  cwd?: string;
  /** Optional shell command that must exit 0 (and not emit SKIP/NO_WORK) before the main action runs. */
  precheck?: string;
  /** Precheck timeout in seconds (default: 60). */
  precheckTimeout?: number;
  /** Main action timeout in seconds (default: 300). */
  timeout: number;
  /** Optional ISO-8601 upper-bound deadline (--by). Past this time the job will not run and auto-disables. */
  notAfter?: string;
  /** Automatically set enabled=false after a successful run. Defaults to true for once@ schedules. */
  autoDisableOnSuccess?: boolean;
  /** Optional lightweight retry/backoff policy for quota, RAM-gate, timeout, or precondition wait errors. */
  retryPolicy?: AutomationRetryPolicy;
  /** Persisted ISO timestamp of the next scheduled one-shot retry (managed by scheduler). */
  nextRetryAt?: string;
  /** Persisted consecutive retry counter (reset to 0 on ok). */
  retryCount?: number;
  enabled: boolean;
  /** Optional ISO-8601 timestamp recorded when the automation was last created enabled or re-enabled. */
  enabledAt?: string;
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
  actionKind?: AutomationActionKind;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  status: AutomationRunStatus;
  /** Machine-readable classification explaining why this status was chosen (especially for zero-exit failures). */
  outcomeCode?: AutomationOutcomeCode;
  /** Exact scheduled slot timestamp (ISO-8601) that triggered this run, used for deduplication and auditability. */
  scheduledFor?: string;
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
  /** Target terminal session id when actionKind === 'terminal-prompt'. */
  terminalSessionId?: string;
  /** 1-based retry attempt index if this execution was launched by retryPolicy. */
  retryAttempt?: number;
  /** Scheduled next retry timestamp if this failed/timed-out run armed a retry. */
  nextRetryAt?: string;
}

export interface CreateAutomationInput {
  id?: string;
  name: string;
  schedule: string;
  timezone?: string;
  actionKind?: AutomationActionKind;
  command?: string;
  prompt?: string;
  terminalTarget?: TerminalPromptTarget;
  agentTurn?: AgentTurnConfig;
  cwd?: string;
  precheck?: string;
  precheckTimeout?: number;
  timeout?: number;
  notAfter?: string;
  autoDisableOnSuccess?: boolean;
  retryPolicy?: AutomationRetryPolicy;
  enabled?: boolean;
}

export interface UpdateAutomationInput {
  name?: string;
  schedule?: string;
  timezone?: string | null;
  actionKind?: AutomationActionKind;
  command?: string;
  prompt?: string | null;
  terminalTarget?: TerminalPromptTarget | null;
  agentTurn?: AgentTurnConfig | null;
  cwd?: string | null;
  precheck?: string | null;
  precheckTimeout?: number | null;
  timeout?: number;
  notAfter?: string | null;
  autoDisableOnSuccess?: boolean | null;
  retryPolicy?: AutomationRetryPolicy | null;
  nextRetryAt?: string | null;
  retryCount?: number | null;
  enabled?: boolean;
}

export const AUTOMATION_STORE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_AUTOMATION_TIMEOUT_SEC = 300;
export const DEFAULT_PRECHECK_TIMEOUT_SEC = 60;
export const DEFAULT_OUTPUT_TAIL_BYTES = 16 * 1024;
export const DEFAULT_RETRY_DELAY_MINUTES = 15;
export const DEFAULT_RETRY_ON_PATTERNS = [
  'QUOTA',
  '429',
  'RATE_LIMIT',
  'RAM_GATE',
  'PRECONDITION_WAIT',
  'TIMEOUT',
] as const;
export const DEFAULT_MAX_RUN_HISTORY_ENTRIES = 500;
export const DEFAULT_MAX_RUN_HISTORY_BYTES = 2 * 1024 * 1024;
export const VALID_ACTION_KINDS: ReadonlySet<AutomationActionKind> = new Set([
  'shell',
  'terminal-prompt',
  'agent-turn',
]);
export const VALID_AGENT_TURN_CLIS: ReadonlySet<AgentTurnCli> = new Set([
  'omp',
  'agy',
  'claude',
  'codex',
]);
export const DEFAULT_AGY_AUTOMATION_MODEL = 'gemini-4-neon-high' as const;
export const AUTOMATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
