/**
 * AntiFan Browser Desktop — Minute Performance Ledger
 *
 * Why this file exists
 * --------------------
 * `perf.hotProcess` only fires when a process crosses a high CPU threshold (50% / 40% GPU) and
 * shares the size-rotated 2 MB `main.log`, so sustained saturation or freezes wipe out earlier
 * evidence and leave baseline periods unobserved. This ledger records one JSONL snapshot per
 * minute into `<runtime>/perf/perf-YYYYMMDD.jsonl` with daily retention (14 days) and no
 * size-based rotation so freeze windows can be reconstructed in full.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StorageLocations } from '../config/storage-locations';

export const PERF_LEDGER_RETENTION_DAYS = 14;
export const PERF_LEDGER_DIR_NAME = 'perf';

const MAX_BEAT_LAG_SAMPLES = 1024;
const MS_PER_DAY = 86_400_000;
const PERF_FILE_PATTERN = /^perf-(\d{4})(\d{2})(\d{2})\.jsonl$/;

export interface CpuTimeSample {
  times: {
    user: number;
    nice: number;
    sys: number;
    idle: number;
    irq: number;
  };
}

export interface CpuTotals {
  idle: number;
  total: number;
  cores: number;
}

export interface ProcessMetricLike {
  pid: number;
  type: string;
  cpu?: { percentCPUUsage?: number };
  memory?: { privateBytes?: number; workingSetSize?: number };
}

export interface ChromeRendererPids {
  standalonePids: ReadonlySet<number>;
  toolbarPids: ReadonlySet<number>;
}

export interface RendererAndGpuPerf {
  gpuCpuPct: number | null;
  gpuPrivateMB: number | null;
  standaloneCpuPct: number | null;
  toolbarCpuPct: number | null;
  chromeSharedProcess: boolean;
}

export interface HotProcessSummary {
  pid: number;
  type: string;
  cpuPct: number;
  privateMB: number;
  role: string;
}

export interface PerfLedgerRecord {
  iso: string;
  ts: number;
  pid: number;
  machineCpuPct: number | null;
  cpuCores: number;
  freeRamMB: number;
  totalRamMB: number;
  terminalSessions: number | null;
  terminalSessionsTotal: number | null;
  leaderWorkers: number | null;
  activeRuns: number | null;
  webContentsCount: number | null;
  tabCount: number | null;
  gpuCpuPct: number | null;
  gpuPrivateMB: number | null;
  standaloneCpuPct: number | null;
  toolbarCpuPct: number | null;
  chromeSharedProcess: boolean;
  beatLagP95Ms: number | null;
  beatLagMaxMs: number | null;
  beatLagSamples: number;
  hot?: HotProcessSummary[];
}

export interface PerfLedgerOptions {
  dir?: string;
  retentionDays?: number;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Resolves `<data-root>/runtime/perf`, honoring `ANTIFAN_RUNTIME_DIR` like `main-lifecycle-log.ts`. */
export function getPerfLedgerDir(customRuntimeDir?: string): string {
  const runtimeDir = customRuntimeDir || process.env.ANTIFAN_RUNTIME_DIR || StorageLocations.getRuntimeDir();
  return path.join(runtimeDir, PERF_LEDGER_DIR_NAME);
}

/** Local calendar `YYYYMMDD` stamp for daily perf ledger files. */
export function formatPerfDateStamp(tsMs: number): string {
  const d = new Date(Number.isFinite(tsMs) ? tsMs : Date.now());
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
}

export function perfLedgerFilePath(dir: string, tsMs: number): string {
  return path.join(dir, `perf-${formatPerfDateStamp(tsMs)}.jsonl`);
}

