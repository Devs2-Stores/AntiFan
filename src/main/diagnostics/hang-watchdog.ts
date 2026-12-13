/**
 * Main-process hang watchdog: detects stalls of the AntiFan main event loop and records what
 * the process looked like at the moment it was observed.
 *
 * Deliberately small: it records the stall length plus cheap process counters rather than
 * native stacks, which is enough to tell "main was blocked" apart from "the machine was paging".
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export const DEFAULT_WATCHDOG_INTERVAL_MS = 1_000;
export const DEFAULT_STALL_THRESHOLD_MS = 3_000;
export const DEFAULT_RESUME_GRACE_MS = 5_000;
export const DEFAULT_SLEEP_GAP_MULTIPLIER = 3;

export interface SystemSleepGap {
  startedAt: number;
  detectedAt: number;
  gapMs: number;
  reason: 'suspended' | 'resume-grace' | 'post-sleep-gap';
}

export interface HangSample {
  rssMb: number;
  heapUsedMb: number;
  activeResources: number;
  activeResourceKinds: Record<string, number>;
  rendererProcesses: number;
  agentProcessCount: number;
}

export interface HangIncident {
  startedAt: number;
  detectedAt: number;
  /** Total gap between two ticks. */
  gapMs: number;
  /** Gap minus the scheduled interval: time the loop was actually blocked. */
  stalledMs: number;
  thresholdMs: number;
  sample: HangSample | null;
}

/**
 * Turns tick timestamps into stall incidents while separating system sleep/suspend gaps
 * from genuine main-thread hangs. `note()` is called once per scheduled tick; a real stall
 * above the threshold is reported once, and the next tick measures from the incident.
 */
export class StallDetector {
  private readonly thresholdMs: number;
  private readonly resumeGraceMs: number;
  private readonly sleepGapMultiplier: number;
  private readonly now: () => number;
  private lastTickAt: number;
  private suspended = false;
  private resumeGraceUntil = -Infinity;
  private awaitFirstPostSleepTick = false;
  private lastSleepGap: SystemSleepGap | null = null;

  constructor(options: {
    thresholdMs?: number;
    resumeGraceMs?: number;
    sleepGapMultiplier?: number;
    now?: () => number;
    startAt?: number;
  } = {}) {
    this.thresholdMs = options.thresholdMs ?? DEFAULT_STALL_THRESHOLD_MS;
    this.resumeGraceMs = Math.max(0, options.resumeGraceMs ?? DEFAULT_RESUME_GRACE_MS);
    this.sleepGapMultiplier = Math.max(1, options.sleepGapMultiplier ?? DEFAULT_SLEEP_GAP_MULTIPLIER);
    this.now = options.now ?? Date.now;
    this.lastTickAt = options.startAt ?? this.now();
  }

  notifySystemSuspend(atMs: number = this.now()): void {
    this.suspended = true;
    this.awaitFirstPostSleepTick = true;
    this.lastTickAt = atMs;
  }

  notifySystemResume(atMs: number = this.now()): void {
    this.suspended = false;
    this.lastTickAt = atMs;
    this.resumeGraceUntil = atMs + this.resumeGraceMs;
    this.awaitFirstPostSleepTick = true;
  }

  isSystemSuspended(): boolean {
    return this.suspended;
  }

  isInResumeGrace(atMs: number = this.now()): boolean {
    return atMs <= this.resumeGraceUntil;
  }

  getLastSleepGap(): SystemSleepGap | null {
    return this.lastSleepGap;
  }

  /** `intervalMs` is the scheduled delay of the timer that just fired. */
  note(intervalMs: number, atMs: number = this.now()): HangIncident | null {
    const startedAt = this.lastTickAt;
    const gapMs = atMs - startedAt;
    this.lastTickAt = atMs;
    if (gapMs < 0) return null;

    const sleepGapFloor = intervalMs * this.sleepGapMultiplier;

    if (this.suspended) {
      if (gapMs > sleepGapFloor) {
        this.lastSleepGap = { startedAt, detectedAt: atMs, gapMs, reason: 'suspended' };
        // The event loop resumed after a large suspend gap before `powerMonitor`'s
        // `resume` event arrived (or if `resume` was dropped): exit suspended state
        // and open the post-resume grace window so real hangs later are still caught.
        this.suspended = false;
        this.awaitFirstPostSleepTick = false;
        this.resumeGraceUntil = Math.max(this.resumeGraceUntil, atMs + this.resumeGraceMs);
      }
      return null;
    }

    if (atMs <= this.resumeGraceUntil) {
      if (gapMs > sleepGapFloor) {
        this.lastSleepGap = { startedAt, detectedAt: atMs, gapMs, reason: 'resume-grace' };
      } else {
        this.awaitFirstPostSleepTick = false;
      }
      return null;
    }

    if (this.awaitFirstPostSleepTick) {
      this.awaitFirstPostSleepTick = false;
      if (gapMs > sleepGapFloor) {
        this.lastSleepGap = { startedAt, detectedAt: atMs, gapMs, reason: 'post-sleep-gap' };
        return null;
      }
    }

    const stalledMs = gapMs - intervalMs;
    if (stalledMs < this.thresholdMs) return null;
    return {
      startedAt,
      detectedAt: atMs,
      gapMs,
      stalledMs,
      thresholdMs: this.thresholdMs,
      sample: null,
    };
  }

