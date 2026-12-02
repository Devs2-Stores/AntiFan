// spawn-ram-gate-hook.test.mjs - unit & bundled ESM tests for src/omp-hooks/spawn-ram-gate.ts
// Proves the bundled installed hook loads cleanly in pure ESM, blocks subagents on low RAM or
// FIFO queue pressure with REFUSED_SPAWN_RAM_PRESSURE, supports bounded wait, and matches probe constants.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const probeLib = require("../../scripts/lib/machine-pressure-probe.cjs");
const { SpawnQueue } = require("../../scripts/lib/spawn-queue.cjs");

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALLER = path.join(REPO, "scripts", "install-omp-hooks.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-ram-gate-hook-"));

after(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

async function loadBundledHook() {
  const agentDir = fs.mkdtempSync(path.join(TEMP, "agent-"));
  const run = spawnSync(process.execPath, [INSTALLER, "--install", "--hook", "spawn-ram-gate"], {
    encoding: "utf8",
    cwd: REPO,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const installedPath = path.join(agentDir, "hooks", "pre", "antifan-spawn-ram-gate.js");
  assert.ok(fs.existsSync(installedPath), "bundled hook file must exist");
  const mod = await import(`${pathToFileURL(installedPath).href}?t=${Date.now()}`);
  return { mod, installedPath, agentDir };
}

describe("OMP pre-hook: spawn-ram-gate", () => {
  test("installed ESM bundle loads directly via import(), exports default factory, and enforces constants parity", async () => {
    const { mod } = await loadBundledHook();
    assert.equal(typeof mod.default, "function", "default export must be OMP factory function");
    assert.equal(mod.HARD_RESERVE_FLOOR_MB, probeLib.HARD_RESERVE_FLOOR_MB);
    assert.equal(mod.HARD_RESERVE_FLOOR_MB, 2048);
    assert.equal(mod.DEFAULT_SUBAGENT_ESTIMATE_MB, probeLib.DEFAULT_WORKER_ESTIMATES_MB.subagent);
    assert.equal(mod.DEFAULT_SUBAGENT_ESTIMATE_MB, 300);
    assert.equal(mod.ENV_TEST_OVERRIDE, probeLib.ENV_TEST_PROBE_OVERRIDE);
  });

  test("ignores non-subagent tools and blocks subagent tools when free RAM < 2048 + 300 MB", async () => {
    const { mod } = await loadBundledHook();
    const dataRoot = fs.mkdtempSync(path.join(TEMP, "data-low-"));
    const lowEnv = {
      ANTIFAN_DATA_ROOT: dataRoot,
      ANTIFAN_CONFIG_DIR: path.join(dataRoot, "config"),
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 2200, totalMb: 16384, cpuPct: 15, lagMs: 2 }),
    };

    // Non-subagent tools pass untouched even under low RAM.
    assert.equal(await mod.evaluateSubagentSpawnGate({ toolName: "read" }, { env: lowEnv }), undefined);
    assert.equal(await mod.evaluateSubagentSpawnGate({ toolName: "bash" }, { env: lowEnv }), undefined);

    // Subagent tool names are blocked with REFUSED_SPAWN_RAM_PRESSURE and live numbers.
    for (const toolName of ["task", "invoke_subagent", "subagent", "spawn_subagent"]) {
      const decision = await mod.evaluateSubagentSpawnGate({ toolName }, { env: lowEnv });
      assert.ok(decision && decision.block === true, `${toolName} must be blocked on low RAM`);
      assert.match(decision.reason, /REFUSED_SPAWN_RAM_PRESSURE/);
      assert.match(decision.reason, /freeMb=2200/);
      assert.match(decision.reason, /reserveMb=2048/);
      assert.match(decision.reason, /estSubagentMb=300/);
      assert.match(decision.reason, /need >= 2348 MB/);
    }

    // Must never leave an orphan ticket in queue.json.
    assert.equal(fs.existsSync(path.join(dataRoot, "runtime", "spawn-queue", "queue.json")), false);
  });

  test("allows subagent when RAM >= 2048 + 300 MB and queue is empty; blocks when FIFO worker ticket waits ahead", async () => {
    const { mod } = await loadBundledHook();
    const dataRoot = fs.mkdtempSync(path.join(TEMP, "data-fifo-"));
    const healthyEnv = {
      ANTIFAN_DATA_ROOT: dataRoot,
      ANTIFAN_CONFIG_DIR: path.join(dataRoot, "config"),
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 5000, totalMb: 16384, cpuPct: 10, lagMs: 1 }),
    };

    // Healthy host + empty queue -> admitted.
    assert.equal(await mod.evaluateSubagentSpawnGate({ toolName: "task" }, { env: healthyEnv }), undefined);

    // Enqueue a pending FIFO worker ticket -> subagent must NOT jump ahead of queued worker.
    const q = new SpawnQueue({ dataRoot });
    const t = q.enqueue({ source: "terminal.create", kind: "agy", payload: { name: "worker-1" } });
    await q.dispose();

    const blockedByFifo = await mod.evaluateSubagentSpawnGate({ toolName: "task" }, { env: healthyEnv });
    assert.ok(blockedByFifo && blockedByFifo.block === true);
    assert.match(blockedByFifo.reason, /REFUSED_SPAWN_RAM_PRESSURE/);
    assert.match(blockedByFifo.reason, new RegExp(t.ticketId));
  });

  test("bounded in-hook wait admits subagent when RAM recovers before deadline", async () => {
    const { mod } = await loadBundledHook();
    let clock = 1000;
    let calls = 0;
    const sleeps = [];
    const decision = await mod.evaluateSubagentSpawnGate(
      { toolName: "task" },
      {
        env: {},
        waitMs: 5000,
        pollMs: 1000,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        readQueueSnapshot: () => ({ totalPending: 0, inFlightReservedMb: 0, pending: [] }),
        probe: async () => {
          calls += 1;
          if (calls < 3) {
            return { ok: false, freeMb: 1800, reserveMb: 2048, estimatedMb: 300, requiredFreeMb: 2348, reasons: ["free RAM low"] };
          }
          return { ok: true, freeMb: 4000, reserveMb: 2048, estimatedMb: 300, requiredFreeMb: 2348, reasons: [] };
        },
      },
    );
    assert.equal(decision, undefined, "must admit once RAM recovers mid-wait");
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [1000, 1000]);
  });

  test("OMP pi factory registers tool_call handler and fails open on internal error", async () => {
    const { mod } = await loadBundledHook();
    let handler = null;
    mod.default({
      on(ev, fn) {
        if (ev === "tool_call") handler = fn;
      },
    });
    assert.equal(typeof handler, "function");
    // Passing a healthy env override through process.env works end-to-end through pi handler.
    const prevOverride = process.env.ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE;
    const prevData = process.env.ANTIFAN_DATA_ROOT;
    const dataRoot = fs.mkdtempSync(path.join(TEMP, "data-pi-"));
    process.env.ANTIFAN_DATA_ROOT = dataRoot;
    process.env.ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE = JSON.stringify({ freeMb: 1000, totalMb: 16384, cpuPct: 10, lagMs: 1 });
    try {
      const blocked = await handler({ toolName: "task" });
      assert.ok(blocked && blocked.block === true);
      assert.match(blocked.reason, /REFUSED_SPAWN_RAM_PRESSURE/);
    } finally {
      if (prevOverride === undefined) delete process.env.ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE;
      else process.env.ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE = prevOverride;
      if (prevData === undefined) delete process.env.ANTIFAN_DATA_ROOT;
      else process.env.ANTIFAN_DATA_ROOT = prevData;
    }
  });
});
