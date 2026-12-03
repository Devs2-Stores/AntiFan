'use strict';
/**
 * Shared machine pressure probe for every Worker / subagent / automation spawn gate.
 *
 * Measures in < 300 ms without spawning any child process (no PowerShell, cmd, or wmic):
 *   - Physical free RAM (os.freemem)
 *   - Commit charge headroom (fresh commit-pressure.json, Win32 GlobalMemoryStatusEx via koffi, or Linux /proc/meminfo)
 *   - Short-window CPU % (2-sample os.cpus across one 100 ms tick)
 *   - Responsiveness lag (event-loop timer drift measured on that same 100 ms tick)
 *   - Live worker count (runs dir + optional injected counter)
 *
 * Hard invariant: physical RAM reserve floor is >= 2048 MB (2 GiB) untouched after the
 * spawned worker's estimated footprint: `freeMb - estimatedMb >= reserveMb` (reserveMb >= 2048).
 * Configuration may raise the floor above 2048 MB, never lower it below 2048 MB (except via the
 * explicit in-process test flag `allowBelowFloorForTest: true`).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const MIB = 1024 * 1024;
const GIB = 1024 ** 3;

const HARD_RESERVE_FLOOR_MB = 2048;
const DEFAULT_RESERVE_MB = 2048;
const DEFAULT_MAX_CPU_PCT = 90;
const DEFAULT_MAX_LAG_MS = 250;
const DEFAULT_MIN_COMMIT_FREE_MB = 512;
const DEFAULT_SAMPLE_MS = 100;
const COMMIT_READING_MAX_AGE_MS = 60_000;
const RUN_HEARTBEAT_STALE_MS = 90_000;
const AGY_STALE_MS = 15 * 60_000;
const DEFAULT_DATA_ROOT = 'E:/Work/.antifan-data';
const CONFIG_FILE_NAME = 'spawn-gate.json';

/**
 * Default RAM footprint estimates (MB) per spawn kind, grounded in live measurements on a 16 GB host:
 *   - agy: ~283 MB avg / ~325 MB max + shell (~35 MB) + MCP proxy (~80 MB) + tool headroom -> 600 MB
 *   - omp: ~178 MB avg / ~467 MB max + shell (~35 MB) + MCP proxy (~80 MB) -> 600 MB
 *   - subagent: in-process OMP `task` subagent (shared binary, added context/tool heap) -> 300 MB
 *   - automation: local shell/node automation job -> 256 MB
 *   - shell: plain child terminal split pane -> 128 MB
 *   (legacy `headless: 450` kept in DEFAULT_WORKER_ESTIMATES_MB only so old spawn-queue tickets remain readable)
 */
const DEFAULT_WORKER_ESTIMATES_MB = Object.freeze({
  agy: 600,
  omp: 600,
  headless: 450,
  subagent: 300,
  automation: 256,
  shell: 128,
});

const KNOWN_WORKER_KINDS = Object.freeze(['agy', 'omp', 'subagent', 'automation', 'shell']);

const ENV_RESERVE_MB = 'ANTIFAN_SPAWN_RESERVE_MB';
const ENV_LEGACY_MIN_FREE_MB = 'ANTIFAN_LEADER_MIN_FREE_MB';
const ENV_MAX_CPU_PCT = 'ANTIFAN_SPAWN_MAX_CPU_PCT';
const ENV_LEGACY_MAX_CPU = 'ANTIFAN_LEADER_MAX_CPU';
const ENV_MAX_LAG_MS = 'ANTIFAN_SPAWN_MAX_LAG_MS';
const ENV_MIN_COMMIT_FREE_MB = 'ANTIFAN_SPAWN_MIN_COMMIT_FREE_MB';
const ENV_SAMPLE_MS = 'ANTIFAN_SPAWN_PROBE_SAMPLE_MS';
const ENV_TEST_PROBE_OVERRIDE = 'ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE';

const CPU_TIME_FIELDS = ['user', 'nice', 'sys', 'idle', 'irq'];
const defaultSleep = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });

let cachedWin32CommitReader;
let inProcessProbeOverride = null;

/**
 * Test seam: substitute a custom reading provider (object or function) in-process.
 * Pass `null` to clear. Still evaluated against the real 2048 MB reserve floor.
 */
