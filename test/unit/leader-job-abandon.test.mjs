// `LJ abandon` marks a round dead by decision (pane unreachable, worker never wrote a run file, owner stopped it). It
// writes the same state `wait` writes on a dead verdict, so the retry fence then refuses that round's late report.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { cleanup, cli, dispatch, initJob, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

function openRound(w) {
  const j = initJob(w, "abandon");
  writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid });
  assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
  return j;
}

describe("abandon", () => {
  test("needs a reason", () => {
    const w = world();
    const j = openRound(w);
    const r = cli(w, ["abandon", "--job", j.dir, "--round", "1"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--reason/);
  });

  test("marks the round dead, names the retry, and a second abandon is refused", () => {
    const w = world();
    const j = openRound(w);
    const r = cli(w, ["abandon", "--job", j.dir, "--round", "1", "--reason", "pane never answered"]);
    assert.equal(r.code, 0, r.stderr);
    const round = j.job().rounds[0];
    assert.match(round.deadWhy, /^abandoned: pane never answered/);
    assert.equal(round.abandoned.reason, "pane never answered");
    assert.match(r.last.next, /--retry-of 1/);
    const again = cli(w, ["abandon", "--job", j.dir, "--round", "1", "--reason", "twice"]);
    assert.equal(again.code, 4);
  });

  test("a round with an accepted report cannot be abandoned", () => {
    const w = world();
    const j = openRound(w);
    writeRun(w, "terminal-7", { ompSessionId: "omp-new", state: "idle", runSeq: 2, pid: process.pid, lastEventAt: Date.now() + 5000 });
    cli(w, ["status", "--job", j.dir]);
    writeReport(j, 1);
    assert.equal(cli(w, ["validate-report", "--job", j.dir, "--round", "1"]).code, 0);
    const r = cli(w, ["abandon", "--job", j.dir, "--round", "1", "--reason", "changed my mind"]);
    assert.equal(r.code, 4);
    assert.match(r.stderr, /already settled|accepted result/);
  });

  test("the retry that follows an abandon is fenced against the abandoned round", () => {
    const w = world();
    const j = openRound(w);
    assert.equal(cli(w, ["abandon", "--job", j.dir, "--round", "1", "--reason", "stopped by owner"]).code, 0);
    assert.equal(dispatch(w, j, "terminal-8", "work").code, 0);
    assert.equal(j.job().rounds[1].retryOf, 1);
    writeReport(j, 1);
    const fenced = cli(w, ["validate-report", "--job", j.dir, "--round", "1"]);
    assert.equal(fenced.code, 4);
    assert.equal(fenced.last.fenced.byRound, 2);
  });
});
