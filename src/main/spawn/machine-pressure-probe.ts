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
    opts?: { inFlightReservedMb?: number },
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

export const setMachinePressureProbeOverride = raw.setMachinePressureProbeOverride;
export const getMachinePressureProbeOverride = raw.getMachinePressureProbeOverride;
export const readSpawnGateConfig = raw.readSpawnGateConfig;
export const measureMachinePressure = raw.measureMachinePressure;
export const evaluateMachinePressure = raw.evaluateMachinePressure;
export const probeMachinePressure = raw.probeMachinePressure;
