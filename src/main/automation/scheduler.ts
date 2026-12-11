/**
 * Local Automation Runner — main-process scheduler loop.
 *
 * Guarantees:
 * - Evaluates enabled automations on a fixed cadence (default: every 30 s) using `findDueAutomations`.
 * - Locks `inFlight` per `automationId` so a slow run never overlaps with the next tick or a manual run.
 * - Missed ticks (machine sleep or app shutdown): never bursts catch-up runs. Records one `missed`
 *   run entry and launches at most 1 execution for the missed window.
 * - Stops cleanly on app exit (clears interval immediately, refuses new launches, optional drain).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runAutomation, type RunAutomationOptions } from './runner';
import { findDueAutomations, getNextRunTime } from './schedule';
import { AutomationStore } from './store';
import type { AutomationDefinition, AutomationRunRecord } from './types';
import {
  probeMachinePressure,
  type MachinePressureProbeOptions,
  type MachinePressureVerdict,
} from '../spawn/machine-pressure-probe';
import { getSharedSpawnQueue, type ISpawnQueue, type SpawnTicket } from '../spawn/spawn-queue';

export const DEFAULT_SCHEDULER_TICK_MS = 30_000;
/**
 * Grace window past a single scheduled slot before a tick is classified as missed
 * (e.g. app was closed or the machine slept across the scheduled minute).
 */
export const DEFAULT_MISSED_GRACE_MS = 120_000;

export type AutomationRunnerFn = (
  store: AutomationStore,
  id: string,
  options?: RunAutomationOptions,
) => Promise<AutomationRunRecord>;

export interface AutomationSchedulerOptions {
  store: AutomationStore;
  tickIntervalMs?: number;
  missedGraceMs?: number;
  now?: () => Date;
  runner?: AutomationRunnerFn;
  /** Persist lastTickAt under `<automationsDir>/scheduler-state.json` so restarts detect missed ticks. */
  persistState?: boolean;
  /** Explicit starting cursor (overrides persisted state; useful in unit tests). */
  initialLastTickAt?: Date;
  /** Optional listener invoked after any run (including missed records) completes. */
  onRunRecorded?: (record: AutomationRunRecord) => void;
  /** Optional error logger; defaults to console.warn. */
  onError?: (message: string, err: unknown) => void;
  /** Optional durable FIFO spawn queue (defaults to shared process queue). */
  spawnQueue?: ISpawnQueue;
  /** Optional host pressure probe override (defaults to shared `probeMachinePressure`). */
  probePressure?: (opts: MachinePressureProbeOptions) => Promise<MachinePressureVerdict>;
  /** Opt-out flag for hermetic scheduler unit tests that do not test RAM gating. */
  disableSpawnGate?: boolean;
}

export interface AutomationTickSummary {
  tickAt: string;
  since: string;
  dueIds: string[];
  launchedIds: string[];
  skippedInFlightIds: string[];
  missedIds: string[];
}

interface PersistedSchedulerState {
  schemaVersion: 1;
  lastTickAt: string;
}

export class AutomationAlreadyRunningError extends Error {
  public readonly code = 'ALREADY_RUNNING';
  constructor(id: string) {
    super(`Automation "${id}" is already running`);
    this.name = 'AutomationAlreadyRunningError';
  }
}

export class AutomationScheduler {
  private readonly store: AutomationStore;
  private readonly tickIntervalMs: number;
  private readonly missedGraceMs: number;
  private readonly nowFn: () => Date;
  private readonly runnerFn: AutomationRunnerFn;
  private readonly persistState: boolean;
  private readonly statePath: string;
  private readonly onRunRecorded?: (record: AutomationRunRecord) => void;
  private readonly onError: (message: string, err: unknown) => void;
  private readonly spawnQueueOption?: ISpawnQueue;
  private readonly probePressureOption?: (opts: MachinePressureProbeOptions) => Promise<MachinePressureVerdict>;
  private readonly disableSpawnGate: boolean;
  private boundSpawnQueue: ISpawnQueue | null = null;
  private unregisterQueueExecutor: (() => void) | null = null;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private lastTickAt: Date | null = null;
  private readonly inFlight = new Map<string, Promise<AutomationRunRecord>>();

