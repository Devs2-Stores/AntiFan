/**
 * Typed TypeScript facade over the shared `scripts/lib/machine-pressure-probe.cjs` module.
 * Ensures Electron main, MCP capabilities, Automation runner, and `scripts/leader/*.mjs`
 * all share ONE implementation of the pressure probe and the hard 2048 MB RAM reserve floor.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export type SpawnWorkerKind = 'agy' | 'omp' | 'headless' | 'subagent' | 'automation' | 'shell' | (string & {});

export interface CommitInfo {
  source: string;
  chargeBytes?: number | null;
  limitBytes?: number | null;
  maxLimitBytes?: number | null;
  availBytes?: number | null;
  headroomBytes?: number | null;
  floorBytes?: number | null;
  alarmed?: boolean;
  chargeMb?: number | null;
  limitMb?: number | null;
  maxLimitMb?: number | null;
  availMb?: number | null;
  headroomMb?: number | null;
  floorMb?: number | null;
  memoryLoadPct?: number;
  at?: number;
}

export interface SpawnGateConfig {
  hardFloorMb: number;
  reserveMb: number;
  reserveBytes: number;
  reserveSource: string;
  reserveClamped: boolean;
  requestedReserveMb?: number;
  workerKind: string;
  estimatedMb: number;
  estimatedBytes: number;
  estimateSource: string;
  requiredFreeMb: number;
  requiredFreeBytes: number;
  minFreeMb: number;
  minFreeBytes: number;
  minFreeSource: string;
  maxCpuPct: number;
  maxCpuSource: string;
  maxLagMs: number;
  maxLagSource: string;
  minCommitFreeMb: number;
  minCommitSource: string;
  sampleMs: number;
}

export interface MachinePressureReading {
  freeBytes: number | null;
  totalBytes: number | null;
  freeMb: number | null;
  totalMb: number | null;
  cpuPct: number | null;
  cpuCores?: number | null;
  cpuSampleMs?: number;
  lagMs: number | null;
  commit: CommitInfo | null;
  commitFreeMb: number | null;
  liveWorkers: number;
  sampledAt: number;
  durationMs: number;
}

export interface MachinePressureVerdict {
  ok: boolean;
  freeMb: number | null;
  effectiveFreeMb: number | null;
  projectedFreeMb: number | null;
  reserveMb: number;
  commitFreeMb: number | null;
  cpuPct: number | null;
  lagMs: number | null;
  liveWorkers: number;
  reasons: string[];
  ramLow: boolean;
  commitLow: boolean;
  cpuHigh: boolean;
  lagHigh: boolean;
  workerKind: string;
  estimatedMb: number;
  requiredFreeMb: number;
  inFlightReservedMb: number;
  totalMb: number | null;
  freeBytes: number | null;
  totalBytes: number | null;
  commit: CommitInfo | null;
  thresholds: SpawnGateConfig;
  sampledAt: number;
  durationMs: number;
}

export interface MachinePressureProbeOptions {
  workerKind?: SpawnWorkerKind;
  estimatedMb?: number;
  reserveMb?: number;
  maxCpuPct?: number;
  maxLagMs?: number;
  minCommitFreeMb?: number;
  sampleMs?: number;
  skipCpu?: boolean;
  skipLag?: boolean;
  alwaysSampleCpu?: boolean;
  allowBelowFloorForTest?: boolean;
  inFlightReservedMb?: number;
  ignoreCommitAlarm?: boolean;
  /** Short-TTL reading cache window in ms (default 500 ms). Set 0 or `noCache: true` to bypass. */
  cacheTtlMs?: number;
  /** Force a fresh host measurement, bypassing short-TTL cache and in-flight coalescing. */
  noCache?: boolean;
  dataRoot?: string;
  configDir?: string;
  runsDir?: string;
  commitFile?: string | null;
  env?: NodeJS.ProcessEnv;
  freemem?: () => number;
  totalmem?: () => number;
  cpus?: () => unknown[];
  sleep?: (ms: number) => Promise<void>;
  measureLag?: () => Promise<number> | number;
  readCommit?: () => Promise<CommitInfo | null> | CommitInfo | null;
  countLiveWorkers?: () => Promise<number> | number;
  now?: () => number;
  measure?: (opts: MachinePressureProbeOptions) => Promise<Partial<MachinePressureReading>> | Partial<MachinePressureReading>;
  testOverride?: Partial<MachinePressureReading> | ((opts: MachinePressureProbeOptions) => Promise<Partial<MachinePressureReading>> | Partial<MachinePressureReading>);
  config?: SpawnGateConfig;
}