/** Parses `perf-YYYYMMDD.jsonl` and rejects impossible calendar dates such as `20260230`. */
export function parsePerfLedgerDateStamp(fileName: string): { year: number; month: number; day: number } | null {
  const match = PERF_FILE_PATTERN.exec(fileName);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year
    || probe.getUTCMonth() !== month - 1
    || probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/**
 * Deletes `perf-YYYYMMDD.jsonl` files whose calendar date is at least `retentionDays` old
 * relative to `nowMs`'s local date. Unrelated files, directories, and future-dated files are left alone.
 */
export async function pruneOldPerfLedgerFiles(
  dir: string,
  nowMs: number = Date.now(),
  retentionDays: number = PERF_LEDGER_RETENTION_DAYS,
): Promise<string[]> {
  const keepDays = Number.isFinite(retentionDays) ? Math.max(1, Math.floor(retentionDays)) : PERF_LEDGER_RETENTION_DAYS;
  const removed: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return removed;
  }
  const now = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const parsed = parsePerfLedgerDateStamp(entry.name);
    if (!parsed) continue;
    const fileUtc = Date.UTC(parsed.year, parsed.month - 1, parsed.day);
    const ageDays = Math.floor((todayUtc - fileUtc) / MS_PER_DAY);
    if (ageDays < keepDays) continue;
    const fullPath = path.join(dir, entry.name);
    try {
      await fs.promises.unlink(fullPath);
      removed.push(fullPath);
    } catch {
      // Retention housekeeping must never fail the caller.
    }
  }
  return removed;
}

/** Sums CPU ticks across all cores from `os.cpus()` with zero subprocess overhead. */
export function readCpuTotals(cpus: readonly CpuTimeSample[] = os.cpus()): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total, cores: Math.max(1, cpus.length) };
}

/** Computes whole-machine busy CPU percentage between two `readCpuTotals` snapshots. */
export function computeMachineCpuPct(prev: CpuTotals | null, curr: CpuTotals): number | null {
  if (!prev) return null;
  const deltaTotal = curr.total - prev.total;
  const deltaIdle = curr.idle - prev.idle;
  if (!(deltaTotal > 0)) return null;
  const busy = Math.max(0, Math.min(deltaTotal, deltaTotal - deltaIdle));
  return round1((busy / deltaTotal) * 100);
}

/** Nearest-rank quantile over finite numbers; null when empty. */
export function computePercentile(values: readonly number[], quantile: number): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const q = Math.min(1, Math.max(0, quantile));
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx] ?? null;
}

/** Bounded sliding accumulator for main-thread heartbeat overshoot within one 1-minute sample window. */
export class BeatLagWindow {
  private samples: number[] = [];

  public record(lagMs: number): void {
    if (!Number.isFinite(lagMs)) return;
    const clamped = Math.max(0, Math.round(lagMs));
    if (this.samples.length >= MAX_BEAT_LAG_SAMPLES) {
      this.samples.shift();
    }
    this.samples.push(clamped);
  }

  public drain(): { p95Ms: number | null; maxMs: number | null; count: number } {
    if (this.samples.length === 0) {
      return { p95Ms: null, maxMs: null, count: 0 };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    this.samples = [];
    return {
      p95Ms: computePercentile(sorted, 0.95),
      maxMs: sorted[sorted.length - 1] ?? null,
      count: sorted.length,
    };
  }
}

/**
 * Classifies `file://` chrome page URLs into `standalone` or `toolbar`.
 * Rejects non-`file:` URLs so external pages whose path happens to end in `standalone.html`
 * or `toolbar.html` are never misattributed as AntiFan chrome renderers.
 */
export function classifyChromeRendererUrl(url: string): 'standalone' | 'toolbar' | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:') return null;
    const name = path.posix.basename(parsed.pathname).toLowerCase();
    if (name === 'standalone.html') return 'standalone';
    if (name === 'toolbar.html') return 'toolbar';
    return null;
  } catch {
    return null;
  }
}

/**
 * Extracts per-core-scaled GPU and chrome renderer metrics from Electron `app.getAppMetrics()`.
 * Note: Electron's `privateBytes` is reported in KiB (`/ 1024` yields MiB).
 */