function setMachinePressureProbeOverride(override) {
  inProcessProbeOverride = override ?? null;
}

function getMachinePressureProbeOverride() {
  return inProcessProbeOverride;
}

function resolveDataRoot(options = {}) {
  if (typeof options.dataRoot === 'string' && options.dataRoot.trim()) {
    return path.resolve(options.dataRoot.trim());
  }
  const env = options.env || process.env;
  const fromEnv = typeof env?.ANTIFAN_DATA_ROOT === 'string' ? env.ANTIFAN_DATA_ROOT.trim() : '';
  return path.resolve(fromEnv || DEFAULT_DATA_ROOT);
}

function resolveConfigDir(options = {}) {
  if (typeof options.configDir === 'string' && options.configDir.trim()) {
    return path.resolve(options.configDir.trim());
  }
  const env = options.env || process.env;
  const fromEnv = typeof env?.ANTIFAN_CONFIG_DIR === 'string' ? env.ANTIFAN_CONFIG_DIR.trim() : '';
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(resolveDataRoot(options), 'config');
}

function resolveRunsDir(options = {}) {
  if (typeof options.runsDir === 'string' && options.runsDir.trim()) {
    return path.resolve(options.runsDir.trim());
  }
  const env = options.env || process.env;
  const fromEnv = typeof env?.LEADER_RUNS_DIR === 'string' ? env.LEADER_RUNS_DIR.trim() : '';
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(resolveDataRoot(options), 'runtime', 'runs');
}

function readConfigFile(configDir, readFileSync = fs.readFileSync) {
  if (!configDir) return null;
  try {
    const raw = readFileSync(path.join(configDir, CONFIG_FILE_NAME), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseNonNegNumber(raw, label) {
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num) || num < 0) {
    throw new RangeError(`${label} must be a non-negative number, got ${JSON.stringify(raw)}`);
  }
  return num;
}

function parsePercent(raw, label) {
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new RangeError(`${label} must be a percentage from 0 to 100, got ${JSON.stringify(raw)}`);
  }
  return num;
}

function hasNonEmptyEnv(env, key) {
  const v = env?.[key];
  return v !== undefined && v !== null && String(v).trim() !== '';
}

function normalizeWorkerKind(kind) {
  if (typeof kind !== 'string' || !kind.trim()) return 'agy';
  const k = kind.trim().toLowerCase();
  return Object.hasOwn(DEFAULT_WORKER_ESTIMATES_MB, k) ? k : k;
}

/**
 * Resolve spawn gate thresholds and per-worker RAM estimate.
 * Hard invariant: `reserveMb` can NEVER drop below `HARD_RESERVE_FLOOR_MB` (2048 MB)
 * unless the caller explicitly sets `allowBelowFloorForTest: true` in code.
 */
