/**
 * Local Automation Runner — main-process scheduler loop.
 *
 * Guarantees:
 * - Smart wake timer: schedules `setTimeout` precisely for the earliest upcoming run, retry,
 *   or `notAfter` deadline (bounded by an idle cap to catch external CLI edits and clock jumps)
 *   and avoids redundant disk writes while idle.
 * - One-shot (`once@`) bells & `notAfter` deadlines: auto-disable after succeeding or expiring.
 * - Lightweight retry/backoff (`retryPolicy`): matches transient failure patterns (QUOTA, 429,
 *   RATE_LIMIT, RAM_GATE, PRECONDITION_WAIT, TIMEOUT) and arms a single persisted `nextRetryAt`
 *   within `deadlineIso`/`notAfter` without polling.
 * - Locks `inFlight` per `automationId` so a slow run never overlaps with the next tick or manual run.
 * - Missed ticks (machine sleep or app shutdown): never bursts catch-up runs. Records one `missed`
 *   run entry and launches at most 1 execution for the missed window.
 * - Stops cleanly on app exit (clears timer immediately, refuses new launches, optional drain).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  resolveAutomationWorkerKind,
  runAutomation,
  type AgentTurnExecutorFn,
  type RunAutomationOptions,
} from './runner';
import {
  findDueAutomations,
  findDueWindow,
  getEffectiveNextRunTime,
  isOnceSchedule,
  parseTimestampInput,
  resolveEffectiveNotAfterMs,
} from './schedule';
import { AutomationStore } from './store';
import {
  DEFAULT_RETRY_DELAY_MINUTES,
  DEFAULT_RETRY_ON_PATTERNS,
  type AutomationDefinition,
  type AutomationRunRecord,
  type DeliverTerminalPromptFn,
} from './types';
import {
  probeMachinePressure,
  type MachinePressureProbeOptions,
  type MachinePressureVerdict,
} from '../spawn/machine-pressure-probe';
import { getSharedSpawnQueue, type ISpawnQueue, type SpawnTicket } from '../spawn/spawn-queue';

export const DEFAULT_SCHEDULER_TICK_MS = 30_000;
/** Max sleep between idle wake checks (detects out-of-process CLI edits or OS sleep/wake). */
const DEFAULT_MAX_IDLE_WAKE_MS = 60_000;
/** Min elapsed time before persisting an idle scheduler-state tick to disk (reduces SSD churn). */
const IDLE_STATE_PERSIST_MIN_MS = 300_000;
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

export interface AutomationRuntimeAdapters {
  deliverTerminalPrompt?: DeliverTerminalPromptFn;
  agentTurnExecutor?: AgentTurnExecutorFn;
}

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
  /** Optional listener invoked after any run (including missed/expired records) completes. */
  onRunRecorded?: (record: AutomationRunRecord) => void;
  /** Optional error logger; defaults to console.warn. */
  onError?: (message: string, err: unknown) => void;
  /** Optional durable FIFO spawn queue (defaults to shared process queue). */
  spawnQueue?: ISpawnQueue;
  /** Optional host pressure probe override (defaults to shared `probeMachinePressure`). */
  probePressure?: (opts: MachinePressureProbeOptions) => Promise<MachinePressureVerdict>;
  /** Opt-out flag for hermetic scheduler unit tests that do not test RAM gating. */
  disableSpawnGate?: boolean;
  /** Adapter injected from Electron main process for `'terminal-prompt'` actions (0 MB RAM). */
  deliverTerminalPrompt?: DeliverTerminalPromptFn;
  /** Optional executor override for `'agent-turn'` actions. */
  agentTurnExecutor?: AgentTurnExecutorFn;
}

export interface AutomationTickSummary {
  tickAt: string;
  since: string;
  dueIds: string[];
  launchedIds: string[];
  skippedInFlightIds: string[];
  missedIds: string[];
  expiredIds?: string[];
  retryLaunchedIds?: string[];
}