export function extractRendererAndGpuPerf(
  metrics: readonly ProcessMetricLike[],
  cpuCores: number,
  chromePids: ChromeRendererPids,
): RendererAndGpuPerf {
  const cores = Math.max(1, cpuCores);
  const perCore = (metric: ProcessMetricLike): number => (metric.cpu?.percentCPUUsage ?? 0) * cores;

  let gpuCount = 0;
  let gpuCpuSum = 0;
  let gpuPrivateKB = 0;
  const cpuByPid = new Map<number, number>();

  for (const metric of metrics) {
    const cpu = perCore(metric);
    if (metric.type === 'GPU') {
      gpuCount += 1;
      gpuCpuSum += cpu;
      gpuPrivateKB += metric.memory?.privateBytes ?? 0;
    }
    if (Number.isFinite(metric.pid) && metric.pid > 0) {
      cpuByPid.set(metric.pid, (cpuByPid.get(metric.pid) ?? 0) + cpu);
    }
  }

  const sumPids = (pids: ReadonlySet<number>): number | null => {
    let matched = false;
    let total = 0;
    for (const pid of pids) {
      const cpu = cpuByPid.get(pid);
      if (cpu !== undefined) {
        matched = true;
        total += cpu;
      }
    }
    return matched ? round1(total) : null;
  };

  let chromeSharedProcess = false;
  for (const pid of chromePids.standalonePids) {
    if (chromePids.toolbarPids.has(pid)) {
      chromeSharedProcess = true;
      break;
    }
  }

  return {
    gpuCpuPct: gpuCount > 0 ? round1(gpuCpuSum) : null,
    gpuPrivateMB: gpuCount > 0 ? Math.round(gpuPrivateKB / 1024) : null,
    standaloneCpuPct: sumPids(chromePids.standalonePids),
    toolbarCpuPct: sumPids(chromePids.toolbarPids),
    chromeSharedProcess,
  };
}

/**
 * Serialized async JSONL writer for daily `perf-YYYYMMDD.jsonl` files without size rotation.
 * Pruning runs lazily on first write and whenever the local calendar day rolls over.
 */
export class PerfLedger {
  private readonly customDir?: string;
  private readonly retentionDays: number;
  private writeChain: Promise<void> = Promise.resolve();
  private ensuredDir: string | null = null;
  private lastPrunedDateStamp: string | null = null;

  constructor(options: PerfLedgerOptions = {}) {
    this.customDir = options.dir;
    this.retentionDays = options.retentionDays ?? PERF_LEDGER_RETENTION_DAYS;
  }

  private resolveDir(): string {
    return this.customDir ? path.resolve(this.customDir) : getPerfLedgerDir();
  }

  public append(record: PerfLedgerRecord): Promise<void> {
    this.writeChain = this.writeChain
      .then(() => this.writeAndMaybePrune(record))
      .catch(() => {
        // A diagnostic write must never break the app.
      });
    return this.writeChain;
  }

  public prune(nowMs: number = Date.now()): Promise<string[]> {
    return pruneOldPerfLedgerFiles(this.resolveDir(), nowMs, this.retentionDays);
  }

  public flush(): Promise<void> {
    return this.writeChain;
  }

  private async writeAndMaybePrune(record: PerfLedgerRecord): Promise<void> {
    const dir = this.resolveDir();
    const ts = Number.isFinite(record.ts) ? record.ts : Date.now();
    const dateStamp = formatPerfDateStamp(ts);
    const filePath = path.join(dir, `perf-${dateStamp}.jsonl`);
    const line = `${JSON.stringify(record)}\n`;

    if (this.ensuredDir !== dir) {
      await fs.promises.mkdir(dir, { recursive: true });
      this.ensuredDir = dir;
    }

    try {
      await fs.promises.appendFile(filePath, line, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        await fs.promises.mkdir(dir, { recursive: true });
        this.ensuredDir = dir;
        await fs.promises.appendFile(filePath, line, 'utf8');
      } else {
        throw err;
      }
    }

    if (this.lastPrunedDateStamp !== dateStamp) {
      this.lastPrunedDateStamp = dateStamp;
      await pruneOldPerfLedgerFiles(dir, ts, this.retentionDays);
    }
  }
}
