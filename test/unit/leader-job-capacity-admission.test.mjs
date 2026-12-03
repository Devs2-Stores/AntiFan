// CAPACITY refusal carries the measured admission picture: how many panes this Leader holds, the configured live
// ceiling, and what the other Leaders on this host hold (admission from evidence, not a bare constant — AK
// concurrency-admission).

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { cleanup, dispatch, initJob, world, writeRun } from "./leader-job-cli-helpers.mjs";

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

  test("a dispatch under the ceiling is admitted and reports nothing about admission", () => {
    const w = world({ LEADER_MAX_LIVE_WORKERS: "2" });
    const j = initJob(w, "cap2");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid, lastEventAt: Date.now() });
    const d = dispatch(w, j, "terminal-7", "work");
    assert.equal(d.code, 0, d.stderr);
    assert.equal(d.last.admission, undefined);
  });
});
