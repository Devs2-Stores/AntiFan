/**
 * Local Automation Runner — action executor (shell, terminal-prompt, agent-turn),
 * zero-credit precheck gate, SpawnQueue RAM-gate, timeout & tail capture.
 *
 * Semantics:
 * - Precheck: optional shell command with default 60s timeout. Must exit 0 and not emit
 *   a standalone `SKIP` / `NO_WORK` signal on stdout for the main action to run.
 *   Non-zero exit, error, timeout, or `SKIP`/`NO_WORK` records `status: 'skipped_precheck'`
 *   and does not run the main action (for `agent-turn`, precheck runs BEFORE SpawnQueue
 *   so skipped runs consume zero tokens and zero agent processes).
 * - Run-now (`trigger: 'manual'`): skips precheck by default unless `skipPrecheck: false`.
 * - Scheduled (`trigger: 'scheduled'`): runs precheck by default unless `skipPrecheck: true`.
 * - Action kinds:
 *   - `'shell'` (default): executes `automation.command` via shell (SpawnQueue RAM-gated).
 *   - `'terminal-prompt'`: delivers `automation.prompt` into an existing live terminal
 *     through `deliverTerminalPrompt` adapter (**0 MB additional RAM**, bypasses SpawnQueue).
 *   - `'agent-turn'`: executes headless CLI turn (`omp | agy | claude | codex`) through
 *     SpawnQueue RAM-gate after zero-credit precheck passes.
 * - Output capture: retains only the last `maxTailBytes` (default 16 KB) of stdout and stderr.
 * - Timeout: terminates the entire child process tree (`taskkill /T /F` on Windows,
 *   process group `SIGKILL` on POSIX) and records `status: 'timeout'`.
 */

import * as cp from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { classifyCommandOutcome } from './outcome';
import { AutomationStore } from './store';
import {
  probeMachinePressure,
  type MachinePressureProbeOptions,
  type MachinePressureVerdict,
  type SpawnWorkerKind,
} from '../spawn/machine-pressure-probe';
import { getSharedSpawnQueue, type ISpawnQueue } from '../spawn/spawn-queue';
import {
  DEFAULT_AGY_AUTOMATION_MODEL,
  DEFAULT_OUTPUT_TAIL_BYTES,
  DEFAULT_PRECHECK_TIMEOUT_SEC,
  type AgentTurnConfig,
  type AutomationActionKind,
  type AutomationDefinition,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationTrigger,
  type DeliverTerminalPromptFn,
  type DeliverTerminalPromptResult,
} from './types';

type CrossSpawnFn = (
  command: string,
  args: readonly string[],
  options?: cp.SpawnOptions,
) => cp.ChildProcess;

let cachedCrossSpawn: CrossSpawnFn | null | undefined;

function getCrossSpawn(): CrossSpawnFn | null {
  if (cachedCrossSpawn !== undefined) return cachedCrossSpawn;
  try {
    // `cross-spawn` is declared in package.json dependencies and safely handles
    // Windows .cmd/.bat/.exe argument quoting without invoking an intermediate shell.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('cross-spawn') as CrossSpawnFn | { default?: CrossSpawnFn };
    cachedCrossSpawn = typeof mod === 'function' ? mod : typeof mod?.default === 'function' ? mod.default : null;
  } catch {
    cachedCrossSpawn = null;
  }
  return cachedCrossSpawn;
}

export class BoundedTailBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private truncatedFlag = false;

  constructor(maxBytes: number = DEFAULT_OUTPUT_TAIL_BYTES) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
  }

  public push(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0) return;

    if (this.maxBytes === 0) {
      this.truncatedFlag = true;
      return;
    }

    if (buf.length >= this.maxBytes) {
      if (this.totalBytes > 0 || buf.length > this.maxBytes) {
        this.truncatedFlag = true;
      }
      this.chunks = [buf.subarray(buf.length - this.maxBytes)];
      this.totalBytes = this.maxBytes;
      return;
    }

    this.chunks.push(buf);
    this.totalBytes += buf.length;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      this.truncatedFlag = true;
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0] as Buffer;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.totalBytes -= overflow;
      }
    }
  }

  public get truncated(): boolean {
    return this.truncatedFlag;
  }

  public toString(): string {
    if (this.chunks.length === 0) return '';
    let combined = this.chunks.length === 1 ? (this.chunks[0] as Buffer) : Buffer.concat(this.chunks, this.totalBytes);
    if (this.truncatedFlag) {
      // Drop leading UTF-8 continuation bytes (10xxxxxx) if truncation sliced mid-codepoint.
      let offset = 0;
      while (offset < combined.length && ((combined[offset] as number) & 0xc0) === 0x80) {
        offset += 1;
      }
      if (offset > 0) {
        combined = combined.subarray(offset);
      }
    }
    return combined.toString('utf8');
  }
}