export type RetryEvaluationResult =
  | {
      shouldRetry: true;
      nextRetryAt: Date;
      nextRetryCount: number;
      delayMinutes: number;
      matchedPattern: string;
    }
  | {
      shouldRetry: false;
      reason: string;
    };

/**
 * Pure helper evaluating whether a completed automation run should arm a single retry
 * under `def.retryPolicy`, respecting `maxRetries`, `backoffMinutes`/`delayMinutes`,
 * `retryOnPatterns`, and upper bounds (`retryPolicy.deadlineIso` & `def.notAfter`).
 */
export function evaluateRetryDecision(
  def: Pick<AutomationDefinition, 'retryPolicy' | 'retryCount' | 'notAfter'>,
  record: Pick<AutomationRunRecord, 'status' | 'error' | 'stderrTail' | 'stdoutTail' | 'precheckStderrTail'>,
  now: Date = new Date(),
): RetryEvaluationResult {
  if (record.status === 'ok') {
    return { shouldRetry: false, reason: 'succeeded' };
  }
  if (record.status === 'queued' || record.status === 'missed') {
    return { shouldRetry: false, reason: 'non_retryable_status' };
  }
  const policy = def.retryPolicy;
  if (!policy || policy.maxRetries <= 0) {
    return { shouldRetry: false, reason: 'no_retry_policy' };
  }

  const currentRetries = Math.max(0, Math.floor(def.retryCount ?? 0));
  if (currentRetries >= policy.maxRetries) {
    return { shouldRetry: false, reason: 'max_retries_exhausted' };
  }

  const patterns =
    policy.retryOnPatterns && policy.retryOnPatterns.length > 0
      ? policy.retryOnPatterns
      : DEFAULT_RETRY_ON_PATTERNS;

  const haystack = [
    record.status === 'timeout' ? 'TIMEOUT' : '',
    record.error ?? '',
    record.stderrTail ?? '',
    record.stdoutTail ?? '',
    record.precheckStderrTail ?? '',
  ]
    .join('\n')
    .toUpperCase();

  let matchedPattern: string | null = null;
  for (const pat of patterns) {
    const cleaned = pat.trim();
    if (!cleaned) continue;
    if (cleaned === '*' && (record.status === 'failed' || record.status === 'timeout')) {
      matchedPattern = '*';
      break;
    }
    if (haystack.includes(cleaned.toUpperCase())) {
      matchedPattern = cleaned;
      break;
    }
  }

  if (!matchedPattern) {
    return { shouldRetry: false, reason: 'pattern_mismatch' };
  }

  const backoff = policy.backoffMinutes;
  const delayMinutes =
    backoff && backoff.length > 0
      ? (backoff[Math.min(currentRetries, backoff.length - 1)] as number)
      : (policy.delayMinutes ?? DEFAULT_RETRY_DELAY_MINUTES);

  const nextRetryAt = new Date(now.getTime() + Math.round(delayMinutes * 60_000));

  let capMs: number | null = null;
  if (policy.deadlineIso) {
    try {
      capMs = parseTimestampInput(policy.deadlineIso, 'deadlineIso').getTime();
    } catch {
      capMs = null;
    }
  }
  if (def.notAfter) {
    try {
      const notAfterMs = parseTimestampInput(def.notAfter, 'notAfter').getTime();
      capMs = capMs === null ? notAfterMs : Math.min(capMs, notAfterMs);
    } catch {
      // Ignore malformed notAfter
    }
  }

  if (capMs !== null && nextRetryAt.getTime() > capMs) {
    return { shouldRetry: false, reason: 'past_deadline' };
  }

  return {
    shouldRetry: true,
    nextRetryAt,
    nextRetryCount: currentRetries + 1,
    delayMinutes,
    matchedPattern,
  };
}

function parseTimestampMsSafe(raw: string | undefined): number | null {
  if (!raw) return null;
  try {
    return parseTimestampInput(raw).getTime();
  } catch {
    return null;
  }
}

interface PersistedSchedulerState {
  schemaVersion: 1;
  lastTickAt: string;
  lastTriggeredSlots?: Record<string, string>;
}

