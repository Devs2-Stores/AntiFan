// A worker route that changed from the dispatched CLI (agy -> omp fallback) is surfaced by `status` and repeated as a
// warning when the report is validated: the result came from a different CLI than the one the Leader chose.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { cleanup, cli, dispatch, initJob, settle, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

describe("route change reporting", () => {
  test("status lists the round whose route changed, with its reason", () => {
    const w = world(); // the harness disables agy, so an agy dispatch falls back to omp and records cliFallback
    const j = initJob(w, "route");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid });
    const d = dispatch(w, j, "terminal-7", "work");
    assert.equal(d.code, 0, d.stderr);
    const job = j.job();
    assert.ok(job.rounds[0].worker.cliFallback, JSON.stringify(job.rounds[0].worker));
    const s = cli(w, ["status", "--job", j.dir]);
    assert.equal(s.code, 0);
    const row = s.lines.find((l) => l.cmd === "status" && l.job);
    const change = row.routeChanges.find((c) => c.round === 1);
    assert.equal(change.from, "agy");
    assert.equal(change.to, "omp");
    assert.ok(change.reason);
  });

  test("validate-report repeats the route change as a warning", () => {
    const w = world();
    const j = initJob(w, "route2");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid });
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    settle(w, j, "terminal-7", 2);
    writeReport(j, 1);
    const v = cli(w, ["validate-report", "--job", j.dir, "--round", "1"]);
    assert.equal(v.code, 0, v.stderr);
    assert.ok(
      (v.last.warnings ?? []).some((x) => /route changed agy -> omp/.test(x)),
      JSON.stringify(v.last.warnings),
    );
  });

  test("an older fallback round does not nag when a later round is validated", () => {
    const w = world();
    const j = initJob(w, "route4");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid });
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    settle(w, j, "terminal-7", 2);
    j.patch((job) => {
      const kept = job.rounds[0];
      assert.ok(kept.worker.cliFallback);
      job.rounds.push({ ...kept, n: 2, worker: { ...kept.worker, cliFallback: undefined } });
    });
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 3, pid: process.pid, lastEventAt: Date.now() + 5000 });
    assert.equal(cli(w, ["status", "--job", j.dir]).code, 0);
    writeReport(j, 2);
    const v = cli(w, ["validate-report", "--job", j.dir, "--round", "2"]);
    assert.equal(v.code, 0, v.stderr);
    assert.ok(!(v.last.warnings ?? []).some((x) => /route changed/.test(x)), JSON.stringify(v.last.warnings));
    const s = cli(w, ["status", "--job", j.dir]);
    assert.equal(s.lines.find((l) => l.cmd === "status" && l.job).routeChanges.length, 1, "history still carries it");
  });

  test("a round that kept its route has no routeChanges entry", () => {
    const w = world();
    const j = initJob(w, "route3");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid });
    assert.equal(dispatch(w, j, "terminal-7", "work", "", ["--cli", "omp"]).code, 0);
    const s = cli(w, ["status", "--job", j.dir]);
    const row = s.lines.find((l) => l.cmd === "status" && l.job);
    assert.equal(row.routeChanges, undefined);
  });
});