function resolveScriptsLib(fileName: string): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'scripts', 'lib', fileName);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', '..', 'scripts', 'lib', fileName);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const raw = require(resolveScriptsLib('machine-pressure-probe.cjs')) as {
  MIB: number;
  GIB: number;
  HARD_RESERVE_FLOOR_MB: number;
  DEFAULT_RESERVE_MB: number;
  DEFAULT_MAX_CPU_PCT: number;
  DEFAULT_MAX_LAG_MS: number;
  DEFAULT_MIN_COMMIT_FREE_MB: number;
  DEFAULT_SAMPLE_MS: number;
  DEFAULT_WORKER_ESTIMATES_MB: Readonly<Record<string, number>>;
  KNOWN_WORKER_KINDS: readonly string[];
  setMachinePressureProbeOverride: (
    override: Partial<MachinePressureReading> | ((opts: MachinePressureProbeOptions) => Promise<Partial<MachinePressureReading>> | Partial<MachinePressureReading>) | null,
  ) => void;
  getMachinePressureProbeOverride: () => unknown;
  readSpawnGateConfig: (options?: MachinePressureProbeOptions) => SpawnGateConfig;
  measureMachinePressure: (options?: MachinePressureProbeOptions) => Promise<MachinePressureReading>;
  evaluateMachinePressure: (
    reading: Partial<MachinePressureReading>,
    config: SpawnGateConfig,
    opts?: { inFlightReservedMb?: number; ignoreCommitAlarm?: boolean },
  ) => MachinePressureVerdict;
  probeMachinePressure: (options?: MachinePressureProbeOptions) => Promise<MachinePressureVerdict>;
};

export const MIB = raw.MIB;
export const GIB = raw.GIB;
export const HARD_RESERVE_FLOOR_MB = raw.HARD_RESERVE_FLOOR_MB;
export const DEFAULT_RESERVE_MB = raw.DEFAULT_RESERVE_MB;
export const DEFAULT_MAX_CPU_PCT = raw.DEFAULT_MAX_CPU_PCT;
export const DEFAULT_MAX_LAG_MS = raw.DEFAULT_MAX_LAG_MS;
export const DEFAULT_MIN_COMMIT_FREE_MB = raw.DEFAULT_MIN_COMMIT_FREE_MB;
export const DEFAULT_SAMPLE_MS = raw.DEFAULT_SAMPLE_MS;
export const DEFAULT_WORKER_ESTIMATES_MB = raw.DEFAULT_WORKER_ESTIMATES_MB;
export const KNOWN_WORKER_KINDS = raw.KNOWN_WORKER_KINDS;

/** Short TTL so burst callers (fan-out spawn gates, automation ticks, MCP checks) share one ~100 ms sample. */
export const DEFAULT_PRESSURE_CACHE_TTL_MS = 500;
const MAX_CACHE_KEYS = 16;

interface CachedReadingEntry {
  reading: MachinePressureReading;
  expiresAt: number;
}

const readingCache = new Map<string, CachedReadingEntry>();
const inFlightMeasurements = new Map<string, Promise<MachinePressureReading>>();

/** Clear cached pressure readings (called automatically when test overrides change). */
export function clearMachinePressureProbeCache(): void {
  readingCache.clear();
  inFlightMeasurements.clear();
}