const MAX_PERSISTED_SLOT_ENTRIES = 200;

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
  private deliverTerminalPrompt?: DeliverTerminalPromptFn;
  private agentTurnExecutor?: AgentTurnExecutorFn;
  private boundSpawnQueue: ISpawnQueue | null = null;
  private unregisterQueueExecutor: (() => void) | null = null;

  private timer: NodeJS.Timeout | null = null;
  private nextWakeAtMs: number | null = null;
  private lastPersistedStateMs = 0;
  private running = false;
  private stopped = false;
  private lastTickAt: Date | null = null;
  private readonly lastTriggeredSlots = new Map<string, string>();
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
    this.deliverTerminalPrompt = options.deliverTerminalPrompt;
    this.agentTurnExecutor = options.agentTurnExecutor;

    if (this.persistState) {
      this.readPersistedSchedulerState(!options.initialLastTickAt);
    }
    if (options.initialLastTickAt) {
      this.lastTickAt = new Date(options.initialLastTickAt.getTime());
    }
    if (this.spawnQueueOption && !this.disableSpawnGate) {
      this.bindSpawnQueue();
    }
  }

  public setRuntimeAdapters(adapters: AutomationRuntimeAdapters): void {
    if (adapters.deliverTerminalPrompt !== undefined) {
      this.deliverTerminalPrompt = adapters.deliverTerminalPrompt;
    }
    if (adapters.agentTurnExecutor !== undefined) {
      this.agentTurnExecutor = adapters.agentTurnExecutor;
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
      if (trigger === 'scheduled') {
        if (!existing.enabled) {
          return { automationId, skipped: true, reason: 'disabled' };
        }
        const now = this.nowFn();
        const naInfo = resolveEffectiveNotAfterMs(existing, this.missedGraceMs);
        if (naInfo.isImpossibleWindow || (naInfo.effectiveNotAfterMs !== null && now.getTime() > naInfo.effectiveNotAfterMs)) {
          try {
            this.store.update(existing.id, { enabled: false, nextRetryAt: null }, now);
          } catch (err) {
            this.onError(`Failed to auto-disable expired queued automation "${existing.id}"`, err);
          }
          this.recordExpiredRun(existing, now, naInfo.isImpossibleWindow);
          return { automationId, skipped: true, reason: 'expired' };
        }
      }
      const skipPrecheck = typeof ticket.payload?.skipPrecheck === 'boolean' ? ticket.payload.skipPrecheck : undefined;
      const maxTailBytes = typeof ticket.payload?.maxTailBytes === 'number' ? ticket.payload.maxTailBytes : undefined;
      const retryAttempt = typeof ticket.payload?.retryAttempt === 'number' ? ticket.payload.retryAttempt : undefined;
      const scheduledFor = typeof ticket.payload?.scheduledFor === 'string' ? ticket.payload.scheduledFor : undefined;
      const record = await this.launchRun(automationId, {
        trigger,
        ...(skipPrecheck !== undefined ? { skipPrecheck } : {}),
        ...(maxTailBytes !== undefined ? { maxTailBytes } : {}),
        ...(retryAttempt !== undefined ? { retryAttempt } : {}),
        ...(scheduledFor !== undefined ? { scheduledFor } : {}),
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

  public getNextWakeAt(): Date | null {
    return this.nextWakeAtMs !== null ? new Date(this.nextWakeAtMs) : null;
  }

  /**
   * Computes the optimal delay before the next wake evaluation based on enabled definitions.
   */
  public computeNextWakeDelayMs(now: Date = this.nowFn()): number {
    const maxIdleCap = Math.max(this.tickIntervalMs, DEFAULT_MAX_IDLE_WAKE_MS);
    let automations: AutomationDefinition[];
    try {
      automations = this.store.list();
    } catch {
      return this.tickIntervalMs;
    }

    const nowMs = now.getTime();
    let earliestMs: number | null = null;

    for (const item of automations) {
      if (!item.enabled) continue;
      const next = getEffectiveNextRunTime(item, now, this.missedGraceMs);
      if (next) {
        const nextMs = next.getTime();
        if (earliestMs === null || nextMs < earliestMs) {
          earliestMs = nextMs;
        }
      }
      const naInfo = resolveEffectiveNotAfterMs(item, this.missedGraceMs);
      const effectiveNaMs = naInfo.effectiveNotAfterMs;
      if (effectiveNaMs !== null && effectiveNaMs >= nowMs) {
        if (earliestMs === null || effectiveNaMs < earliestMs) {
          earliestMs = effectiveNaMs;
        }
      }
    }

    if (earliestMs === null) {
      return maxIdleCap;
    }
    const delta = Math.max(250, earliestMs - nowMs + 50);
    return Math.min(delta, maxIdleCap);
  }

  /**
   * Call after creating/updating/enabling/removing automations so the smart wake timer
   * re-arms immediately for newly added near-term bells or retries.
   */
  public notifyStoreChanged(): void {
    if (!this.running || this.stopped) return;
    this.scheduleNextWake();
  }

  private scheduleNextWake(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.nextWakeAtMs = null;
    }
    if (!this.running || this.stopped) return;

    const now = this.nowFn();
    const delayMs = this.computeNextWakeDelayMs(now);
    this.nextWakeAtMs = now.getTime() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextWakeAtMs = null;
      if (!this.running || this.stopped) return;
      this.tickInternal({ isBackgroundTimer: true });
      this.scheduleNextWake();
    }, delayMs);
    this.timer.unref?.();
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
      this.tickInternal({ isBackgroundTimer: false });
    }

    this.scheduleNextWake();
  }

  public stop(): void {
    this.stopped = true;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.nextWakeAtMs = null;
    }
    if (this.unregisterQueueExecutor) {
      this.unregisterQueueExecutor();
      this.unregisterQueueExecutor = null;
      this.boundSpawnQueue = null;
    }
  }

  /**
   * Stops the wake timer immediately and waits for any currently executing runs to settle.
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
    return this.tickInternal({ isBackgroundTimer: false });
  }

  private tickInternal(opts: { isBackgroundTimer: boolean }): AutomationTickSummary {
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

    let automations: AutomationDefinition[];
    try {
      automations = this.store.list();
    } catch (err) {
      this.onError('Failed to read automations during tick', err);
      if (!opts.isBackgroundTimer) {
        this.writePersistedLastTickAt(now);
      }
      return summary;
    }

    const nowMs = now.getTime();
    const handledIds = new Set<string>();
    const expiredIds: string[] = [];
    const retryLaunchedIds: string[] = [];

    // Pass 1: Expire automations past their effective `notAfter` deadline (--by) or with impossible windows, and auto-disable them.
    for (const item of automations) {
      if (!item.enabled || !item.notAfter) continue;
      const naInfo = resolveEffectiveNotAfterMs(item, this.missedGraceMs);
      const expired =
        naInfo.isImpossibleWindow ||
        (naInfo.effectiveNotAfterMs !== null && nowMs > naInfo.effectiveNotAfterMs);
      if (expired) {
        handledIds.add(item.id);
        expiredIds.push(item.id);
        try {
          this.store.update(item.id, { enabled: false, nextRetryAt: null }, now);
        } catch (err) {
          this.onError(`Failed to auto-disable expired automation "${item.id}"`, err);
        }
        this.recordExpiredRun(item, now, naInfo.isImpossibleWindow);
      }
    }

    // Pass 2: Launch due one-shot retries (`nextRetryAt <= now`) without polling; drop stale retries past grace/deadline.
    for (const item of automations) {
      if (!item.enabled || handledIds.has(item.id) || !item.nextRetryAt) continue;
      const retryMs = parseTimestampMsSafe(item.nextRetryAt);
      if (retryMs === null || retryMs > nowMs) continue;

      const deadlineMs = parseTimestampMsSafe(item.retryPolicy?.deadlineIso);
      const retryLagMs = nowMs - retryMs;
      if ((deadlineMs !== null && nowMs > deadlineMs) || retryLagMs > this.missedGraceMs) {
        handledIds.add(item.id);
        try {
          this.store.update(item.id, { nextRetryAt: null }, now);
        } catch (err) {
          this.onError(`Failed to clear stale/expired nextRetryAt for "${item.id}"`, err);
        }
        if (retryLagMs > this.missedGraceMs) {
          summary.missedIds.push(item.id);
          this.recordMissedRun(item, new Date(retryMs), false, now, {
            executed: false,
            scheduledFor: new Date(retryMs).toISOString(),
          });
        }
        continue;
      }

      handledIds.add(item.id);
      summary.dueIds.push(item.id);

      if (this.inFlight.has(item.id)) {
        summary.skippedInFlightIds.push(item.id);
        continue;
      }

      try {
        this.store.update(item.id, { nextRetryAt: null }, now);
      } catch (err) {
        this.onError(`Failed to consume nextRetryAt for "${item.id}"`, err);
      }
      this.launchRun(item.id, {
        trigger: 'scheduled',
        retryAttempt: Math.max(1, item.retryCount ?? 1),
        scheduledFor: new Date(retryMs).toISOString(),
      });
      summary.launchedIds.push(item.id);
      retryLaunchedIds.push(item.id);
    }

    // Pass 3: Regular scheduled & one-shot `once@` evaluations.
    const due = findDueAutomations(automations, since, now, { legacyOnceEqualGraceMs: this.missedGraceMs });
    for (const item of due) {
      if (handledIds.has(item.id)) continue;

      const itemSince = this.resolveItemSince(item, since, now);
      let dueWindow;
      try {
        dueWindow = findDueWindow(item.schedule, itemSince, now, this.missedGraceMs, item.timezone);
      } catch {
        continue;
      }
      if (!dueWindow) continue;

      const slotIso = dueWindow.latestDueAt.toISOString();
      const latestLagMs = nowMs - dueWindow.latestDueAt.getTime();

      // Never silently run missed slots past grace window (for both one-shot and recurring jobs).
      if (latestLagMs > this.missedGraceMs) {
        summary.dueIds.push(item.id);
        if (!this.hasSlotAlreadyTriggered(item.id, slotIso)) {
          summary.missedIds.push(item.id);
          this.lastTriggeredSlots.set(item.id, slotIso);
          this.recordMissedRun(item, dueWindow.firstDueAt, dueWindow.multipleMissed, now, {
            executed: false,
            scheduledFor: slotIso,
          });
          if (isOnceSchedule(item.schedule)) {
            try {
              this.store.update(item.id, { enabled: false, nextRetryAt: null }, now);
            } catch (err) {
              this.onError(`Failed to auto-disable missed one-shot automation "${item.id}"`, err);
            }
          }
        }
        continue;
      }

      // Deduplicate: never double-run the exact same scheduled slot.
      if (this.hasSlotAlreadyTriggered(item.id, slotIso)) {
        continue;
      }

      summary.dueIds.push(item.id);

      if (this.inFlight.has(item.id)) {
        summary.skippedInFlightIds.push(item.id);
        continue;
      }

      if (dueWindow.multipleMissed) {
        summary.missedIds.push(item.id);
        this.recordMissedRun(item, dueWindow.firstDueAt, true, now, {
          executed: true,
          scheduledFor: slotIso,
        });
      }

      // Mark slot triggered before launching to prevent duplicate execution across crashes/re-ticks.
      this.lastTriggeredSlots.set(item.id, slotIso);
      this.launchRun(item.id, { trigger: 'scheduled', scheduledFor: slotIso });
      summary.launchedIds.push(item.id);
    }

    if (expiredIds.length > 0) summary.expiredIds = expiredIds;
    if (retryLaunchedIds.length > 0) summary.retryLaunchedIds = retryLaunchedIds;

    const hadActivity =
      summary.launchedIds.length > 0 ||
      summary.missedIds.length > 0 ||
      expiredIds.length > 0;

    if (!opts.isBackgroundTimer || hadActivity) {
      this.writePersistedLastTickAt(now);
    } else if (nowMs - this.lastPersistedStateMs >= IDLE_STATE_PERSIST_MIN_MS) {
      void this.writePersistedLastTickAtAsync(now);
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

  private resolveItemSince(item: AutomationDefinition, since: Date, now: Date): Date {
    const activationMs = parseTimestampMsSafe(item.enabledAt ?? item.createdAt);
    if (activationMs !== null && activationMs > since.getTime() && activationMs <= now.getTime()) {
      return new Date(activationMs);
    }
    return since;
  }

  private hasSlotAlreadyTriggered(automationId: string, slotIso: string): boolean {
    if (this.lastTriggeredSlots.get(automationId) === slotIso) {
      return true;
    }
    try {
      const recent = this.store.listRuns({ automationId, limit: 5 });
      for (const run of recent) {
        if (run.trigger === 'scheduled' && run.scheduledFor === slotIso && run.status !== 'queued') {
          this.lastTriggeredSlots.set(automationId, slotIso);
          return true;
        }
      }
    } catch {
      // Ignore history read errors during deduplication probe
    }
    return false;
  }

  private recordMissedRun(
    item: AutomationDefinition,
    firstDueAt: Date | null,
    multipleMissed: boolean,
    now: Date,
    opts: { executed: boolean; scheduledFor?: string } = { executed: false },
  ): AutomationRunRecord {
    const isoNow = now.toISOString();
    const detail = opts.executed
      ? `Missed earlier scheduled ticks since ${firstDueAt ? firstDueAt.toISOString() : isoNow}; running only the current on-time slot instead of bursting.`
      : multipleMissed
        ? `Missed multiple scheduled ticks since ${firstDueAt ? firstDueAt.toISOString() : isoNow} (past grace window at ${isoNow}); not executed.`
        : `Missed scheduled tick at ${firstDueAt ? firstDueAt.toISOString() : isoNow} (past grace window at ${isoNow}); not executed.`;
    const record: AutomationRunRecord = {
      runId: crypto.randomUUID(),
      automationId: item.id,
      automationName: item.name,
      trigger: 'scheduled',
      ...(item.actionKind ? { actionKind: item.actionKind } : {}),
      startedAt: isoNow,
      endedAt: isoNow,
      durationMs: 0,
      exitCode: null,
      signal: null,
      status: 'missed',
      outcomeCode: 'missed',
      ...(opts.scheduledFor ? { scheduledFor: opts.scheduledFor } : {}),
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

  private recordExpiredRun(
    item: AutomationDefinition,
    now: Date,
    isImpossibleWindow = false,
  ): AutomationRunRecord {
    const isoNow = now.toISOString();
    const record: AutomationRunRecord = {
      runId: crypto.randomUUID(),
      automationId: item.id,
      automationName: item.name,
      trigger: 'scheduled',
      ...(item.actionKind ? { actionKind: item.actionKind } : {}),
      startedAt: isoNow,
      endedAt: isoNow,
      durationMs: 0,
      exitCode: null,
      signal: null,
      status: 'missed',
      outcomeCode: 'expired',
      stdoutTail: '',
      stderrTail: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      precheckRan: false,
      error: isImpossibleWindow
        ? `Invalid schedule window: notAfter (${item.notAfter}) precedes fire time; auto-disabled.`
        : `Expired past notAfter (${item.notAfter}); auto-disabled.`,
    };
    try {
      this.store.appendRun(record);
      this.onRunRecorded?.(record);
    } catch (err) {
      this.onError(`Failed to append expired run for "${item.id}"`, err);
    }
    return record;
  }

  private applyPostRunLifecycle(id: string, record: AutomationRunRecord): void {
    let def: AutomationDefinition | null;
    try {
      def = this.store.get(id);
    } catch (err) {
      this.onError(`Failed to reload automation "${id}" after run`, err);
      return;
    }
    if (!def) return;

    const now = this.nowFn();

    if (record.status === 'ok') {
      const shouldDisable =
        def.autoDisableOnSuccess === true ||
        (def.autoDisableOnSuccess !== false && isOnceSchedule(def.schedule));
      const needsUpdate =
        (shouldDisable && def.enabled) ||
        (def.retryCount !== undefined && def.retryCount > 0) ||
        def.nextRetryAt !== undefined;
      if (needsUpdate) {
        try {
          this.store.update(
            id,
            {
              ...(shouldDisable ? { enabled: false } : {}),
              retryCount: null,
              nextRetryAt: null,
            },
            now,
          );
        } catch (err) {
          this.onError(`Failed to update post-success state for "${id}"`, err);
        }
      }
      return;
    }

    if (record.status === 'failed' || record.status === 'timeout' || record.status === 'skipped_precheck') {
      const decision = evaluateRetryDecision(def, record, now);
      if (decision.shouldRetry) {
        const nextIso = decision.nextRetryAt.toISOString();
        record.nextRetryAt = nextIso;
        try {
          this.store.update(
            id,
            {
              nextRetryAt: nextIso,
              retryCount: decision.nextRetryCount,
            },
            now,
          );
        } catch (err) {
          this.onError(`Failed to persist nextRetryAt for "${id}"`, err);
        }
      } else if (def.nextRetryAt !== undefined) {
        try {
          this.store.update(id, { nextRetryAt: null }, now);
        } catch (err) {
          this.onError(`Failed to clear nextRetryAt for "${id}"`, err);
        }
      }
    }
  }

  private launchRun(id: string, options: RunAutomationOptions): Promise<AutomationRunRecord> {
    const runPromise = Promise.resolve()
      .then(async () => {
        const automation = this.store.get(id);
        const actionKind = automation?.actionKind ?? 'shell';
        const workerKind = automation ? resolveAutomationWorkerKind(automation) : 'automation';
        const trigger = options.trigger ?? 'scheduled';
        const skipPrecheck = options.skipPrecheck ?? (trigger === 'manual');
        const deferGateToRunner =
          actionKind === 'agent-turn' && !skipPrecheck && Boolean(automation?.precheck);

        const runnerOpts: RunAutomationOptions = {
          ...options,
          deliverTerminalPrompt: options.deliverTerminalPrompt ?? this.deliverTerminalPrompt,
          agentTurnExecutor: options.agentTurnExecutor ?? this.agentTurnExecutor,
        };

        if (workerKind === null) {
          // terminal-prompt delivers to an existing PTY (0 MB additional RAM): bypass SpawnQueue.
          return await this.runnerFn(this.store, id, { ...runnerOpts, skipSpawnGate: true });
        }

        if (deferGateToRunner && !this.disableSpawnGate && options.skipSpawnGate !== true) {
          // Zero-credit precheck for agent-turn runs inside runnerFn BEFORE SpawnQueue probing.
          return await this.runnerFn(this.store, id, {
            ...runnerOpts,
            spawnQueue: options.spawnQueue ?? this.bindSpawnQueue(),
            probePressure: options.probePressure ?? this.probePressureOption,
            skipSpawnGate: false,
          });
        }

        if (!this.disableSpawnGate && options.skipSpawnGate !== true) {
          const queue = this.bindSpawnQueue();
          const probeFn = options.probePressure ?? this.probePressureOption ?? probeMachinePressure;
          const probe = await probeFn({
            workerKind,
            inFlightReservedMb: queue.getInFlightReservedMb(),
          });
          if (!probe.ok) {
            const nowIso = this.nowFn().toISOString();
            const enq = queue.enqueue({
              source: 'automation',
              kind: workerKind,
              dedupeKey: `automation:${id}`,
              label: automation?.name ?? id,
              reasons: probe.reasons,
              probe,
              payload: {
                automationId: id,
                trigger,
                ...(options.skipPrecheck !== undefined ? { skipPrecheck: options.skipPrecheck } : {}),
                ...(options.maxTailBytes !== undefined ? { maxTailBytes: options.maxTailBytes } : {}),
                ...(options.retryAttempt !== undefined ? { retryAttempt: options.retryAttempt } : {}),
                ...(options.scheduledFor !== undefined ? { scheduledFor: options.scheduledFor } : {}),
              },
            });
            const queuedRecord: AutomationRunRecord = {
              runId: crypto.randomUUID(),
              automationId: id,
              automationName: automation?.name ?? id,
              trigger,
              ...(automation?.actionKind ? { actionKind: automation.actionKind } : {}),
              startedAt: nowIso,
              endedAt: nowIso,
              durationMs: 0,
              exitCode: null,
              signal: null,
              status: 'queued',
              outcomeCode: 'queued',
              ...(options.scheduledFor ? { scheduledFor: options.scheduledFor } : {}),
              stdoutTail: '',
              stderrTail: '',
              stdoutTruncated: false,
              stderrTruncated: false,
              precheckRan: false,
              ticketId: enq.ticketId,
              queuePosition: enq.position,
              ...(options.retryAttempt ? { retryAttempt: options.retryAttempt } : {}),
              error: `Queued (ticket ${enq.ticketId}, position ${enq.position}): ${probe.reasons.join('; ')}`,
            };
            this.store.appendRun(queuedRecord);
            return queuedRecord;
          }
          queue.recordImmediateSpawn(workerKind, probe.estimatedMb, `auto-${id}-${Date.now().toString(36)}`);
        }
        return await this.runnerFn(this.store, id, { ...runnerOpts, skipSpawnGate: true });
      })
      .then((record) => {
        this.applyPostRunLifecycle(id, record);
        this.onRunRecorded?.(record);
        if (this.running && !this.stopped) {
          this.scheduleNextWake();
        }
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

  private buildPersistedState(date: Date): PersistedSchedulerState {
    const entries = Array.from(this.lastTriggeredSlots.entries());
    const trimmed = entries.length > MAX_PERSISTED_SLOT_ENTRIES
      ? entries.slice(entries.length - MAX_PERSISTED_SLOT_ENTRIES)
      : entries;
    return {
      schemaVersion: 1,
      lastTickAt: date.toISOString(),
      ...(trimmed.length > 0 ? { lastTriggeredSlots: Object.fromEntries(trimmed) } : {}),
    };
  }

  private readPersistedSchedulerState(loadLastTickAt: boolean): void {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedSchedulerState>;
      if (parsed.lastTriggeredSlots && typeof parsed.lastTriggeredSlots === 'object') {
        for (const [k, v] of Object.entries(parsed.lastTriggeredSlots)) {
          if (typeof k === 'string' && typeof v === 'string' && k && v) {
            this.lastTriggeredSlots.set(k, v);
          }
        }
      }
      if (!loadLastTickAt || typeof parsed.lastTickAt !== 'string') return;
      const dt = new Date(parsed.lastTickAt);
      if (Number.isNaN(dt.getTime())) return;
      this.lastPersistedStateMs = dt.getTime();
      this.lastTickAt = dt;
    } catch {
      // Ignore corrupt scheduler-state.json
    }
  }

  private writePersistedLastTickAt(date: Date): void {
    if (!this.persistState) return;
    const tmp = `${this.statePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const payload = this.buildPersistedState(date);
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, this.statePath);
      this.lastPersistedStateMs = date.getTime();
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Best-effort cleanup
      }
      // Best-effort persistence; never crash the scheduler loop
    }
  }

  private async writePersistedLastTickAtAsync(date: Date): Promise<void> {
    if (!this.persistState) return;
    const tmp = `${this.statePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      await fs.promises.mkdir(path.dirname(this.statePath), { recursive: true });
      const payload = this.buildPersistedState(date);
      await fs.promises.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await fs.promises.rename(tmp, this.statePath);
      this.lastPersistedStateMs = date.getTime();
    } catch {
      try {
        await fs.promises.unlink(tmp);
      } catch {
        // Best-effort cleanup
      }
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
