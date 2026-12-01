// load-gate.mjs - host load measurement and admission gate for Leader worker dispatch.
// Measures free RAM (os.freemem), cheap commit/pagefile headroom (commit-pressure.json,
// GlobalMemoryStatusEx via koffi, or /proc/meminfo), and 2-sample CPU load (os.cpus 1 s apart).
// Never spawns PowerShell, cmd, or wmic so checking load stays fast even when the host is busy.

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";

export const MIB = 1024 * 1024;
export const GIB = 1024 ** 3;
export const DEFAULT_MIN_FREE_MB = 1536; // 1.5 GiB
export const DEFAULT_MAX_CPU_PCT = 90;
export const DEFAULT_CPU_SAMPLE_MS = 1000;
export const COMMIT_READING_MAX_AGE_MS = 60_000;
export const ENV_MIN_FREE_MB = "ANTIFAN_LEADER_MIN_FREE_MB";
export const ENV_MAX_CPU = "ANTIFAN_LEADER_MAX_CPU";

const CPU_TIME_FIELDS = ["user", "nice", "sys", "idle", "irq"];
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let cachedWin32CommitReader;

/**
 * Parse load admission thresholds from env.
 * Setting ANTIFAN_LEADER_MIN_FREE_MB=0 disables the RAM floor; ANTIFAN_LEADER_MAX_CPU=100 disables the CPU ceiling.
 */
export function readLoadThresholds(env = process.env) {
  const rawMinFree = env?.[ENV_MIN_FREE_MB];
  let minFreeMb = DEFAULT_MIN_FREE_MB;
  let minFreeSource = "default";
  if (rawMinFree !== undefined && rawMinFree !== null && String(rawMinFree).trim() !== "") {
    const parsed = Number(String(rawMinFree).trim());
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new RangeError(`${ENV_MIN_FREE_MB} must be a non-negative number of MB, got ${JSON.stringify(rawMinFree)}`);
    }
    minFreeMb = parsed;
    minFreeSource = "env";
  }

  const rawMaxCpu = env?.[ENV_MAX_CPU];
  let maxCpuPct = DEFAULT_MAX_CPU_PCT;
  let maxCpuSource = "default";
  if (rawMaxCpu !== undefined && rawMaxCpu !== null && String(rawMaxCpu).trim() !== "") {
    const parsed = Number(String(rawMaxCpu).trim());
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
      throw new RangeError(`${ENV_MAX_CPU} must be a percentage from 0 to 100, got ${JSON.stringify(rawMaxCpu)}`);
    }
    maxCpuPct = parsed;
    maxCpuSource = "env";
  }

  return {
    minFreeMb,
    minFreeBytes: Math.round(minFreeMb * MIB),
    minFreeSource,
    maxCpuPct,
    maxCpuSource,
  };
}

/**
 * Compute average CPU busy percentage across all logical cores between two os.cpus() snapshots.
 */
export function cpuLoadPct(firstCpus, secondCpus) {
  if (!Array.isArray(firstCpus) || !Array.isArray(secondCpus)) return null;
  const count = Math.min(firstCpus.length, secondCpus.length);
  if (count === 0) return null;

  let validCores = 0;
  let totalDelta = 0;
  let idleDelta = 0;
  for (let i = 0; i < count; i++) {
    const t1 = firstCpus[i]?.times;
    const t2 = secondCpus[i]?.times;
    if (!t1 || !t2) continue;
    const idle1 = Number(t1.idle);
    const idle2 = Number(t2.idle);
    if (!Number.isFinite(idle1) || !Number.isFinite(idle2)) continue;
    validCores++;
    let coreTotal = 0;
    for (const key of CPU_TIME_FIELDS) {
      const v1 = Number(t1[key] ?? 0);
      const v2 = Number(t2[key] ?? 0);
      if (Number.isFinite(v1) && Number.isFinite(v2)) {
        coreTotal += Math.max(0, v2 - v1);
      }
    }
    totalDelta += coreTotal;
    idleDelta += Math.max(0, idle2 - idle1);
  }
  if (validCores === 0) return null;
  if (totalDelta <= 0) return 0;
  const busy = Math.max(0, Math.min(totalDelta, totalDelta - idleDelta));
  return Number(((busy / totalDelta) * 100).toFixed(1));
}