  constructor(options: AutomationSchedulerOptions) {
    this.store = options.store;
    this.tickIntervalMs = Math.max(100, Math.floor(options.tickIntervalMs ?? DEFAULT_SCHEDULER_TICK_MS));
    this.missedGraceMs = Math.max(
      this.tickIntervalMs,
      Math.floor(options.missedGraceMs ?? Math.max(DEFAULT_MISSED_GRACE_MS, this.tickIntervalMs * 2)),
    );
    this.nowFn = options.now ?? (() => new Date());
    this.runnerFn = options.runner ?? runAutomation;
    this.persistState = options.persistState ?? true;
    this.statePath = path.join(this.store.getDir(), 'scheduler-state.json');
    this.onRunRecorded = options.onRunRecorded;
    this.onError = options.onError ?? ((msg, err) => console.warn(`[automation-scheduler] ${msg}`, err));
    this.spawnQueueOption = options.spawnQueue;
    this.probePressureOption = options.probePressure;
    this.disableSpawnGate = options.disableSpawnGate === true;

    if (options.initialLastTickAt) {
      this.lastTickAt = new Date(options.initialLastTickAt.getTime());
    } else if (this.persistState) {
      this.lastTickAt = this.readPersistedLastTickAt();
    }
    if (this.spawnQueueOption && !this.disableSpawnGate) {
      this.bindSpawnQueue();
    }
  }

  private bindSpawnQueue(): ISpawnQueue {
    if (this.boundSpawnQueue) return this.boundSpawnQueue;
    const queue = this.spawnQueueOption ?? getSharedSpawnQueue(
      this.probePressureOption ? { probe: this.probePressureOption } : undefined,
    );
    this.boundSpawnQueue = queue;
    this.unregisterQueueExecutor = queue.registerExecutor('automation', async (ticket: SpawnTicket) => {
      if (this.stopped) return { requeue: true, reasons: ['automation scheduler stopped'] };
      const automationId = typeof ticket.payload?.automationId === 'string' ? ticket.payload.automationId : '';
      if (!automationId) throw new Error('queued automation ticket missing payload.automationId');
      if (this.inFlight.has(automationId)) {
        return { requeue: true, reasons: [`automation "${automationId}" is already in flight`] };
      }
      const existing = this.store.get(automationId);
      if (!existing) throw new Error(`Automation "${automationId}" no longer exists`);
      const trigger = ticket.payload?.trigger === 'manual' ? 'manual' : 'scheduled';
      const skipPrecheck = typeof ticket.payload?.skipPrecheck === 'boolean' ? ticket.payload.skipPrecheck : undefined;
      const maxTailBytes = typeof ticket.payload?.maxTailBytes === 'number' ? ticket.payload.maxTailBytes : undefined;
      const record = await this.launchRun(automationId, {
        trigger,
        ...(skipPrecheck !== undefined ? { skipPrecheck } : {}),
        ...(maxTailBytes !== undefined ? { maxTailBytes } : {}),
        skipSpawnGate: true,
      });
      return { runId: record.runId, automationId: record.automationId, status: record.status, exitCode: record.exitCode };
    });
    return queue;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public isAutomationInFlight(id: string): boolean {
    return this.inFlight.has(id);
  }

  public getInFlightIds(): ReadonlySet<string> {
    return new Set(this.inFlight.keys());
  }

  public getLastTickAt(): Date | null {
    return this.lastTickAt ? new Date(this.lastTickAt.getTime()) : null;
  }

  public start(): void {
    if (this.running) return;
    this.stopped = false;
    this.running = true;
    if (!this.disableSpawnGate) {
      this.bindSpawnQueue().recoverAndArmIfNeeded();
    }

    const currentNow = this.nowFn();
    if (!this.lastTickAt) {
      // First-ever boot: start observing from now so newly configured jobs do not fire retroactively.
      this.lastTickAt = currentNow;
      this.writePersistedLastTickAt(currentNow);
    } else if (currentNow.getTime() > this.lastTickAt.getTime()) {
      // Catch up cleanly once on startup if ticks were missed while the app was off.
      void this.tick();
    }

    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    this.stopped = true;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.unregisterQueueExecutor) {
      this.unregisterQueueExecutor();
      this.unregisterQueueExecutor = null;
      this.boundSpawnQueue = null;
    }
  }

