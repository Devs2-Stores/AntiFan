/**
 * Main-process hang watchdog: detects stalls of the AntiFan main event loop and records what
 * the process looked like at the moment it was observed.
 *
 * Ported idea from Orca's `main-thread-hang-watchdog`, deliberately smaller: Orca captures
 * native stacks; this records the stall length plus cheap process counters, which is enough
 * to tell "main was blocked" apart from "the machine was paging".
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export const DEFAULT_WATCHDOG_INTERVAL_MS = 1_000;
export const DEFAULT_STALL_THRESHOLD_MS = 3_000;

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
 * Turns tick timestamps into stall incidents. `note()` is called once per scheduled tick;
 * a gap above the threshold is reported once, and the next tick measures from the incident.
 */
export class StallDetector {
  private readonly thresholdMs: number;
  private readonly now: () => number;
  private lastTickAt: number;

  constructor(options: { thresholdMs?: number; now?: () => number; startAt?: number } = {}) {
    this.thresholdMs = options.thresholdMs ?? DEFAULT_STALL_THRESHOLD_MS;
    this.now = options.now ?? Date.now;
    this.lastTickAt = options.startAt ?? this.now();
  }

  /** `intervalMs` is the scheduled delay of the timer that just fired. */
  note(intervalMs: number, atMs: number = this.now()): HangIncident | null {
    const gapMs = atMs - this.lastTickAt;
    const startedAt = this.lastTickAt;
    this.lastTickAt = atMs;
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
  }
}

export interface HangWatchdogOptions {
  intervalMs?: number;
  thresholdMs?: number;
  onIncident: (incident: HangIncident) => void;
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

  constructor(options: HangWatchdogOptions) {
    this.options = options;
    this.intervalMs = options.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.detector = new StallDetector({
      thresholdMs: options.thresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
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

  get incidents(): number {
    return this.incidentCount;
  }

  private tick(): void {
    const at = this.options.now?.() ?? Date.now();
    const incident = this.detector.note(this.intervalMs, at);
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