function defaultReadWin32Commit() {
  if (cachedWin32CommitReader === undefined) {
    try {
      const require = createRequire(import.meta.url);
      const koffi = require("koffi");
      // Register once per process: koffi rejects duplicate struct names.
      const MEMORYSTATUSEX = koffi.struct("LoadGateMemoryStatusEx", {
        dwLength: "uint32",
        dwMemoryLoad: "uint32",
        ullTotalPhys: "uint64",
        ullAvailPhys: "uint64",
        ullTotalPageFile: "uint64",
        ullAvailPageFile: "uint64",
        ullTotalVirtual: "uint64",
        ullAvailVirtual: "uint64",
        ullAvailExtendedVirtual: "uint64",
      });
      const kernel32 = koffi.load("kernel32.dll");
      const globalMemoryStatusEx = kernel32.func("bool __stdcall GlobalMemoryStatusEx(_Inout_ LoadGateMemoryStatusEx *lpBuffer)");
      const structSize = koffi.sizeof(MEMORYSTATUSEX);
      cachedWin32CommitReader = () => {
        const buf = { dwLength: structSize };
        if (!globalMemoryStatusEx(buf)) return null;
        const limitBytes = Number(buf.ullTotalPageFile);
        const availBytes = Number(buf.ullAvailPageFile);
        if (!Number.isFinite(limitBytes) || !Number.isFinite(availBytes)) return null;
        const chargeBytes = Math.max(0, limitBytes - availBytes);
        return {
          source: "GlobalMemoryStatusEx",
          chargeBytes,
          limitBytes,
          availBytes,
          memoryLoadPct: Number(buf.dwMemoryLoad),
          chargeMb: Math.floor(chargeBytes / MIB),
          limitMb: Math.floor(limitBytes / MIB),
          availMb: Math.floor(availBytes / MIB),
        };
      };
    } catch {
      cachedWin32CommitReader = null;
    }
  }
  if (!cachedWin32CommitReader) return null;
  try {
    return cachedWin32CommitReader();
  } catch {
    return null;
  }
}

function readLinuxMeminfoCommit(readFileSync) {
  try {
    const text = readFileSync("/proc/meminfo", "utf8");
    const valuesKb = new Map();
    for (const line of String(text).split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/i.exec(line.trim());
      if (m) valuesKb.set(m[1], Number(m[2]));
    }
    if (!valuesKb.has("CommitLimit") || !valuesKb.has("Committed_AS")) return null;
    const limitBytes = valuesKb.get("CommitLimit") * 1024;
    const chargeBytes = valuesKb.get("Committed_AS") * 1024;
    const availBytes = Math.max(0, limitBytes - chargeBytes);
    const swapTotalBytes = valuesKb.has("SwapTotal") ? valuesKb.get("SwapTotal") * 1024 : null;
    const swapFreeBytes = valuesKb.has("SwapFree") ? valuesKb.get("SwapFree") * 1024 : null;
    return {
      source: "/proc/meminfo",
      chargeBytes,
      limitBytes,
      availBytes,
      ...(swapTotalBytes !== null ? { swapTotalBytes, swapFreeBytes } : {}),
      chargeMb: Math.floor(chargeBytes / MIB),
      limitMb: Math.floor(limitBytes / MIB),
      availMb: Math.floor(availBytes / MIB),
    };
  } catch {
    return null;
  }
}

/**
 * Read cheap commit/pagefile headroom without spawning external shells.
 * Prefers fresh commit-pressure.json, then Win32 GlobalMemoryStatusEx (koffi) or Linux /proc/meminfo.
 */
export function readCommitInfo({
  commitFile = null,
  now = Date.now(),
  readFileSync = fs.readFileSync,
  platform = process.platform,
  readWin32Commit = defaultReadWin32Commit,
} = {}) {
  if (commitFile) {
    try {
      const j = JSON.parse(readFileSync(commitFile, "utf8"));
      if (
        j?.schema === 1 &&
        typeof j.at === "number" &&
        typeof j.headroomBytes === "number" &&
        typeof j.floorBytes === "number" &&
        Math.abs(now - j.at) <= COMMIT_READING_MAX_AGE_MS
      ) {
        const chargeBytes = typeof j.chargeBytes === "number" ? j.chargeBytes : null;
        const maxLimitBytes = typeof j.maxLimitBytes === "number" ? j.maxLimitBytes : null;
        return {
          source: "commit-pressure.json",
          chargeBytes,
          maxLimitBytes,
          headroomBytes: j.headroomBytes,
          floorBytes: j.floorBytes,
          alarmed: j.alarmed === true,
          chargeMb: chargeBytes !== null ? Math.floor(chargeBytes / MIB) : null,
          maxLimitMb: maxLimitBytes !== null ? Math.floor(maxLimitBytes / MIB) : null,
          headroomMb: Math.floor(j.headroomBytes / MIB),
          floorMb: Math.floor(j.floorBytes / MIB),
          at: j.at,
        };
      }
    } catch {}
  }

  if (platform === "win32") {
    try {
      const res = readWin32Commit();
      if (res) return res;
    } catch {}
  }

  if (platform === "linux") {
    return readLinuxMeminfoCommit(readFileSync);
  }

  return null;
}

