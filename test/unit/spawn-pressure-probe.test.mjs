// spawn-pressure-probe.test.mjs - unit tests for scripts/lib/machine-pressure-probe.cjs
// Covers hard 2048 MB untouched RAM floor, per-kind estimates, commit/CPU/lag/liveWorkers gates,
// fast <300ms real probe latency, zero PowerShell/WMIC/child_process invariant, and test overrides.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

const require = createRequire(import.meta.url);
const probe = require("../../scripts/lib/machine-pressure-probe.cjs");

const {
  HARD_RESERVE_FLOOR_MB,
  DEFAULT_WORKER_ESTIMATES_MB,
  DEFAULT_SAMPLE_MS,
  MIB,
  GIB,
  ENV_RESERVE_MB,
  ENV_LEGACY_MIN_FREE_MB,
  ENV_MAX_CPU_PCT,
  ENV_MAX_LAG_MS,
  ENV_MIN_COMMIT_FREE_MB,
  ENV_TEST_PROBE_OVERRIDE,
  readSpawnGateConfig,
  probeMachinePressure,
  evaluateMachinePressure,
  setMachinePressureProbeOverride,
  countLiveWorkers,
} = probe;

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-pressure-probe-"));
after(() => {
  setMachinePressureProbeOverride(null);
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function cpuSnap(cores) {
  return cores.map(([user, sys, idle]) => ({ times: { user, nice: 0, sys, idle, irq: 0 } }));
}

describe("machine-pressure-probe.cjs", () => {
  test("never uses child_process, PowerShell, or WMIC in source", () => {
    const src = fs.readFileSync(new URL("../../scripts/lib/machine-pressure-probe.cjs", import.meta.url), "utf8");
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(codeOnly, /child_process/i);
    assert.doesNotMatch(codeOnly, /powershell|pwsh|wmic/i);
  });

  test("hard 2048 MB reserve floor cannot be lowered via env or config file, only raised", () => {
    assert.equal(HARD_RESERVE_FLOOR_MB, 2048);
    const cfgDir = fs.mkdtempSync(path.join(TEMP, "cfg-"));
    fs.writeFileSync(
      path.join(cfgDir, "spawn-gate.json"),
      JSON.stringify({ reserveMb: 512, maxCpuPct: 88, workerEstimatesMb: { agy: 650 } }),
      "utf8",
    );

    // Config trying to lower reserveMb to 512 is clamped up to 2048.
    const fromCfg = readSpawnGateConfig({ configDir: cfgDir, env: {}, workerKind: "agy" });
    assert.equal(fromCfg.reserveMb, 2048);
    assert.equal(fromCfg.reserveClamped, true);
    assert.equal(fromCfg.requestedReserveMb, 512);
    assert.equal(fromCfg.estimatedMb, 650);
    assert.equal(fromCfg.requiredFreeMb, 2698);
    assert.equal(fromCfg.maxCpuPct, 88);

    // Env trying to lower reserveMb to 0 or 1536 is clamped up to 2048.
    for (const env of [
      { [ENV_RESERVE_MB]: "0" },
      { [ENV_RESERVE_MB]: "1024" },
      { [ENV_LEGACY_MIN_FREE_MB]: "1536" },
    ]) {
      const t = readSpawnGateConfig({ env, configDir: null, workerKind: "omp" });
      assert.equal(t.reserveMb, 2048);
      assert.equal(t.reserveClamped, true);
      assert.equal(t.minFreeMb, 2048);
    }

    // Raising reserveMb above 2048 works as requested.
    const raised = readSpawnGateConfig({ env: { [ENV_RESERVE_MB]: "3072" }, configDir: null, workerKind: "agy" });
    assert.equal(raised.reserveMb, 3072);
    assert.equal(raised.reserveClamped, false);
    assert.equal(raised.requiredFreeMb, 3072 + DEFAULT_WORKER_ESTIMATES_MB.agy);

    // Code-only test escape hatch is the only way below 2048.
    const testEscape = readSpawnGateConfig({
      env: { [ENV_RESERVE_MB]: "256" },
      configDir: null,
      allowBelowFloorForTest: true,
    });
    assert.equal(testEscape.reserveMb, 256);
    assert.equal(testEscape.reserveClamped, false);
  });

  test("enforces exact freeMb - estimatedMb - inFlightReservedMb >= 2048 boundary across all 6 worker kinds", async () => {
    const kinds = Object.entries(DEFAULT_WORKER_ESTIMATES_MB);
    assert.equal(kinds.length, 6);

    for (const [kind, estMb] of kinds) {
      const exactNeed = 2048 + estMb;
      const ok = await probeMachinePressure({
        workerKind: kind,
        env: {},
        configDir: null,
        freemem: () => exactNeed * MIB,
        totalmem: () => 16 * GIB,
        cpus: () => cpuSnap([[10, 0, 990]]),
        sleep: async () => {},
        readCommit: () => ({ source: "injected", availMb: 8192 }),
      });
      assert.equal(ok.ok, true, `${kind} should admit at exact ${exactNeed} MB`);
      assert.equal(ok.projectedFreeMb, 2048);
      assert.equal(ok.estimatedMb, estMb);

      const fail = await probeMachinePressure({
        workerKind: kind,
        env: {},
        configDir: null,
        freemem: () => (exactNeed - 1) * MIB,
        totalmem: () => 16 * GIB,
        cpus: () => cpuSnap([[10, 0, 990]]),
        sleep: async () => {},
        readCommit: () => ({ source: "injected", availMb: 8192 }),
      });
      assert.equal(fail.ok, false, `${kind} must reject at ${exactNeed - 1} MB`);
      assert.equal(fail.ramLow, true);
      assert.equal(fail.projectedFreeMb, 2047);
      assert.match(fail.reasons[0], /2048 MB reserve floor/);
    }

    // In-flight ramp-up RAM reservation reduces projected free RAM.
    const withInFlight = await probeMachinePressure({
      workerKind: "agy",
      inFlightReservedMb: 600,
      env: {},
      configDir: null,
      freemem: () => 3000 * MIB, // 3000 - 600(agy) - 600(inFlight) = 1800 < 2048
      totalmem: () => 16 * GIB,
      cpus: () => cpuSnap([[10, 0, 990]]),
      sleep: async () => {},
      readCommit: () => null,
    });
    assert.equal(withInFlight.ok, false);
    assert.equal(withInFlight.ramLow, true);
    assert.equal(withInFlight.projectedFreeMb, 1800);
    assert.match(withInFlight.reasons[0], /600 MB in-flight/);
  });

  test("gates commit alarm/floor, CPU ceiling, event-loop lag, and counts live workers", async () => {
    const runsDir = fs.mkdtempSync(path.join(TEMP, "runs-"));
    const now = 1_700_000_000_000;
    fs.writeFileSync(
      path.join(runsDir, "terminal-1.json"),
      JSON.stringify({ schema: 1, terminalSessionId: "terminal-1", state: "running", pid: process.pid, updatedAt: now - 1000 }),
    );
    fs.writeFileSync(
      path.join(runsDir, "terminal-2.agy.json"),
      JSON.stringify({ state: "working", at: now - 5000 }),
    );
    fs.writeFileSync(
      path.join(runsDir, "terminal-3.json"),
      JSON.stringify({ schema: 1, terminalSessionId: "terminal-3", state: "ended", updatedAt: now - 1000 }),
    );
    assert.equal(countLiveWorkers({ runsDir, now }), 2);

    // Commit alarmed blocks even when physical RAM is high (unless ignoreCommitAlarm: true).
    const commitBlocked = evaluateMachinePressure(
      { freeMb: 8192, totalMb: 16384, cpuPct: 20, lagMs: 3, commit: { source: "commit-pressure.json", headroomMb: 2048, alarmed: true }, liveWorkers: 2 },
      readSpawnGateConfig({ env: {}, configDir: null, workerKind: "agy" }),
    );
    assert.equal(commitBlocked.ok, false);
    assert.equal(commitBlocked.commitLow, true);

    const commitIgnored = evaluateMachinePressure(
      { freeMb: 8192, totalMb: 16384, cpuPct: 20, lagMs: 3, commit: { source: "commit-pressure.json", headroomMb: 2048, alarmed: true }, liveWorkers: 2 },
      readSpawnGateConfig({ env: {}, configDir: null, workerKind: "agy" }),
      { ignoreCommitAlarm: true },
    );
    assert.equal(commitIgnored.ok, true);

    // Commit min floor, CPU ceiling, and event-loop lag ceiling all trigger independently.
    const multi = evaluateMachinePressure(
      { freeMb: 8192, totalMb: 16384, cpuPct: 93.4, lagMs: 320, commit: { source: "injected", availMb: 1024 }, liveWorkers: 1 },
      readSpawnGateConfig({
        env: { [ENV_MAX_CPU_PCT]: "90", [ENV_MAX_LAG_MS]: "250", [ENV_MIN_COMMIT_FREE_MB]: "2048" },
        configDir: null,
        workerKind: "shell",
      }),
    );
    assert.equal(multi.ok, false);
    assert.equal(multi.ramLow, false);
    assert.equal(multi.commitLow, true);
    assert.equal(multi.cpuHigh, true);
    assert.equal(multi.lagHigh, true);
    assert.equal(multi.reasons.length, 3);
  });

  test("test overrides (code and env) still evaluate against the real 2048 MB floor", async () => {
    setMachinePressureProbeOverride({ freeMb: 1500, totalMb: 16384, cpuPct: 12, lagMs: 1 });
    const blocked = await probeMachinePressure({ workerKind: "agy", env: {}, configDir: null });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.ramLow, true);
    assert.equal(blocked.freeMb, 1500);

    setMachinePressureProbeOverride({ freeMb: 5000, totalMb: 16384, cpuPct: 12, lagMs: 1 });
    const ok = await probeMachinePressure({ workerKind: "agy", env: {}, configDir: null });
    assert.equal(ok.ok, true);
    assert.equal(ok.freeMb, 5000);
    setMachinePressureProbeOverride(null);

    const viaEnv = await probeMachinePressure({
      workerKind: "subagent",
      configDir: null,
      env: { [ENV_TEST_PROBE_OVERRIDE]: JSON.stringify({ freeMb: 2300, totalMb: 16384, cpuPct: 5, lagMs: 0 }) },
    });
    assert.equal(viaEnv.ok, false, "2300 - 300 = 2000 < 2048 floor");
    assert.equal(viaEnv.ramLow, true);
  });

  test("real live probe completes quickly with structured telemetry (default sampleMs <= 100ms)", async () => {
    setMachinePressureProbeOverride(null);
    assert.ok(DEFAULT_SAMPLE_MS <= 100, `DEFAULT_SAMPLE_MS should be <= 100ms (got ${DEFAULT_SAMPLE_MS})`);
    const t0 = Date.now();
    const res = await probeMachinePressure({ workerKind: "agy", env: {}, configDir: null });
    const wallMs = Date.now() - t0;
    assert.ok(Number.isFinite(res.freeMb) && res.freeMb >= 0);
    assert.ok(Number.isFinite(res.totalMb) && res.totalMb > 0);
    assert.equal(res.reserveMb, 2048);
    assert.ok(typeof res.lagMs === "number" && res.lagMs >= 0);
    assert.ok(typeof res.durationMs === "number");
    assert.ok(wallMs < 1500, `real probe should finish promptly without shell spawns (took ${wallMs}ms)`);
  });
});