  /**
   * Stops the interval timer immediately and waits for any currently executing runs to settle.
   */
  public async dispose(): Promise<void> {
    this.stop();
    if (this.inFlight.size === 0) return;
    await Promise.allSettled(Array.from(this.inFlight.values()));
  }

  /**
   * Executes one scheduler evaluation step. Exposed for deterministic unit tests with a fake clock.
   */
  public tick(): AutomationTickSummary {
    const now = this.nowFn();
    const since = this.lastTickAt ?? now;
    const summary: AutomationTickSummary = {
      tickAt: now.toISOString(),
      since: since.toISOString(),
      dueIds: [],
      launchedIds: [],
      skippedInFlightIds: [],
      missedIds: [],
    };

    if (this.stopped) {
      return summary;
    }

    // Clock stepped backwards or identical tick: advance cursor only if forward.
    if (now.getTime() <= since.getTime()) {
      this.lastTickAt = now;
      return summary;
    }

    this.lastTickAt = now;
    this.writePersistedLastTickAt(now);

    let automations: AutomationDefinition[];
    try {
      automations = this.store.list();
    } catch (err) {
      this.onError('Failed to read automations during tick', err);
      return summary;
    }

    const due = findDueAutomations(automations, since, now);
    for (const item of due) {
      summary.dueIds.push(item.id);

      if (this.inFlight.has(item.id)) {
        summary.skippedInFlightIds.push(item.id);
        continue;
      }

      const missInfo = this.detectMissedWindow(item, since, now);
      if (missInfo.missed) {
        summary.missedIds.push(item.id);
        this.recordMissedRun(item, missInfo.firstDueAt, missInfo.multipleMissed, now);
      }

      // Launch at most 1 execution even when multiple ticks were missed (no burst catch-up).
      this.launchRun(item.id, { trigger: 'scheduled' });
      summary.launchedIds.push(item.id);
    }

    return summary;
  }

  /**
   * Triggers a manual run for `id`, guarded by the same per-automation `inFlight` lock.
   */
  public runNow(id: string, options: Omit<RunAutomationOptions, 'trigger'> = {}): Promise<AutomationRunRecord> {
    const trimmed = id.trim();
    if (this.inFlight.has(trimmed)) {
      return Promise.reject(new AutomationAlreadyRunningError(trimmed));
    }
    const existing = this.store.get(trimmed);
    if (!existing) {
      return Promise.reject(new Error(`Automation "${trimmed}" not found`));
    }
    return this.launchRun(trimmed, { ...options, trigger: 'manual' });
  }

  private detectMissedWindow(
    item: AutomationDefinition,
    since: Date,
    now: Date,
  ): { missed: boolean; firstDueAt: Date | null; multipleMissed: boolean } {
    try {
      const firstDue = getNextRunTime(item.schedule, since);
      if (!firstDue || firstDue.getTime() > now.getTime()) {
        return { missed: false, firstDueAt: null, multipleMissed: false };
      }
      const secondDue = getNextRunTime(item.schedule, firstDue);
      const multipleMissed = Boolean(secondDue && secondDue.getTime() <= now.getTime());
      const lagMs = now.getTime() - firstDue.getTime();
      const staleSingleMiss = lagMs > this.missedGraceMs;
      return {
        missed: multipleMissed || staleSingleMiss,
        firstDueAt: firstDue,
        multipleMissed,
      };
    } catch {
      return { missed: false, firstDueAt: null, multipleMissed: false };
    }
  }

  private recordMissedRun(
    item: AutomationDefinition,
    firstDueAt: Date | null,
    multipleMissed: boolean,
    now: Date,
  ): AutomationRunRecord {
    const isoNow = now.toISOString();
    const detail = multipleMissed
      ? `Missed multiple scheduled ticks since ${firstDueAt ? firstDueAt.toISOString() : isoNow}; running at most once instead of bursting.`
      : `Missed scheduled tick at ${firstDueAt ? firstDueAt.toISOString() : isoNow} (detected at ${isoNow}); running once.`;
    const record: AutomationRunRecord = {
      runId: crypto.randomUUID(),
      automationId: item.id,
      automationName: item.name,
      trigger: 'scheduled',
      startedAt: isoNow,
      endedAt: isoNow,
      durationMs: 0,
      exitCode: null,
      signal: null,
      status: 'missed',
      stdoutTail: '',
      stderrTail: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      precheckRan: false,
      error: detail,
    };
    try {
      this.store.appendRun(record);
      this.onRunRecorded?.(record);
    } catch (err) {
      this.onError(`Failed to append missed run for "${item.id}"`, err);
    }
    return record;
  }

