// CAPACITY refusal carries the measured admission picture: how many panes this Leader holds, the configured live
// ceiling, and what the other Leaders on this host hold (admission from evidence, not a bare constant — AK
// concurrency-admission).

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { DEFAULT_MAX_LIVE_WORKERS, hostWorkerBudget } from "../../scripts/leader/leader-job.mjs";
import { cleanup, dispatch, initJob, world, writeRun } from "./leader-job-cli-helpers.mjs";

const override = (freeMb) => ({ ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb, totalMb: 16384, cpuPct: 10, lagMs: 2 }) });

after(cleanup);

describe("capacity admission evidence", () => {
  test("the refusal names the live count, the ceiling and the other Leaders' panes", () => {
    const w = world({ LEADER_MAX_LIVE_WORKERS: "1" });
    const j = initJob(w, "cap");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid, lastEventAt: Date.now() });
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    // The pane is now busy, so it counts as a live worker of this Leader.
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "running", runSeq: 1, pid: process.pid, lastEventAt: Date.now() });
    // A second fresh pane would exceed the floor of 1 live worker for this Leader.
    const second = dispatch(w, j, "terminal-8", "work", "", ["--no-queue"]);
    assert.equal(second.code, 12, second.stdout + second.stderr);
    assert.match(second.stderr, /CAPACITY: 1 live workers for terminal-1 >= LEADER_MAX_LIVE_WORKERS \(1\)/);
    assert.match(second.stderr, /Other Leaders on this host hold|No other Leader on this host holds a live pane/);
  });

  test("hostWorkerBudget subtracts the reserve and divides by the per-worker estimate", () => {
    assert.equal(hostWorkerBudget(8192, { reserveMb: 2048, estimatedMb: 600 }), 10);
    assert.equal(hostWorkerBudget(8192, { reserveMb: 2048, estimatedMb: 600 }, 2400), 6);
    assert.equal(hostWorkerBudget(2048, { reserveMb: 2048, estimatedMb: 600 }), 0);
    assert.equal(hostWorkerBudget(null, { reserveMb: 2048, estimatedMb: 600 }), null);
    assert.equal(hostWorkerBudget(8192, { reserveMb: 2048, estimatedMb: 0 }), null);
  });

  test("the cost ceiling defaults to 8 live panes, not a fixed 4", () => {
    assert.equal(DEFAULT_MAX_LIVE_WORKERS, 8);
  });

  test("a CAPACITY refusal carries the measured host RAM budget as evidence", () => {
    // 2900 MB free - 2048 reserve leaves 852 MB: exactly one 600 MB worker fits. The refusal comes from
    // the cost ceiling (1), and the budget says how much room the host actually had at that moment.
    const w = world({ LEADER_MAX_LIVE_WORKERS: "1", ...override(2900) });
    const j = initJob(w, "budget");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid, lastEventAt: Date.now() });
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "running", runSeq: 1, pid: process.pid, lastEventAt: Date.now() });
    const second = dispatch(w, j, "terminal-8", "work", "", ["--no-queue"]);
    assert.equal(second.code, 12, second.stdout + second.stderr);
    assert.match(second.stderr, />= LEADER_MAX_LIVE_WORKERS \(1\)/);
    assert.deepEqual(
      { freeMb: second.last.hostBudget.freeMb, budget: second.last.hostBudget.budget, reserveMb: second.last.hostBudget.reserveMb, estimatedMb: second.last.hostBudget.estimatedMb },
      { freeMb: 2900, budget: 1, reserveMb: 2048, estimatedMb: 600 },
    );
    // The override still exists for the owner's say-so.
    const forced = dispatch(w, j, "terminal-8", "work", "", ["--allow-busy-host", "--reason", "test override"]);
    assert.equal(forced.code, 0, forced.stderr);
  });

  test("a dispatch under the ceiling is admitted and reports nothing about admission", () => {
    const w = world({ LEADER_MAX_LIVE_WORKERS: "2" });
    const j = initJob(w, "cap2");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid, lastEventAt: Date.now() });
    const d = dispatch(w, j, "terminal-7", "work");
    assert.equal(d.code, 0, d.stderr);
    assert.equal(d.last.admission, undefined);
  });
});