export interface CommandExecOptions {
  cwd?: string;
  timeoutMs: number;
  maxTailBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface CommandExecResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdoutTail: string;
  stderrTail: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  error?: string;
}

export interface AgentTurnInvocation {
  command: string;
  args: string[];
}

export interface AgentTurnExecutorRequest {
  automation: AutomationDefinition;
  config: AgentTurnConfig;
  prompt: string;
  cwd?: string;
  timeoutMs: number;
  maxTailBytes: number;
  env?: NodeJS.ProcessEnv;
}

export type AgentTurnExecutorFn = (req: AgentTurnExecutorRequest) => Promise<CommandExecResult>;

export interface ResolvedAgentTurnModel {
  model?: string;
  normalizedFrom?: string;
  usedDefault: boolean;
}

/**
 * Strips model-override flags (`--model`, `--model=...`, `-m`, `-m=...`) from `extraArgs`
 * so AGY executions can never override the enforced exact model via `extraArgs`.
 */
export function stripAgyModelOverrideArgs(extraArgs?: readonly string[]): string[] {
  if (!Array.isArray(extraArgs)) return [];
  const out: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (typeof arg !== 'string' || arg.length === 0) continue;
    const trimmed = arg.trim();
    if (!trimmed) continue;
    if (trimmed === '--model' || trimmed === '-m') {
      // Skip flag and its value token if present
      i += 1;
      continue;
    }
    if (trimmed.startsWith('--model=') || trimmed.startsWith('-m=')) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * Returns true if `extraArgs` contains any recognized model-override flag (`--model`, `--model=...`, `-m`, `-m=...`).
 */
export function hasAgyModelOverrideArg(extraArgs?: readonly string[]): boolean {
  if (!Array.isArray(extraArgs)) return false;
  for (const raw of extraArgs) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (
      trimmed === '--model' ||
      trimmed === '-m' ||
      trimmed.startsWith('--model=') ||
      trimmed.startsWith('-m=')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the effective runtime model for an `agent-turn` action.
 * For `cli === 'agy'`:
 * - ALWAYS enforces exact `DEFAULT_AGY_AUTOMATION_MODEL` (`gemini-4-neon-high`) regardless
 *   of blank, stale preset, bare family, or non-default stored model.
 * For non-AGY CLIs (`omp`, `claude`, `codex`):
 * - Passes through the configured model untouched.
 */
export function resolveEffectiveAgentTurnModel(
  config: Pick<AgentTurnConfig, 'cli' | 'model'>,
): ResolvedAgentTurnModel {
  const raw = config.model?.trim() || undefined;
  if (config.cli !== 'agy') {
    return { model: raw, usedDefault: false };
  }
  if (!raw) {
    return { model: DEFAULT_AGY_AUTOMATION_MODEL, usedDefault: true };
  }
  if (raw === DEFAULT_AGY_AUTOMATION_MODEL) {
    return { model: DEFAULT_AGY_AUTOMATION_MODEL, usedDefault: false };
  }
  return {
    model: DEFAULT_AGY_AUTOMATION_MODEL,
    normalizedFrom: raw,
    usedDefault: false,
  };
}

export function buildAgentTurnInvocation(config: AgentTurnConfig, prompt: string): AgentTurnInvocation {
  const rawExtra = Array.isArray(config.extraArgs)
    ? config.extraArgs.filter((arg) => typeof arg === 'string' && arg.length > 0)
    : [];
  const resolved = resolveEffectiveAgentTurnModel(config);
  const model = resolved.model;

  switch (config.cli) {
    case 'omp':
      return {
        command: 'omp',
        args: [...(model ? ['--model', model] : []), ...rawExtra, '-p', prompt],
      };
    case 'agy': {
      // Strictly enforce exact gemini-4-neon-high and strip any --model/-m overrides from extraArgs.
      const sanitizedExtra = stripAgyModelOverrideArgs(rawExtra);
      return {
        command: 'agy',
        args: ['--model', DEFAULT_AGY_AUTOMATION_MODEL, ...sanitizedExtra, '-p', prompt],
      };
    }
    case 'claude':
      return {
        command: 'claude',
        args: [...(model ? ['--model', model] : []), ...rawExtra, '-p', prompt],
      };
    case 'codex':
      return {
        command: 'codex',
        args: ['exec', ...(model ? ['--model', model] : []), ...rawExtra, prompt],
      };
  }
}

/**
 * Inspects precheck stdout for explicit zero-credit skip markers (`SKIP` or `NO_WORK`).
 * Matches a non-empty trimmed line starting with `SKIP` or `NO_WORK` as a standalone token
 * (e.g. `SKIP`, `NO_WORK`, `SKIP: no new items`, `NO_WORK - clean`).
 */
export function detectPrecheckSkipSignal(stdout: string): string | null {
  if (!stdout) return null;
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = (lines[i] ?? '').trim();
    if (!trimmed) continue;
    const match = /^(SKIP|NO_WORK)(?:$|\s|:|-)/i.exec(trimmed);
    if (match) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Resolves the SpawnQueue worker kind for an automation.
 * Returns `null` for `'terminal-prompt'` because writing to an existing live PTY consumes 0 MB RAM.
 */
export function resolveAutomationWorkerKind(
  automation: Pick<AutomationDefinition, 'actionKind' | 'agentTurn'>,
): SpawnWorkerKind | null {
  const kind: AutomationActionKind = automation.actionKind ?? 'shell';
  if (kind === 'terminal-prompt') {
    return null;
  }
  if (kind === 'agent-turn') {
    const cli = automation.agentTurn?.cli;
    if (cli === 'agy') return 'agy';
    if (cli === 'omp') return 'omp';
    return 'headless';
  }
  return 'automation';
}

function killProcessTree(child: cp.ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore already exited
    }
    return;
  }

  if (process.platform === 'win32') {
    const killer = cp.spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore
    }
  }
}

function validateWorkingDir(cwd?: string): CommandExecResult | null {
  if (!cwd) return null;
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(cwd);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      stdoutTail: '',
      stderrTail: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      error: `Working directory does not exist: ${cwd}`,
    };
  }
  return null;
}