function readSpawnGateConfig(options = {}) {
  const env = options.env ?? process.env;
  const allowBelowFloorForTest = options.allowBelowFloorForTest === true;
  const configDir = options.configDir !== undefined ? options.configDir : resolveConfigDir({ env, dataRoot: options.dataRoot });
  const fileCfg = options.fileConfig !== undefined ? options.fileConfig : readConfigFile(configDir, options.readFileSync);

  // 1. Reserve RAM floor (MB)
  let rawReserveMb = DEFAULT_RESERVE_MB;
  let reserveSource = 'default';
  if (options.reserveMb !== undefined && options.reserveMb !== null) {
    rawReserveMb = parseNonNegNumber(options.reserveMb, 'reserveMb');
    reserveSource = 'option';
  } else if (hasNonEmptyEnv(env, ENV_RESERVE_MB)) {
    rawReserveMb = parseNonNegNumber(env[ENV_RESERVE_MB], ENV_RESERVE_MB);
    reserveSource = 'env';
  } else if (hasNonEmptyEnv(env, ENV_LEGACY_MIN_FREE_MB)) {
    rawReserveMb = parseNonNegNumber(env[ENV_LEGACY_MIN_FREE_MB], ENV_LEGACY_MIN_FREE_MB);
    reserveSource = 'env-legacy';
  } else if (fileCfg && fileCfg.reserveMb !== undefined && fileCfg.reserveMb !== null) {
    rawReserveMb = parseNonNegNumber(fileCfg.reserveMb, `${CONFIG_FILE_NAME}.reserveMb`);
    reserveSource = 'config';
  }

  let reserveMb = rawReserveMb;
  let reserveClamped = false;
  if (!allowBelowFloorForTest && reserveMb < HARD_RESERVE_FLOOR_MB) {
    reserveMb = HARD_RESERVE_FLOOR_MB;
    reserveClamped = true;
  }

  // 2. Per-kind worker RAM estimate (MB)
  const workerKind = normalizeWorkerKind(options.workerKind);
  const kindEnvKey = `ANTIFAN_SPAWN_ESTIMATE_${workerKind.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_MB`;
  let estimatedMb = Object.hasOwn(DEFAULT_WORKER_ESTIMATES_MB, workerKind)
    ? DEFAULT_WORKER_ESTIMATES_MB[workerKind]
    : 600;
  let estimateSource = Object.hasOwn(DEFAULT_WORKER_ESTIMATES_MB, workerKind) ? 'default' : 'fallback';
  if (options.estimatedMb !== undefined && options.estimatedMb !== null) {
    estimatedMb = parseNonNegNumber(options.estimatedMb, 'estimatedMb');
    estimateSource = 'option';
  } else if (hasNonEmptyEnv(env, kindEnvKey)) {
    estimatedMb = parseNonNegNumber(env[kindEnvKey], kindEnvKey);
    estimateSource = 'env';
  } else if (fileCfg?.workerEstimatesMb && typeof fileCfg.workerEstimatesMb === 'object' && fileCfg.workerEstimatesMb[workerKind] !== undefined) {
    estimatedMb = parseNonNegNumber(fileCfg.workerEstimatesMb[workerKind], `${CONFIG_FILE_NAME}.workerEstimatesMb.${workerKind}`);
    estimateSource = 'config';
  }

  // 3. CPU ceiling (%)
  let maxCpuPct = DEFAULT_MAX_CPU_PCT;
  let maxCpuSource = 'default';
  if (options.maxCpuPct !== undefined && options.maxCpuPct !== null) {
    maxCpuPct = parsePercent(options.maxCpuPct, 'maxCpuPct');
    maxCpuSource = 'option';
  } else if (hasNonEmptyEnv(env, ENV_MAX_CPU_PCT)) {
    maxCpuPct = parsePercent(env[ENV_MAX_CPU_PCT], ENV_MAX_CPU_PCT);
    maxCpuSource = 'env';
  } else if (hasNonEmptyEnv(env, ENV_LEGACY_MAX_CPU)) {
    maxCpuPct = parsePercent(env[ENV_LEGACY_MAX_CPU], ENV_LEGACY_MAX_CPU);
    maxCpuSource = 'env-legacy';
  } else if (fileCfg && fileCfg.maxCpuPct !== undefined && fileCfg.maxCpuPct !== null) {
    maxCpuPct = parsePercent(fileCfg.maxCpuPct, `${CONFIG_FILE_NAME}.maxCpuPct`);
    maxCpuSource = 'config';
  }

  // 4. Responsiveness / event-loop lag ceiling (ms)
  let maxLagMs = DEFAULT_MAX_LAG_MS;
  let maxLagSource = 'default';
  if (options.maxLagMs !== undefined && options.maxLagMs !== null) {
    maxLagMs = parseNonNegNumber(options.maxLagMs, 'maxLagMs');
    maxLagSource = 'option';
  } else if (hasNonEmptyEnv(env, ENV_MAX_LAG_MS)) {
    maxLagMs = parseNonNegNumber(env[ENV_MAX_LAG_MS], ENV_MAX_LAG_MS);
    maxLagSource = 'env';
  } else if (fileCfg && fileCfg.maxLagMs !== undefined && fileCfg.maxLagMs !== null) {
    maxLagMs = parseNonNegNumber(fileCfg.maxLagMs, `${CONFIG_FILE_NAME}.maxLagMs`);
    maxLagSource = 'config';
  }

  // 5. Commit free floor (MB)
  let minCommitFreeMb = DEFAULT_MIN_COMMIT_FREE_MB;
  let minCommitSource = 'default';
  if (options.minCommitFreeMb !== undefined && options.minCommitFreeMb !== null) {
    minCommitFreeMb = parseNonNegNumber(options.minCommitFreeMb, 'minCommitFreeMb');
    minCommitSource = 'option';
  } else if (hasNonEmptyEnv(env, ENV_MIN_COMMIT_FREE_MB)) {
    minCommitFreeMb = parseNonNegNumber(env[ENV_MIN_COMMIT_FREE_MB], ENV_MIN_COMMIT_FREE_MB);
    minCommitSource = 'env';
  } else if (fileCfg && fileCfg.minCommitFreeMb !== undefined && fileCfg.minCommitFreeMb !== null) {
    minCommitFreeMb = parseNonNegNumber(fileCfg.minCommitFreeMb, `${CONFIG_FILE_NAME}.minCommitFreeMb`);
    minCommitSource = 'config';
  }

  // 6. Sample window (ms) — bounded <= 250 ms by default to keep total probe < 300 ms
  let sampleMs = DEFAULT_SAMPLE_MS;
  if (options.sampleMs !== undefined && options.sampleMs !== null) {
    sampleMs = parseNonNegNumber(options.sampleMs, 'sampleMs');
  } else if (hasNonEmptyEnv(env, ENV_SAMPLE_MS)) {
    sampleMs = Math.min(250, parseNonNegNumber(env[ENV_SAMPLE_MS], ENV_SAMPLE_MS));
  }

  const requiredFreeMb = reserveMb + estimatedMb;

  return {
    hardFloorMb: HARD_RESERVE_FLOOR_MB,
    reserveMb,
    reserveBytes: Math.round(reserveMb * MIB),
    reserveSource,
    reserveClamped,
    ...(reserveClamped ? { requestedReserveMb: rawReserveMb } : {}),
    workerKind,
    estimatedMb,
    estimatedBytes: Math.round(estimatedMb * MIB),
    estimateSource,
    requiredFreeMb,
    requiredFreeBytes: Math.round(requiredFreeMb * MIB),
    // Backwards-compatible aliases for load-gate.mjs callers
    minFreeMb: reserveMb,
    minFreeBytes: Math.round(reserveMb * MIB),
    minFreeSource: reserveSource,
    maxCpuPct,
    maxCpuSource,
    maxLagMs,
    maxLagSource,
    minCommitFreeMb,
    minCommitSource,
    sampleMs,
  };
}

