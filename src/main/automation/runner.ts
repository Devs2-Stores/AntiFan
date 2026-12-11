/**
 * Local Automation Runner — command executor, precheck gate, timeout & tail capture.
 *
 * Semantics:
 * - Precheck: optional shell command with default 60s timeout. Must exit 0 for the main
 *   command to run. Non-zero exit, error, or timeout records `status: 'skipped_precheck'`
 *   and does not run the main command.
 * - Run-now (`trigger: 'manual'`): skips precheck by default unless `skipPrecheck: false`.
 * - Scheduled (`trigger: 'scheduled'`): runs precheck by default unless `skipPrecheck: true`.
 * - Output capture: retains only the last `maxTailBytes` (default 16 KB) of stdout and stderr
 *   so noisy jobs cannot exhaust memory or bloat JSONL history.
 * - Timeout: terminates the entire child process tree (`taskkill /T /F` on Windows,
 *   process group `SIGKILL` on POSIX) and records `status: 'timeout'`.
 */

import * as cp from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { AutomationStore } from './store';
import {
  probeMachinePressure,
  type MachinePressureProbeOptions,
  type MachinePressureVerdict,
} from '../spawn/machine-pressure-probe';
import { getSharedSpawnQueue, type ISpawnQueue } from '../spawn/spawn-queue';
import {
  DEFAULT_OUTPUT_TAIL_BYTES,
  DEFAULT_PRECHECK_TIMEOUT_SEC,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationTrigger,
} from './types';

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

export function executeShellCommand(command: string, options: CommandExecOptions): Promise<CommandExecResult> {
  const maxTailBytes = options.maxTailBytes ?? DEFAULT_OUTPUT_TAIL_BYTES;
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));

  if (options.cwd) {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(options.cwd);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isDirectory()) {
      return Promise.resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        stdoutTail: '',
        stderrTail: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        error: `Working directory does not exist: ${options.cwd}`,
      });
    }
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
      child = cp.spawn(command, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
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

  const trigger: AutomationTrigger = options.trigger ?? 'manual';
  const skipPrecheck = options.skipPrecheck ?? (trigger === 'manual');
  const maxTailBytes = options.maxTailBytes ?? DEFAULT_OUTPUT_TAIL_BYTES;

  const runId = crypto.randomUUID();
  const startMs = Date.now();
  const startedAt = new Date(startMs).toISOString();

  if (options.skipSpawnGate !== true) {
    const queue = options.spawnQueue ?? getSharedSpawnQueue();
    const probeFn = options.probePressure ?? probeMachinePressure;
    const probe = await probeFn({
      workerKind: 'automation',
      inFlightReservedMb: queue.getInFlightReservedMb(),
    });
    if (!probe.ok) {
      const endMs = Date.now();
      if (options.queueOnPressure !== false) {
        const enq = queue.enqueue({
          source: 'automation',
          kind: 'automation',
          dedupeKey: `automation:${automation.id}`,
          label: automation.name,
          reasons: probe.reasons,
          probe,
          payload: {
            automationId: automation.id,
            trigger,
            skipPrecheck,
            maxTailBytes,
          },
        });
        const queuedRecord: AutomationRunRecord = {
          runId,
          automationId: automation.id,
          automationName: automation.name,
          trigger,
          startedAt,
          endedAt: new Date(endMs).toISOString(),
          durationMs: Math.max(0, endMs - startMs),
          exitCode: null,
          signal: null,
          status: 'queued',
          stdoutTail: '',
          stderrTail: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          precheckRan: false,
          ticketId: enq.ticketId,
          queuePosition: enq.position,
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
        precheckRan: false,
        error: `Blocked by host pressure (pass queueOnPressure:true to enqueue): ${probe.reasons.join('; ')}`,
      };
      store.appendRun(blockedRecord);
      return blockedRecord;
    }
    queue.recordImmediateSpawn('automation', probe.estimatedMb, `auto-${runId}`);
  }

  let precheckRan = false;
  let precheckExitCode: number | null | undefined;
  let precheckTimedOut: boolean | undefined;
  let precheckStderrTail: string | undefined;

  if (!skipPrecheck && automation.precheck) {
    precheckRan = true;
    const precheckTimeoutMs = (automation.precheckTimeout ?? DEFAULT_PRECHECK_TIMEOUT_SEC) * 1000;
    const precheckResult = await executeShellCommand(automation.precheck, {
      cwd: automation.cwd,
      timeoutMs: precheckTimeoutMs,
      maxTailBytes,
      env: options.env,
    });

    precheckExitCode = precheckResult.exitCode;
    precheckTimedOut = precheckResult.timedOut;
    precheckStderrTail = precheckResult.stderrTail;

    if (precheckResult.timedOut || precheckResult.error || precheckResult.exitCode !== 0) {
      const endMs = Date.now();
      const errorDetail = precheckResult.timedOut
        ? `Precheck timed out after ${automation.precheckTimeout ?? DEFAULT_PRECHECK_TIMEOUT_SEC}s`
        : precheckResult.error;
      const record: AutomationRunRecord = {
        runId,
        automationId: automation.id,
        automationName: automation.name,
        trigger,
        startedAt,
        endedAt: new Date(endMs).toISOString(),
        durationMs: Math.max(0, endMs - startMs),
        exitCode: precheckResult.exitCode,
        signal: precheckResult.signal,
        status: 'skipped_precheck',
        stdoutTail: precheckResult.stdoutTail,
        stderrTail: precheckResult.stderrTail,
        stdoutTruncated: precheckResult.stdoutTruncated,
        stderrTruncated: precheckResult.stderrTruncated,
        precheckRan: true,
        precheckExitCode,
        precheckTimedOut,
        precheckStderrTail,
        ...(errorDetail ? { error: errorDetail } : {}),
      };
      store.appendRun(record);
      return record;
    }
  }

  const mainResult = await executeShellCommand(automation.command, {
    cwd: automation.cwd,
    timeoutMs: automation.timeout * 1000,
    maxTailBytes,
    env: options.env,
  });

  const endMs = Date.now();
  let status: AutomationRunStatus;
  if (mainResult.timedOut) {
    status = 'timeout';
  } else if (!mainResult.error && mainResult.exitCode === 0) {
    status = 'ok';
  } else {
    status = 'failed';
  }

  const errorDetail = mainResult.timedOut
    ? `Command timed out after ${automation.timeout}s`
    : mainResult.error;

  const record: AutomationRunRecord = {
    runId,
    automationId: automation.id,
    automationName: automation.name,
    trigger,
    startedAt,
    endedAt: new Date(endMs).toISOString(),
    durationMs: Math.max(0, endMs - startMs),
    exitCode: mainResult.exitCode,
    signal: mainResult.signal,
    status,
    stdoutTail: mainResult.stdoutTail,
    stderrTail: mainResult.stderrTail,
    stdoutTruncated: mainResult.stdoutTruncated,
    stderrTruncated: mainResult.stderrTruncated,
    precheckRan,
    ...(precheckRan ? { precheckExitCode, precheckTimedOut, precheckStderrTail } : {}),
    ...(errorDetail ? { error: errorDetail } : {}),
  };

  store.appendRun(record);
  return record;
}