  /** Test seam: the next `note()` measures from this moment. */
  reset(atMs: number = this.now()): void {
    this.lastTickAt = atMs;
    this.suspended = false;
    this.resumeGraceUntil = -Infinity;
    this.awaitFirstPostSleepTick = false;
  }
}

export interface HangWatchdogOptions {
  intervalMs?: number;
  thresholdMs?: number;
  resumeGraceMs?: number;
  sleepGapMultiplier?: number;
  onIncident: (incident: HangIncident) => void;
  /** Optional observer notified whenever a sleep/suspend gap is suppressed instead of logged as a hang. */
  onSleepGap?: (gap: SystemSleepGap) => void;
  /** Reads the process counters at detection time; failures must not break the timer. */
  sample?: () => HangSample | null;
  now?: () => number;
  /** Stop after this many incidents so a permanently blocked loop cannot spam the disk. */
  maxIncidents?: number;
  setIntervalFn?: (callback: () => void, ms: number) => NodeJS.Timeout;
  clearIntervalFn?: (handle: NodeJS.Timeout) => void;
}

export class HangWatchdog {
  private readonly options: HangWatchdogOptions;
  private readonly intervalMs: number;
  private readonly detector: StallDetector;
  private handle: NodeJS.Timeout | null = null;
  private incidentCount = 0;
  private sleepGapCount = 0;

  constructor(options: HangWatchdogOptions) {
    this.options = options;
    this.intervalMs = options.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.detector = new StallDetector({
      thresholdMs: options.thresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
      ...(options.resumeGraceMs === undefined ? {} : { resumeGraceMs: options.resumeGraceMs }),
      ...(options.sleepGapMultiplier === undefined ? {} : { sleepGapMultiplier: options.sleepGapMultiplier }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  }

  start(): void {
    if (this.handle) return;
    const schedule = this.options.setIntervalFn ?? setInterval;
    this.handle = schedule(() => this.tick(), this.intervalMs);
    this.handle.unref?.();
  }

  stop(): void {
    if (!this.handle) return;
    (this.options.clearIntervalFn ?? clearInterval)(this.handle);
    this.handle = null;
  }

  notifySystemSuspend(atMs?: number): void {
    this.detector.notifySystemSuspend(atMs);
  }

  notifySystemResume(atMs?: number): void {
    this.detector.notifySystemResume(atMs);
  }

  get incidents(): number {
    return this.incidentCount;
  }

  get sleepGaps(): number {
    return this.sleepGapCount;
  }

  private tick(): void {
    const at = this.options.now?.() ?? Date.now();
    const prevGap = this.detector.getLastSleepGap();
    const incident = this.detector.note(this.intervalMs, at);
    const nextGap = this.detector.getLastSleepGap();
    if (nextGap && nextGap !== prevGap) {
      this.sleepGapCount += 1;
      try {
        this.options.onSleepGap?.(nextGap);
      } catch {}
    }
    if (!incident) return;
    this.incidentCount += 1;
    let sample: HangSample | null = null;
    try {
      sample = this.options.sample?.() ?? null;
    } catch {
      sample = null;
    }
    this.options.onIncident({ ...incident, sample });
    // The cap counts recorded incidents: stop once the last allowed one is written.
    if (this.options.maxIncidents !== undefined && this.incidentCount >= this.options.maxIncidents) {
      this.stop();
    }
  }
}

/** `hangs-YYYYMMDD.jsonl` beside the perf ledger, so diagnostics live in one directory. */
export function hangIncidentFilePath(dir: string, tsMs: number): string {
  const date = new Date(tsMs);
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  return path.join(dir, `hangs-${stamp}.jsonl`);
}

/** Appends one incident. Never throws: a diagnostics write must not take the app down. */
export function appendHangIncident(dir: string, incident: HangIncident): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(hangIncidentFilePath(dir, incident.detectedAt), `${JSON.stringify(incident)}\n`);
    return true;
  } catch {
    return false;
  }
}