function canUsePressureCache(options?: MachinePressureProbeOptions): boolean {
  if (!options) {
    if (raw.getMachinePressureProbeOverride() !== null) return false;
    const envOverride = process.env.ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE;
    return !(typeof envOverride === 'string' && envOverride.trim().length > 0);
  }
  if (options.noCache === true) return false;
  if (options.cacheTtlMs !== undefined && (!Number.isFinite(options.cacheTtlMs) || options.cacheTtlMs <= 0)) {
    return false;
  }
  if (
    options.measure !== undefined ||
    options.testOverride !== undefined ||
    options.freemem !== undefined ||
    options.totalmem !== undefined ||
    options.cpus !== undefined ||
    options.sleep !== undefined ||
    options.measureLag !== undefined ||
    options.readCommit !== undefined ||
    options.countLiveWorkers !== undefined ||
    options.now !== undefined
  ) {
    return false;
  }
  if (raw.getMachinePressureProbeOverride() !== null) return false;
  const env = options.env ?? process.env;
  const envOverride = env?.ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE;
  if (typeof envOverride === 'string' && envOverride.trim().length > 0) return false;
  return true;
}

function buildMeasurementCacheKey(options?: MachinePressureProbeOptions): string {
  const sampleMs = options?.sampleMs ?? DEFAULT_SAMPLE_MS;
  const skipCpu = options?.skipCpu === true ? 1 : 0;
  const skipLag = options?.skipLag === true ? 1 : 0;
  const env = options?.env ?? process.env;
  const dataRoot = options?.dataRoot ?? env?.ANTIFAN_DATA_ROOT ?? '';
  const runsDir = options?.runsDir ?? env?.LEADER_RUNS_DIR ?? '';
  const commitFile = options?.commitFile ?? '';
  return `${sampleMs}|${skipCpu}|${skipLag}|${dataRoot}|${runsDir}|${commitFile}`;
}

export function setMachinePressureProbeOverride(
  override:
    | Partial<MachinePressureReading>
    | ((opts: MachinePressureProbeOptions) => Promise<Partial<MachinePressureReading>> | Partial<MachinePressureReading>)
    | null,
): void {
  clearMachinePressureProbeCache();
  raw.setMachinePressureProbeOverride(override);
}

export const getMachinePressureProbeOverride = raw.getMachinePressureProbeOverride;
export const readSpawnGateConfig = raw.readSpawnGateConfig;
export const evaluateMachinePressure = raw.evaluateMachinePressure;

export async function measureMachinePressure(options?: MachinePressureProbeOptions): Promise<MachinePressureReading> {
  if (!canUsePressureCache(options)) {
    return raw.measureMachinePressure(options);
  }

  const ttlMs = options?.cacheTtlMs ?? DEFAULT_PRESSURE_CACHE_TTL_MS;
  const key = buildMeasurementCacheKey(options);
  const now = Date.now();
  const cached = readingCache.get(key);
  if (cached && now < cached.expiresAt) {
    return { ...cached.reading, durationMs: 0 };
  }

  const pending = inFlightMeasurements.get(key);
  if (pending) {
    const shared = await pending;
    return { ...shared, durationMs: 0 };
  }

  const promise = raw.measureMachinePressure(options).then((reading) => {
    if (readingCache.size >= MAX_CACHE_KEYS) {
      readingCache.clear();
    }
    readingCache.set(key, { reading, expiresAt: Date.now() + ttlMs });
    return reading;
  });
  inFlightMeasurements.set(key, promise);
  try {
    return await promise;
  } finally {
    if (inFlightMeasurements.get(key) === promise) {
      inFlightMeasurements.delete(key);
    }
  }
}

export async function probeMachinePressure(options?: MachinePressureProbeOptions): Promise<MachinePressureVerdict> {
  const config = options?.config ?? raw.readSpawnGateConfig(options);
  const skipCpu =
    options?.skipCpu === true
      ? true
      : options?.alwaysSampleCpu
        ? false
        : options?.measure === undefined && options?.cpus === undefined && config.maxCpuPct >= 100;
  const reading = await measureMachinePressure({
    ...options,
    sampleMs: options?.sampleMs ?? config.sampleMs,
    skipCpu,
  });
  return raw.evaluateMachinePressure(reading, config, {
    inFlightReservedMb: options?.inFlightReservedMb ?? 0,
    ignoreCommitAlarm: options?.ignoreCommitAlarm === true,
  });
}