function runChildProcess(
  spawnFn: () => cp.ChildProcess,
  options: CommandExecOptions,
): Promise<CommandExecResult> {
  const maxTailBytes = options.maxTailBytes ?? DEFAULT_OUTPUT_TAIL_BYTES;
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));

  const cwdError = validateWorkingDir(options.cwd);
  if (cwdError) {
    return Promise.resolve(cwdError);
  }

  return new Promise<CommandExecResult>((resolve) => {
    const stdoutBuf = new BoundedTailBuffer(maxTailBytes);
    const stderrBuf = new BoundedTailBuffer(maxTailBytes);
    let settled = false;
    let timedOut = false;
    let spawnError: string | undefined;
    let killGraceTimer: NodeJS.Timeout | null = null;

    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      resolve({
        exitCode,
        signal,
        timedOut,
        stdoutTail: stdoutBuf.toString(),
        stderrTail: stderrBuf.toString(),
        stdoutTruncated: stdoutBuf.truncated,
        stderrTruncated: stderrBuf.truncated,
        ...(spawnError ? { error: spawnError } : {}),
      });
    };

    let child: cp.ChildProcess;
    try {
      child = spawnFn();
    } catch (err) {
      spawnError = err instanceof Error ? err.message : String(err);
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        stdoutTail: '',
        stderrTail: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        error: spawnError,
      });
      return;
    }

    child.stdout?.on('data', (chunk: Buffer) => stdoutBuf.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrBuf.push(chunk));

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      // Safety net in case a grandchild keeps stdout/stderr handles open after kill.
      killGraceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, 'SIGKILL');
      }, 3000);
      killGraceTimer.unref();
    }, timeoutMs);
    timeoutTimer.unref();

    child.once('error', (err: Error) => {
      spawnError = err.message;
      finish(null, null);
    });

    child.once('close', (code, signal) => {
      finish(code, signal);
    });
  });
}

