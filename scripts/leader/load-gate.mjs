// load-gate.mjs - host pressure probe and admission gate for Leader worker dispatch.
// Delegates to the single shared probe (`scripts/lib/machine-pressure-probe.cjs`):
//   - Hard physical RAM reserve floor: >= 2048 MB untouched after worker estimated footprint
//     (`freeMb - estimatedMb >= reserveMb`, reserveMb >= 2048; config may only raise it).
//   - Short-window (< 300 ms) 2-sample CPU % + event-loop lag + commit headroom + live worker count.
//   - Zero child_process / PowerShell / cmd / wmic spawns.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const probe = require("../lib/machine-pressure-probe.cjs");

export const MIB = probe.MIB;
export const GIB = probe.GIB;
export const HARD_RESERVE_FLOOR_MB = probe.HARD_RESERVE_FLOOR_MB;
export const DEFAULT_MIN_FREE_MB = probe.DEFAULT_RESERVE_MB;
export const DEFAULT_RESERVE_MB = probe.DEFAULT_RESERVE_MB;
export const DEFAULT_MAX_CPU_PCT = probe.DEFAULT_MAX_CPU_PCT;
export const DEFAULT_MAX_LAG_MS = probe.DEFAULT_MAX_LAG_MS;
export const DEFAULT_MIN_COMMIT_FREE_MB = probe.DEFAULT_MIN_COMMIT_FREE_MB;
export const DEFAULT_CPU_SAMPLE_MS = probe.DEFAULT_SAMPLE_MS;
export const DEFAULT_SAMPLE_MS = probe.DEFAULT_SAMPLE_MS;
export const COMMIT_READING_MAX_AGE_MS = probe.COMMIT_READING_MAX_AGE_MS;
export const DEFAULT_WORKER_ESTIMATES_MB = probe.DEFAULT_WORKER_ESTIMATES_MB;
export const ENV_RESERVE_MB = probe.ENV_RESERVE_MB;
export const ENV_MIN_FREE_MB = probe.ENV_LEGACY_MIN_FREE_MB;
export const ENV_MAX_CPU = probe.ENV_LEGACY_MAX_CPU;
export const ENV_MAX_LAG_MS = probe.ENV_MAX_LAG_MS;
export const ENV_MIN_COMMIT_FREE_MB = probe.ENV_MIN_COMMIT_FREE_MB;

export const cpuLoadPct = probe.cpuLoadPct;
export const readCommitInfo = probe.readCommitInfo;
export const countLiveWorkers = probe.countLiveWorkers;
export const readSpawnGateConfig = probe.readSpawnGateConfig;
export const setMachinePressureProbeOverride = probe.setMachinePressureProbeOverride;

/**
 * Parse load admission thresholds from env/config.
 * Enforces the hard 2048 MB RAM reserve floor (config may only raise it, never lower below 2048,
 * unless `opts.allowBelowFloorForTest === true`).
 */
export function readLoadThresholds(env = process.env, opts = {}) {
  return probe.readSpawnGateConfig({ ...opts, env });
}

/**
 * Measure host free RAM, commit/pagefile headroom, short CPU %, event-loop lag, and live workers.
 */
export async function measureLoad(options = {}) {
  return probe.measureMachinePressure(options);
}

/**
 * Evaluate whether a host reading passes the configured RAM reserve floor, commit headroom, CPU, and lag ceilings.
 */
export function evaluateLoad(reading, thresholds, opts = {}) {
  return probe.evaluateMachinePressure(reading, thresholds, opts);
}

/**
 * Run the shared host pressure probe (or injected measure hook) and return the admission verdict.
 */
export async function checkLoadAdmission(options = {}) {
  const thresholds =
    options.thresholds ??
    readLoadThresholds(options.env ?? process.env, {
      workerKind: options.workerKind,
      estimatedMb: options.estimatedMb,
      reserveMb: options.reserveMb,
      maxCpuPct: options.maxCpuPct,
      maxLagMs: options.maxLagMs,
      minCommitFreeMb: options.minCommitFreeMb,
      dataRoot: options.dataRoot,
      configDir: options.configDir,
      allowBelowFloorForTest: options.allowBelowFloorForTest,
    });
  const verdict = await probe.probeMachinePressure({
    ...options,
    config: thresholds,
  });
  return {
    ...verdict,
    reading: {
      freeBytes: verdict.freeBytes,
      totalBytes: verdict.totalBytes,
      freeMb: verdict.freeMb,
      totalMb: verdict.totalMb,
      cpuPct: verdict.cpuPct,
      lagMs: verdict.lagMs,
      commitFreeMb: verdict.commitFreeMb,
      commit: verdict.commit,
      liveWorkers: verdict.liveWorkers,
      sampledAt: verdict.sampledAt,
      durationMs: verdict.durationMs,
    },
    thresholds,
  };
}
