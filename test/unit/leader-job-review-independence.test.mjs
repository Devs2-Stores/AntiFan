// A review round is an arbiter: it must run in a different pane than the round it reviews, and a same-model verdict is
// disclosed (reviewIndependence.sameModel + a stderr warning) instead of passing as independent.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { cleanup, cli, dispatch, initJob, settle, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

function workedJob(w) {
  const j = initJob(w, "review-indep");
  writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid });
  assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
  settle(w, j, "terminal-7", 2);
  writeReport(j, 1);
  assert.equal(cli(w, ["validate-report", "--job", j.dir, "--round", "1"]).code, 0);
  return j;
}

describe("review round independence", () => {
  test("a review in the author's own pane is refused, with the way out", () => {
    const w = world();
    const j = workedJob(w);
    const r = dispatch(w, j, "terminal-7", "review");
    assert.equal(r.code, 4, r.stdout);
    assert.match(r.stderr, /must run in a DIFFERENT pane/);
  });

  test("--allow-same-worker lets the only reviewer through and is recorded", () => {
    const w = world();
    const j = workedJob(w);
    const r = dispatch(w, j, "terminal-7", "review", "", ["--allow-same-worker"]);
    assert.equal(r.code, 0, r.stderr);
    const round = j.job().rounds.find((x) => x.kind === "review");
    assert.equal(round.reviewIndependence.sameWorker, true);
    assert.equal(round.reviewIndependence.authorRound, 1);
  });

  test("a fresh reviewer is independent; a same model is disclosed", () => {
    const w = world();
    const j = workedJob(w);
    writeRun(w, "terminal-8", { ompSessionId: "omp-b", state: "idle", runSeq: 0, pid: process.pid });
    const r = dispatch(w, j, "terminal-8", "review");
    assert.equal(r.code, 0, r.stderr);
    const round = j.job().rounds.find((x) => x.kind === "review");
    assert.equal(round.reviewIndependence.sameWorker, false);
    if (round.reviewIndependence.sameModel) assert.match(r.stderr, /same model as round 1/);
  });
});