export function executeShellCommand(command: string, options: CommandExecOptions): Promise<CommandExecResult> {
  return runChildProcess(
    () =>
      cp.spawn(command, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    options,
  );
}

/**
 * Executes a direct argv command without shell interpolation (safe for arbitrary prompts).
 * Uses `cross-spawn` on Windows so `.cmd`/`.bat`/`.exe` shims resolve cleanly without shell injection.
 */
export function executeArgvCommand(
  command: string,
  args: readonly string[],
  options: CommandExecOptions,
): Promise<CommandExecResult> {
  const spawnOpts: cp.SpawnOptions = {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  return runChildProcess(() => {
    const crossSpawn = getCrossSpawn();
    if (crossSpawn) {
      return crossSpawn(command, args, spawnOpts);
    }
    return cp.spawn(command, [...args], { ...spawnOpts, shell: false });
  }, options);
}

function withPromiseTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out after ${Math.ceil(timeoutMs / 1000)}s`));
    }, Math.max(1, Math.floor(timeoutMs)));
    timer.unref?.();
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export interface RunAutomationOptions {
  /** 'manual' (default for run-now) skips precheck unless skipPrecheck is explicitly false. */
  trigger?: AutomationTrigger;
  /** Override default precheck skip policy. */
  skipPrecheck?: boolean;
  /** Override stdout/stderr tail cap in bytes (default: 16 KB). */
  maxTailBytes?: number;
  /** Custom environment variables passed to spawned commands. */
  env?: NodeJS.ProcessEnv;
  /** Optional pressure probe override (defaults to shared `probeMachinePressure`). */
  probePressure?: (opts: MachinePressureProbeOptions) => Promise<MachinePressureVerdict>;
  /** Optional durable spawn queue override (defaults to `getSharedSpawnQueue`). */
  spawnQueue?: ISpawnQueue;
  /** Internal/test flag: skip the machine pressure gate (set by the queue executor once admitted). */
  skipSpawnGate?: boolean;
  /** When true (default), enqueue into the FIFO spawn queue under host pressure instead of failing. */
  queueOnPressure?: boolean;
  /** Adapter injected by Electron main process for `'terminal-prompt'` actions (0 MB RAM). */
  deliverTerminalPrompt?: DeliverTerminalPromptFn;
  /** Optional executor override for `'agent-turn'` actions (useful for tests or custom CLI routing). */
  agentTurnExecutor?: AgentTurnExecutorFn;
  /** 1-based retry attempt number when invoked via retryPolicy. */
  retryAttempt?: number;
  /** Exact scheduled slot timestamp (ISO-8601) that triggered this run. */
  scheduledFor?: string;
}

interface PrecheckOutcome {
  ran: boolean;
  skipped: boolean;
  record?: AutomationRunRecord;
  exitCode?: number | null;
  timedOut?: boolean;
  stderrTail?: string;
}

async function runPrecheckGate(
  automation: AutomationDefinition,
  ctx: {
    runId: string;
    startMs: number;
    startedAt: string;
    trigger: AutomationTrigger;
    actionKind: AutomationActionKind;
    maxTailBytes: number;
    env?: NodeJS.ProcessEnv;
    retryAttempt?: number;
    scheduledFor?: string;
  },
): Promise<PrecheckOutcome> {
  if (!automation.precheck) {
    return { ran: false, skipped: false };
  }
  const precheckTimeoutMs = (automation.precheckTimeout ?? DEFAULT_PRECHECK_TIMEOUT_SEC) * 1000;
  const precheckResult = await executeShellCommand(automation.precheck, {
    cwd: automation.cwd,
    timeoutMs: precheckTimeoutMs,
    maxTailBytes: ctx.maxTailBytes,
    env: ctx.env,
  });

  const skipSignal =
    !precheckResult.timedOut && !precheckResult.error && precheckResult.exitCode === 0
      ? detectPrecheckSkipSignal(precheckResult.stdoutTail)
      : null;

  if (precheckResult.timedOut || precheckResult.error || precheckResult.exitCode !== 0 || skipSignal !== null) {
    const endMs = Date.now();
    const errorDetail = precheckResult.timedOut
      ? `Precheck timed out after ${automation.precheckTimeout ?? DEFAULT_PRECHECK_TIMEOUT_SEC}s`
      : skipSignal !== null
        ? `Precheck signaled skip (${skipSignal})`
        : precheckResult.error;
    const record: AutomationRunRecord = {
      runId: ctx.runId,
      automationId: automation.id,
      automationName: automation.name,
      trigger: ctx.trigger,
      ...(automation.actionKind ? { actionKind: ctx.actionKind } : {}),
      startedAt: ctx.startedAt,
      endedAt: new Date(endMs).toISOString(),
      durationMs: Math.max(0, endMs - ctx.startMs),
      exitCode: precheckResult.exitCode,
      signal: precheckResult.signal,
      status: 'skipped_precheck',
      outcomeCode: 'skipped_precheck',
      ...(ctx.scheduledFor ? { scheduledFor: ctx.scheduledFor } : {}),
      stdoutTail: precheckResult.stdoutTail,
      stderrTail: precheckResult.stderrTail,
      stdoutTruncated: precheckResult.stdoutTruncated,
      stderrTruncated: precheckResult.stderrTruncated,
      precheckRan: true,
      precheckExitCode: precheckResult.exitCode,
      precheckTimedOut: precheckResult.timedOut,
      precheckStderrTail: precheckResult.stderrTail,
      ...(ctx.retryAttempt ? { retryAttempt: ctx.retryAttempt } : {}),
      ...(errorDetail ? { error: errorDetail } : {}),
    };
    return {
      ran: true,
      skipped: true,
      record,
      exitCode: precheckResult.exitCode,
      timedOut: precheckResult.timedOut,
      stderrTail: precheckResult.stderrTail,
    };
  }

  return {
    ran: true,
    skipped: false,
    exitCode: precheckResult.exitCode,
    timedOut: precheckResult.timedOut,
    stderrTail: precheckResult.stderrTail,
  };
}

export async function runAutomation(
  store: AutomationStore,
  id: string,
  options: RunAutomationOptions = {},
): Promise<AutomationRunRecord> {
  const automation = store.get(id);
  if (!automation) {
    throw new Error(`Automation "${id}" not found`);
  }

  const actionKind: AutomationActionKind = automation.actionKind ?? 'shell';
  const trigger: AutomationTrigger = options.trigger ?? 'manual';
  const skipPrecheck = options.skipPrecheck ?? (trigger === 'manual');
  const maxTailBytes = options.maxTailBytes ?? DEFAULT_OUTPUT_TAIL_BYTES;

  const runId = crypto.randomUUID();
  const startMs = Date.now();
  const startedAt = new Date(startMs).toISOString();

  const precheckCtx = {
    runId,
    startMs,
    startedAt,
    trigger,
    actionKind,
    maxTailBytes,
    env: options.env,
    retryAttempt: options.retryAttempt,
    scheduledFor: options.scheduledFor,
  };

  let precheckOutcome: PrecheckOutcome = { ran: false, skipped: false };

  // For agent-turn and terminal-prompt, evaluate zero-credit precheck BEFORE touching SpawnQueue
  // so SKIP / NO_WORK / non-zero precheck exits without spending tokens or reserving agent RAM.
  if (!skipPrecheck && automation.precheck && (actionKind === 'agent-turn' || actionKind === 'terminal-prompt')) {
    precheckOutcome = await runPrecheckGate(automation, precheckCtx);
    if (precheckOutcome.skipped && precheckOutcome.record) {
      store.appendRun(precheckOutcome.record);
      return precheckOutcome.record;
    }
  }

  const workerKind = resolveAutomationWorkerKind(automation);

  if (workerKind !== null && options.skipSpawnGate !== true) {
    const queue = options.spawnQueue ?? getSharedSpawnQueue();
    const probeFn = options.probePressure ?? probeMachinePressure;
    const probe = await probeFn({
      workerKind,
      inFlightReservedMb: queue.getInFlightReservedMb(),
    });
    if (!probe.ok) {
      const endMs = Date.now();
      if (options.queueOnPressure !== false) {
        const enq = queue.enqueue({
          source: 'automation',
          kind: workerKind,
          dedupeKey: `automation:${automation.id}`,
          label: automation.name,
          reasons: probe.reasons,
          probe,
          payload: {
            automationId: automation.id,
            trigger,
            skipPrecheck: precheckOutcome.ran ? true : skipPrecheck,
            maxTailBytes,
            ...(options.retryAttempt ? { retryAttempt: options.retryAttempt } : {}),
            ...(options.scheduledFor ? { scheduledFor: options.scheduledFor } : {}),
          },
        });
        const queuedRecord: AutomationRunRecord = {
          runId,
          automationId: automation.id,
          automationName: automation.name,
          trigger,
          ...(automation.actionKind ? { actionKind } : {}),
          startedAt,
          endedAt: new Date(endMs).toISOString(),
          durationMs: Math.max(0, endMs - startMs),
          exitCode: null,
          signal: null,
          status: 'queued',
          outcomeCode: 'queued',
          ...(options.scheduledFor ? { scheduledFor: options.scheduledFor } : {}),
          stdoutTail: '',
          stderrTail: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          precheckRan: precheckOutcome.ran,
          ...(precheckOutcome.ran
            ? {
                precheckExitCode: precheckOutcome.exitCode,
                precheckTimedOut: precheckOutcome.timedOut,
                precheckStderrTail: precheckOutcome.stderrTail,
              }
            : {}),
          ticketId: enq.ticketId,
          queuePosition: enq.position,
          ...(options.retryAttempt ? { retryAttempt: options.retryAttempt } : {}),
          error: `Queued (ticket ${enq.ticketId}, position ${enq.position}): ${probe.reasons.join('; ')}`,
        };
        store.appendRun(queuedRecord);
        return queuedRecord;
      }
      const blockedRecord: AutomationRunRecord = {
        runId,
        automationId: automation.id,
        automationName: automation.name,
        trigger,
        ...(automation.actionKind ? { actionKind } : {}),
        startedAt,
        endedAt: new Date(endMs).toISOString(),
        durationMs: Math.max(0, endMs - startMs),
        exitCode: null,
        signal: null,
        status: 'failed',
        stdoutTail: '',
        stderrTail: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        precheckRan: precheckOutcome.ran,
        ...(options.retryAttempt ? { retryAttempt: options.retryAttempt } : {}),
        error: `RAM_GATE: Blocked by host pressure (pass queueOnPressure:true to enqueue): ${probe.reasons.join('; ')}`,
      };
      store.appendRun(blockedRecord);
      return blockedRecord;
    }
    queue.recordImmediateSpawn(workerKind, probe.estimatedMb, `auto-${runId}`);
  }

  // Standard shell precheck runs here to preserve legacy ordering for shell jobs.
  if (!precheckOutcome.ran && !skipPrecheck && automation.precheck) {
    precheckOutcome = await runPrecheckGate(automation, precheckCtx);
    if (precheckOutcome.skipped && precheckOutcome.record) {
      store.appendRun(precheckOutcome.record);
      return precheckOutcome.record;
    }
  }

  // Execute action according to actionKind
  if (actionKind === 'terminal-prompt') {
    const prompt = automation.prompt?.trim() ?? '';
    const adapter = options.deliverTerminalPrompt;
    let status: AutomationRunStatus = 'failed';
    let exitCode: number | null = 1;
    let stdoutTail = '';
    let stderrTail = '';
    let errorDetail: string | undefined;
    let terminalSessionId: string | undefined;

    if (!prompt) {
      errorDetail = 'Automation prompt is empty for actionKind "terminal-prompt"';
    } else if (!adapter) {
      errorDetail =
        'Terminal prompt delivery adapter is not configured (requires running AntiFan main process)';
    } else {
      try {
        const delivery: DeliverTerminalPromptResult = await withPromiseTimeout(
          adapter({
            sessionId: automation.terminalTarget?.sessionId,
            projectId: automation.terminalTarget?.projectId,
            labelMatch: automation.terminalTarget?.labelMatch,
            prompt,
          }),
          automation.timeout * 1000,
          'Terminal prompt delivery',
        );
        terminalSessionId = delivery.sessionId;
        if (delivery.delivered) {
          status = 'ok';
          exitCode = 0;
          stdoutTail =
            delivery.detail ??
            `Delivered prompt to terminal${delivery.sessionId ? ` (${delivery.sessionId})` : ''}`;
        } else {
          status = 'failed';
          exitCode = 1;
          errorDetail = delivery.detail ?? 'No matching live terminal session found';
          stderrTail = errorDetail;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        status = msg.includes('timed out') ? 'timeout' : 'failed';
        exitCode = null;
        errorDetail = msg;
        stderrTail = msg;
      }
    }

    const endMs = Date.now();
    const record: AutomationRunRecord = {
      runId,
      automationId: automation.id,
      automationName: automation.name,
      trigger,
      actionKind,
      startedAt,
      endedAt: new Date(endMs).toISOString(),
      durationMs: Math.max(0, endMs - startMs),
      exitCode,
      signal: null,
      status,
      outcomeCode: status === 'ok' ? 'ok' : status === 'timeout' ? 'timeout' : 'spawn_error',
      ...(options.scheduledFor ? { scheduledFor: options.scheduledFor } : {}),
      stdoutTail,
      stderrTail,
      stdoutTruncated: false,
      stderrTruncated: false,
      precheckRan: precheckOutcome.ran,
      ...(precheckOutcome.ran
        ? {
            precheckExitCode: precheckOutcome.exitCode,
            precheckTimedOut: precheckOutcome.timedOut,
            precheckStderrTail: precheckOutcome.stderrTail,
          }
        : {}),
      ...(terminalSessionId ? { terminalSessionId } : {}),
      ...(options.retryAttempt ? { retryAttempt: options.retryAttempt } : {}),
      ...(errorDetail ? { error: errorDetail } : {}),
    };
    store.appendRun(record);
    return record;
  }

  let mainResult: CommandExecResult;
  if (actionKind === 'agent-turn') {
    const prompt = automation.prompt?.trim() ?? '';
    const config = automation.agentTurn;
    if (!prompt || !config) {
      mainResult = {
        exitCode: null,
        signal: null,
        timedOut: false,
        stdoutTail: '',
        stderrTail: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        error: !prompt
          ? 'Automation prompt is empty for actionKind "agent-turn"'
          : 'Automation agentTurn config is missing for actionKind "agent-turn"',
      };
    } else if (options.agentTurnExecutor) {
      const resolvedModel = resolveEffectiveAgentTurnModel(config).model;
      const sanitizedExtra =
        config.cli === 'agy' ? stripAgyModelOverrideArgs(config.extraArgs) : config.extraArgs;
      const effectiveConfig: AgentTurnConfig = {
        cli: config.cli,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(sanitizedExtra && sanitizedExtra.length > 0 ? { extraArgs: [...sanitizedExtra] } : {}),
      };
      try {
        mainResult = await options.agentTurnExecutor({
          automation,
          config: effectiveConfig,
          prompt,
          cwd: automation.cwd,
          timeoutMs: automation.timeout * 1000,
          maxTailBytes,
          env: options.env,
        });
      } catch (err) {
        mainResult = {
          exitCode: null,
          signal: null,
          timedOut: false,
          stdoutTail: '',
          stderrTail: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    } else {
      const invocation = buildAgentTurnInvocation(config, prompt);
      mainResult = await executeArgvCommand(invocation.command, invocation.args, {
        cwd: automation.cwd,
        timeoutMs: automation.timeout * 1000,
        maxTailBytes,
        env: options.env,
      });
    }
  } else {
    mainResult = await executeShellCommand(automation.command, {
      cwd: automation.cwd,
      timeoutMs: automation.timeout * 1000,
      maxTailBytes,
      env: options.env,
    });
  }

  const endMs = Date.now();
  const outcome = classifyCommandOutcome({
    exitCode: mainResult.exitCode,
    signal: mainResult.signal,
    timedOut: mainResult.timedOut,
    error: mainResult.error,
    stdoutTail: mainResult.stdoutTail,
    stderrTail: mainResult.stderrTail,
    actionKind,
    timeoutSec: automation.timeout,
  });
  const status: AutomationRunStatus = outcome.status;
  const errorDetail = outcome.reason;

  const record: AutomationRunRecord = {
    runId,
    automationId: automation.id,
    automationName: automation.name,
    trigger,
    ...(automation.actionKind ? { actionKind } : {}),
    startedAt,
    endedAt: new Date(endMs).toISOString(),
    durationMs: Math.max(0, endMs - startMs),
    exitCode: mainResult.exitCode,
    signal: mainResult.signal,
    status,
    outcomeCode: outcome.outcomeCode,
    ...(options.scheduledFor ? { scheduledFor: options.scheduledFor } : {}),
    stdoutTail: mainResult.stdoutTail,
    stderrTail: mainResult.stderrTail,
    stdoutTruncated: mainResult.stdoutTruncated,
    stderrTruncated: mainResult.stderrTruncated,
    precheckRan: precheckOutcome.ran,
    ...(precheckOutcome.ran
      ? {
          precheckExitCode: precheckOutcome.exitCode,
          precheckTimedOut: precheckOutcome.timedOut,
          precheckStderrTail: precheckOutcome.stderrTail,
        }
      : {}),
    ...(options.retryAttempt ? { retryAttempt: options.retryAttempt } : {}),
    ...(errorDetail ? { error: errorDetail } : {}),
  };

  store.appendRun(record);
  return record;
}