/**
 * Compute average CPU busy percentage across all logical cores between two os.cpus() snapshots.
 */
function cpuLoadPct(firstCpus, secondCpus) {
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
      // Dynamic non-literal module lookup so esbuild ESM bundles (e.g. OMP hooks) do not attempt
      // to inline koffi's native .node addon, while Node/Electron callers still resolve it at runtime.
      const nativeReq = typeof require === 'function' ? require : null;
      const pkgName = ['kof', 'fi'].join('');
      const koffi = nativeReq ? nativeReq(pkgName) : null;
      if (!koffi) {
        cachedWin32CommitReader = null;
        return null;
      }
      // Unique struct name to avoid duplicate registration errors across modules.
      const MEMORYSTATUSEX = koffi.struct('SpawnPressureProbeMemoryStatusEx', {
        dwLength: 'uint32',
        dwMemoryLoad: 'uint32',
        ullTotalPhys: 'uint64',
        ullAvailPhys: 'uint64',
        ullTotalPageFile: 'uint64',
        ullAvailPageFile: 'uint64',
        ullTotalVirtual: 'uint64',
        ullAvailVirtual: 'uint64',
        ullAvailExtendedVirtual: 'uint64',
      });
      const kernel32 = koffi.load('kernel32.dll');
      const globalMemoryStatusEx = kernel32.func(
        'bool __stdcall GlobalMemoryStatusEx(_Inout_ SpawnPressureProbeMemoryStatusEx *lpBuffer)',
      );
      const structSize = koffi.sizeof(MEMORYSTATUSEX);
      cachedWin32CommitReader = () => {
        const buf = { dwLength: structSize };
        if (!globalMemoryStatusEx(buf)) return null;
        const limitBytes = Number(buf.ullTotalPageFile);
        const availBytes = Number(buf.ullAvailPageFile);
        if (!Number.isFinite(limitBytes) || !Number.isFinite(availBytes)) return null;
        const chargeBytes = Math.max(0, limitBytes - availBytes);
        return {
          source: 'GlobalMemoryStatusEx',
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
    const text = readFileSync('/proc/meminfo', 'utf8');
    const valuesKb = new Map();
    for (const line of String(text).split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/i.exec(line.trim());
      if (m) valuesKb.set(m[1], Number(m[2]));
    }
    if (!valuesKb.has('CommitLimit') || !valuesKb.has('Committed_AS')) return null;
    const limitBytes = valuesKb.get('CommitLimit') * 1024;
    const chargeBytes = valuesKb.get('Committed_AS') * 1024;
    const availBytes = Math.max(0, limitBytes - chargeBytes);
    const swapTotalBytes = valuesKb.has('SwapTotal') ? valuesKb.get('SwapTotal') * 1024 : null;
    const swapFreeBytes = valuesKb.has('SwapFree') ? valuesKb.get('SwapFree') * 1024 : null;
    return {
      source: '/proc/meminfo',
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
 * Prefers fresh commit-pressure.json, then Win32 GlobalMemoryStatusEx (koffi), then Linux /proc/meminfo.
 */
function readCommitInfo({
  commitFile = null,
  dataRoot = null,
  now = Date.now(),
  readFileSync = fs.readFileSync,
  platform = process.platform,
  readWin32Commit = defaultReadWin32Commit,
} = {}) {
  const effectiveCommitFile =
    commitFile ?? (dataRoot ? path.join(path.resolve(dataRoot), 'runtime', 'commit-pressure.json') : null);
  if (effectiveCommitFile) {
    try {
      const j = JSON.parse(readFileSync(effectiveCommitFile, 'utf8'));
      if (
        j?.schema === 1 &&
        typeof j.at === 'number' &&
        typeof j.headroomBytes === 'number' &&
        typeof j.floorBytes === 'number' &&
        Math.abs(now - j.at) <= COMMIT_READING_MAX_AGE_MS
      ) {
        const chargeBytes = typeof j.chargeBytes === 'number' ? j.chargeBytes : null;
        const maxLimitBytes = typeof j.maxLimitBytes === 'number' ? j.maxLimitBytes : null;
        return {
          source: 'commit-pressure.json',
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

  if (platform === 'win32') {
    try {
      const res = readWin32Commit();
      if (res) return res;
    } catch {}
  }

  if (platform === 'linux') {
    return readLinuxMeminfoCommit(readFileSync);
  }

  return null;
}

function commitFreeMbOf(commit) {
  if (!commit || typeof commit !== 'object') return null;
  if (Number.isFinite(commit.headroomMb)) return commit.headroomMb;
  if (Number.isFinite(commit.headroomBytes)) return Math.floor(commit.headroomBytes / MIB);
  if (Number.isFinite(commit.availMb)) return commit.availMb;
  if (Number.isFinite(commit.availBytes)) return Math.floor(commit.availBytes / MIB);
  return null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Count currently live worker/agent processes cheaply from `<dataRoot>/runtime/runs` (no subprocesses).
 */
function countLiveWorkers({ runsDir = null, dataRoot = null, env = process.env, now = Date.now(), pidAliveFn = isPidAlive } = {}) {
  const dir = runsDir || resolveRunsDir({ dataRoot, env });
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const seenTerminals = new Set();
  for (const name of names) {
    if (!name.endsWith('.json') || name.endsWith('.brief.json') || name.includes('.tmp-')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (!parsed || typeof parsed !== 'object') continue;
      if (name.endsWith('.agy.json')) {
        const termId = name.slice(0, -'.agy.json'.length);
        const at = typeof parsed.at === 'number' ? parsed.at : typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0;
        const alive = Number.isInteger(parsed.pid) ? pidAliveFn(parsed.pid) : now - at <= AGY_STALE_MS;
        if (alive && now - at <= AGY_STALE_MS) seenTerminals.add(termId);
        continue;
      }
      if (parsed.schema === 1 && parsed.state !== 'ended') {
        const termId = typeof parsed.terminalSessionId === 'string' ? parsed.terminalSessionId : name.slice(0, -'.json'.length);
        const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0;
        const alive = Number.isInteger(parsed.pid) ? pidAliveFn(parsed.pid) : now - updatedAt <= RUN_HEARTBEAT_STALE_MS;
        if (alive) seenTerminals.add(termId);
      }
    } catch {
      // Skip torn or locked run files
    }
  }
  return seenTerminals.size;
}

function parseEnvTestOverride(env) {
  const raw = env?.[ENV_TEST_PROBE_OVERRIDE];
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeReading(raw, fallbackNow = Date.now()) {
  const copy = { ...(raw ?? {}) };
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
  if (copy.freeMb === undefined) copy.freeMb = null;
  if (copy.freeBytes === undefined) copy.freeBytes = null;
  if (copy.totalMb === undefined) copy.totalMb = null;
  if (copy.totalBytes === undefined) copy.totalBytes = null;
  if (copy.cpuPct === undefined) copy.cpuPct = null;
  if (copy.lagMs === undefined) copy.lagMs = null;
  if (copy.commit === undefined) copy.commit = null;
  if (!Number.isFinite(copy.commitFreeMb)) {
    copy.commitFreeMb = commitFreeMbOf(copy.commit);
  }
  if (!Number.isFinite(copy.liveWorkers)) {
    copy.liveWorkers = 0;
  }
  if (!Number.isFinite(copy.sampledAt)) {
    copy.sampledAt = fallbackNow;
  }
  if (!Number.isFinite(copy.durationMs)) {
    copy.durationMs = 0;
  }
  return copy;
}

/**
 * Measure host free RAM, commit headroom, 2-sample short CPU %, event-loop lag, and live workers.
 * Runs in ~100 ms (< 300 ms) with zero external process spawns.
 */
async function measureMachinePressure(options = {}) {
  const startedPerf = performance.now();
  const env = options.env ?? process.env;
  const nowFn = options.now ?? Date.now;

  // Test seam: explicit hook > in-process override > env test override (only when no explicit hardware hooks supplied)
  const hasExplicitHooks =
    options.freemem !== undefined ||
    options.cpus !== undefined ||
    options.measure !== undefined ||
    options.measureLag !== undefined;

  if (typeof options.measure === 'function') {
    const raw = await options.measure(options);
    const norm = normalizeReading(raw, nowFn());
    if (norm.durationMs === 0) {
      norm.durationMs = Math.max(0, Number((performance.now() - startedPerf).toFixed(1)));
    }
    return norm;
  }

  if (!hasExplicitHooks) {
    const override = options.testOverride ?? inProcessProbeOverride ?? parseEnvTestOverride(env);
    if (override) {
      const resolved = typeof override === 'function' ? await override(options) : override;
      if (resolved && typeof resolved === 'object') {
        const norm = normalizeReading(resolved, nowFn());
        norm.durationMs = Math.max(0, Number((performance.now() - startedPerf).toFixed(1)));
        return norm;
      }
    }
  }

  const freemem = options.freemem ?? os.freemem;
  const totalmem = options.totalmem ?? os.totalmem;
  const cpus = options.cpus ?? os.cpus;
  const sleep = options.sleep ?? defaultSleep;
  const sampleMs = options.sampleMs !== undefined ? options.sampleMs : DEFAULT_SAMPLE_MS;
  const skipCpu = options.skipCpu === true;
  const skipLag = options.skipLag === true;

  let cpuPct = null;
  let cpuCores = null;
  let lagMs = null;

  const needWindow = (!skipCpu || (!skipLag && typeof options.measureLag !== 'function')) && sampleMs > 0;
  if (needWindow) {
    const first = skipCpu ? null : cpus();
    const t0 = performance.now();
    await sleep(sampleMs);
    const elapsed = performance.now() - t0;
    if (!skipLag) {
      lagMs = typeof options.measureLag === 'function'
        ? Number(await options.measureLag())
        : Math.max(0, Number((elapsed - sampleMs).toFixed(1)));
    }
    if (!skipCpu) {
      const second = cpus();
      cpuPct = cpuLoadPct(first, second);
      cpuCores = Array.isArray(second) ? second.length : (Array.isArray(first) ? first.length : 0);
    }
  } else if (!skipLag && typeof options.measureLag === 'function') {
    lagMs = Number(await options.measureLag());
  } else if (!skipCpu && sampleMs === 0) {
    const first = cpus();
    await sleep(0);
    const second = cpus();
    cpuPct = cpuLoadPct(first, second);
    cpuCores = Array.isArray(second) ? second.length : (Array.isArray(first) ? first.length : 0);
    if (!skipLag) lagMs = 0;
  }

  const freeBytes = Number(freemem());
  const totalBytes = Number(totalmem());
  const sampledAt = nowFn();
  const dataRoot = options.dataRoot ?? (env?.ANTIFAN_DATA_ROOT ? path.resolve(env.ANTIFAN_DATA_ROOT) : null);
  const commit = options.readCommit
    ? await options.readCommit()
    : readCommitInfo({ commitFile: options.commitFile ?? null, dataRoot, now: sampledAt });
  const liveWorkers =
    typeof options.countLiveWorkers === 'function'
      ? Number(await options.countLiveWorkers())
      : countLiveWorkers({ runsDir: options.runsDir ?? null, dataRoot, env, now: sampledAt });

  const durationMs = Math.max(0, Number((performance.now() - startedPerf).toFixed(1)));

  return normalizeReading(
    {
      freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
      totalBytes: Number.isFinite(totalBytes) ? totalBytes : null,
      freeMb: Number.isFinite(freeBytes) ? Math.floor(freeBytes / MIB) : null,
      totalMb: Number.isFinite(totalBytes) ? Math.floor(totalBytes / MIB) : null,
      cpuPct,
      cpuCores,
      cpuSampleMs: skipCpu ? 0 : sampleMs,
      lagMs: Number.isFinite(lagMs) ? lagMs : null,
      commit: commit ?? null,
      commitFreeMb: commitFreeMbOf(commit),
      liveWorkers: Number.isFinite(liveWorkers) ? Math.max(0, Math.floor(liveWorkers)) : 0,
      sampledAt,
      durationMs,
    },
    sampledAt,
  );
}

/**
 * Evaluate a host pressure reading against spawn gate thresholds (including optional in-flight RAM reservation).
 */
function evaluateMachinePressure(reading, config, { inFlightReservedMb = 0, ignoreCommitAlarm = false } = {}) {
  const norm = normalizeReading(reading);
  const reservedInFlight = Number.isFinite(inFlightReservedMb) && inFlightReservedMb > 0 ? Math.round(inFlightReservedMb) : 0;
  const effectiveFreeMb = norm.freeMb !== null ? norm.freeMb - reservedInFlight : null;
  const projectedFreeMb = effectiveFreeMb !== null ? effectiveFreeMb - config.estimatedMb : null;

  const reasons = [];

  // 1. Physical RAM reserve check: freeMb - inFlightReservedMb - estimatedMb >= reserveMb (>= 2048 MB floor)
  let ramLow = false;
  if (config.reserveMb > 0 && projectedFreeMb !== null) {
    // Byte-accurate check when no in-flight deduction and freeBytes available (prevents rounding ambiguity)
    if (reservedInFlight === 0 && norm.freeBytes !== null) {
      ramLow = norm.freeBytes - config.estimatedBytes < config.reserveBytes;
    } else {
      ramLow = projectedFreeMb < config.reserveMb;
    }
    if (ramLow) {
      const inFlightNote = reservedInFlight > 0 ? ` - ${reservedInFlight} MB in-flight` : '';
      reasons.push(
        `free RAM ${norm.freeMb} MB${inFlightNote} - est ${config.estimatedMb} MB (${config.workerKind}) = ${projectedFreeMb} MB < ${config.reserveMb} MB reserve floor (need >= ${config.requiredFreeMb + reservedInFlight} MB free)`,
      );
    }
  }

  // 2. Commit headroom check
  let commitLow = false;
  if (!ignoreCommitAlarm && norm.commit && norm.commit.source === 'commit-pressure.json') {
    const floorMb = Number.isFinite(norm.commit.floorMb) ? norm.commit.floorMb : null;
    const headroomMb = Number.isFinite(norm.commit.headroomMb) ? norm.commit.headroomMb : null;
    if (norm.commit.alarmed === true || (headroomMb !== null && floorMb !== null && headroomMb < floorMb)) {
      commitLow = true;
      reasons.push(
        `Windows commit headroom ${headroomMb ?? '?'} MB < ${floorMb ?? '?'} MB floor${norm.commit.alarmed ? ' (alarmed)' : ''}`,
      );
    }
  }
  if (!commitLow && config.minCommitFreeMb > 0 && norm.commitFreeMb !== null) {
    const projectedCommitMb = norm.commitFreeMb - reservedInFlight - config.estimatedMb;
    if (projectedCommitMb < config.minCommitFreeMb) {
      commitLow = true;
      reasons.push(
        `commit free ${norm.commitFreeMb} MB - est ${config.estimatedMb} MB = ${projectedCommitMb} MB < ${config.minCommitFreeMb} MB commit floor`,
      );
    }
  }

  // 3. CPU ceiling check
  const cpuHigh =
    norm.cpuPct !== null &&
    Number.isFinite(norm.cpuPct) &&
    config.maxCpuPct < 100 &&
    norm.cpuPct > config.maxCpuPct;
  if (cpuHigh) {
    reasons.push(`CPU ${norm.cpuPct.toFixed(1)}% > ${config.maxCpuPct}% ceiling`);
  }

  // 4. Responsiveness lag check
  const lagHigh =
    norm.lagMs !== null &&
    Number.isFinite(norm.lagMs) &&
    config.maxLagMs > 0 &&
    norm.lagMs > config.maxLagMs;
  if (lagHigh) {
    reasons.push(`event-loop lag ${norm.lagMs.toFixed(1)} ms > ${config.maxLagMs} ms ceiling`);
  }

  return {
    ok: !ramLow && !commitLow && !cpuHigh && !lagHigh,
    freeMb: norm.freeMb,
    effectiveFreeMb,
    projectedFreeMb,
    reserveMb: config.reserveMb,
    commitFreeMb: norm.commitFreeMb,
    cpuPct: norm.cpuPct,
    lagMs: norm.lagMs,
    liveWorkers: norm.liveWorkers,
    reasons,
    ramLow,
    commitLow,
    cpuHigh,
    lagHigh,
    workerKind: config.workerKind,
    estimatedMb: config.estimatedMb,
    requiredFreeMb: config.requiredFreeMb,
    inFlightReservedMb: reservedInFlight,
    totalMb: norm.totalMb,
    freeBytes: norm.freeBytes,
    totalBytes: norm.totalBytes,
    commit: norm.commit,
    thresholds: config,
    sampledAt: norm.sampledAt,
    durationMs: norm.durationMs,
  };
}

/**
 * Full shared pressure probe: resolve config (with hard 2048 MB floor), measure host, evaluate verdict.
 */
async function probeMachinePressure(options = {}) {
  const config = options.config ?? readSpawnGateConfig(options);
  const skipCpu =
    options.skipCpu === true
      ? true
      : options.alwaysSampleCpu
        ? false
        : options.measure === undefined && options.cpus === undefined && config.maxCpuPct >= 100;
  const reading = await measureMachinePressure({
    ...options,
    sampleMs: options.sampleMs ?? config.sampleMs,
    skipCpu,
  });
  return evaluateMachinePressure(reading, config, {
    inFlightReservedMb: options.inFlightReservedMb ?? 0,
    ignoreCommitAlarm: options.ignoreCommitAlarm === true,
  });
}

module.exports = {
  MIB,
  GIB,
  HARD_RESERVE_FLOOR_MB,
  DEFAULT_RESERVE_MB,
  DEFAULT_MAX_CPU_PCT,
  DEFAULT_MAX_LAG_MS,
  DEFAULT_MIN_COMMIT_FREE_MB,
  DEFAULT_SAMPLE_MS,
  COMMIT_READING_MAX_AGE_MS,
  DEFAULT_WORKER_ESTIMATES_MB,
  KNOWN_WORKER_KINDS,
  CONFIG_FILE_NAME,
  ENV_RESERVE_MB,
  ENV_LEGACY_MIN_FREE_MB,
  ENV_MAX_CPU_PCT,
  ENV_LEGACY_MAX_CPU,
  ENV_MAX_LAG_MS,
  ENV_MIN_COMMIT_FREE_MB,
  ENV_SAMPLE_MS,
  ENV_TEST_PROBE_OVERRIDE,
  setMachinePressureProbeOverride,
  getMachinePressureProbeOverride,
  resolveDataRoot,
  resolveConfigDir,
  resolveRunsDir,
  readSpawnGateConfig,
  cpuLoadPct,
  readCommitInfo,
  countLiveWorkers,
  measureMachinePressure,
  evaluateMachinePressure,
  probeMachinePressure,
};