  private launchRun(id: string, options: RunAutomationOptions): Promise<AutomationRunRecord> {
    const runPromise = Promise.resolve()
      .then(async () => {
        if (!this.disableSpawnGate && options.skipSpawnGate !== true) {
          const queue = this.bindSpawnQueue();
          const probeFn = options.probePressure ?? this.probePressureOption ?? probeMachinePressure;
          const probe = await probeFn({
            workerKind: 'automation',
            inFlightReservedMb: queue.getInFlightReservedMb(),
          });
          if (!probe.ok) {
            const automation = this.store.get(id);
            const trigger = options.trigger ?? 'scheduled';
            const nowIso = this.nowFn().toISOString();
            const enq = queue.enqueue({
              source: 'automation',
              kind: 'automation',
              dedupeKey: `automation:${id}`,
              label: automation?.name ?? id,
              reasons: probe.reasons,
              probe,
              payload: {
                automationId: id,
                trigger,
                ...(options.skipPrecheck !== undefined ? { skipPrecheck: options.skipPrecheck } : {}),
                ...(options.maxTailBytes !== undefined ? { maxTailBytes: options.maxTailBytes } : {}),
              },
            });
            const queuedRecord: AutomationRunRecord = {
              runId: crypto.randomUUID(),
              automationId: id,
              automationName: automation?.name ?? id,
              trigger,
              startedAt: nowIso,
              endedAt: nowIso,
              durationMs: 0,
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
            this.store.appendRun(queuedRecord);
            return queuedRecord;
          }
          queue.recordImmediateSpawn('automation', probe.estimatedMb, `auto-${id}-${Date.now().toString(36)}`);
        }
        return await this.runnerFn(this.store, id, { ...options, skipSpawnGate: true });
      })
      .then((record) => {
        this.onRunRecorded?.(record);
        return record;
      })
      .catch((err) => {
        this.onError(`Run failed for automation "${id}"`, err);
        throw err;
      })
      .finally(() => {
        if (this.inFlight.get(id) === runPromise) {
          this.inFlight.delete(id);
        }
      });

    this.inFlight.set(id, runPromise);
    // Prevent unhandled rejection for fire-and-forget scheduled ticks; callers of runNow still observe rejection.
    if (options.trigger === 'scheduled') {
      runPromise.catch(() => undefined);
    }
    return runPromise;
  }

  private readPersistedLastTickAt(): Date | null {
    try {
      if (!fs.existsSync(this.statePath)) return null;
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedSchedulerState>;
      if (typeof parsed.lastTickAt !== 'string') return null;
      const dt = new Date(parsed.lastTickAt);
      return Number.isNaN(dt.getTime()) ? null : dt;
    } catch {
      return null;
    }
  }

  private writePersistedLastTickAt(date: Date): void {
    if (!this.persistState) return;
    const tmp = `${this.statePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const payload: PersistedSchedulerState = {
        schemaVersion: 1,
        lastTickAt: date.toISOString(),
      };
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, this.statePath);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Best-effort cleanup
      }
      // Best-effort persistence; never crash the scheduler loop
    }
  }
}

export function automationSchedulerDisableReason(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (argv.includes('--no-automation')) return 'argv:--no-automation';
  if (argv.includes('--benchmark')) return 'argv:--benchmark';
  if (env.ANTIFAN_NO_AUTOMATION === '1') return 'env:ANTIFAN_NO_AUTOMATION=1';
  if (env.ANTIFAN_DISABLE_AUTOMATION === '1') return 'env:ANTIFAN_DISABLE_AUTOMATION=1';
  if (env.ANTIFAN_BENCHMARK === '1') return 'env:ANTIFAN_BENCHMARK=1';
  return null;
}

export function shouldDisableAutomationScheduler(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return automationSchedulerDisableReason(argv, env) !== null;
}