/**
 * Measure host free RAM, commit/pagefile info, and 2-sample CPU usage.
 */
export async function measureLoad({
  freemem = os.freemem,
  totalmem = os.totalmem,
  cpus = os.cpus,
  sleep = defaultSleep,
  sampleMs = DEFAULT_CPU_SAMPLE_MS,
  skipCpu = false,
  readCommit = null,
  commitFile = null,
  now = Date.now,
} = {}) {
  let cpuPct = null;
  let cpuCores = null;
  if (!skipCpu) {
    const first = cpus();
    await sleep(sampleMs);
    const second = cpus();
    cpuPct = cpuLoadPct(first, second);
    cpuCores = Array.isArray(second) ? second.length : (Array.isArray(first) ? first.length : 0);
  }

  const freeBytes = Number(freemem());
  const totalBytes = Number(totalmem());
  const sampledAt = now();
  const commit = readCommit ? await readCommit() : readCommitInfo({ commitFile, now: sampledAt });

  return {
    freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
    totalBytes: Number.isFinite(totalBytes) ? totalBytes : null,
    freeMb: Number.isFinite(freeBytes) ? Math.floor(freeBytes / MIB) : null,
    totalMb: Number.isFinite(totalBytes) ? Math.floor(totalBytes / MIB) : null,
    cpuPct,
    cpuCores,
    cpuSampleMs: skipCpu ? 0 : sampleMs,
    commit: commit ?? null,
    sampledAt,
  };
}

function normalizeReading(reading) {
  const copy = { ...(reading ?? {}) };
  if (!Number.isFinite(copy.freeBytes) && Number.isFinite(copy.freeMb)) {
    copy.freeBytes = Math.round(copy.freeMb * MIB);
  }
  if (!Number.isFinite(copy.freeMb) && Number.isFinite(copy.freeBytes)) {
    // Floor so a sub-floor byte count never prints as equal to the MB floor.
    copy.freeMb = Math.floor(copy.freeBytes / MIB);
  }
  if (!Number.isFinite(copy.totalBytes) && Number.isFinite(copy.totalMb)) {
    copy.totalBytes = Math.round(copy.totalMb * MIB);
  }
  if (!Number.isFinite(copy.totalMb) && Number.isFinite(copy.totalBytes)) {
    copy.totalMb = Math.floor(copy.totalBytes / MIB);
  }
  if (copy.cpuPct === undefined) copy.cpuPct = null;
  if (copy.commit === undefined) copy.commit = null;
  return copy;
}

/**
 * Evaluate whether a host reading passes the configured RAM floor and CPU ceiling.
 */
export function evaluateLoad(reading, thresholds) {
  const norm = normalizeReading(reading);
  const ramLow = thresholds.minFreeBytes > 0 && Number.isFinite(norm.freeBytes) && norm.freeBytes < thresholds.minFreeBytes;
  const cpuHigh = norm.cpuPct !== null && Number.isFinite(norm.cpuPct) && norm.cpuPct > thresholds.maxCpuPct;
  const reasons = [];
  if (ramLow) {
    reasons.push(
      `free RAM ${(norm.freeBytes / GIB).toFixed(2)} GB (${norm.freeMb} MB) < ${(thresholds.minFreeBytes / GIB).toFixed(2)} GB (${thresholds.minFreeMb} MB) floor`,
    );
  }
  if (cpuHigh) {
    reasons.push(`CPU ${norm.cpuPct.toFixed(1)}% > ${thresholds.maxCpuPct}% ceiling (2-sample avg)`);
  }
  return {
    ok: !ramLow && !cpuHigh,
    ramLow,
    cpuHigh,
    reasons,
  };
}

/**
 * Run load measurement (or injected measure hook) and return the admission verdict.
 */
export async function checkLoadAdmission(options = {}) {
  const thresholds = options.thresholds ?? readLoadThresholds(options.env ?? process.env);
  // Skip the 1 s CPU sleep only when no CPU ceiling can ever trigger and no test probe is inspecting CPU.
  const skipCpu = options.alwaysSampleCpu
    ? false
    : options.measure === undefined && options.cpus === undefined && thresholds.maxCpuPct >= 100;
  const rawReading = options.measure
    ? await options.measure({ commitFile: options.commitFile, skipCpu, thresholds })
    : await measureLoad({ ...options, skipCpu });
  const reading = normalizeReading(rawReading);
  const verdict = evaluateLoad(reading, thresholds);
  return {
    ok: verdict.ok,
    ramLow: verdict.ramLow,
    cpuHigh: verdict.cpuHigh,
    reasons: verdict.reasons,
    reading,
    thresholds,
  };
}
